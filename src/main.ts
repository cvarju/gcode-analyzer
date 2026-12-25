import './style.css';
import * as THREE from 'three';
import type { Analysis, PerMoveData } from './core/analysis';
import type { Issue, Severity } from './core/issues';
import { FEATURES, ParsedGcode } from './core/types';
import { MATERIALS } from './core/analysis';
import { COLOR_MODES, ColorMode, computeColors, Legend } from './render/colors';
import { Viewer } from './render/viewer';
import { ABOUT_HTML } from './ui/about';
import { buildSummary, download, layersCsv } from './ui/export';
import { escapeHtml, fmtBytes, fmtDuration, fmtInt } from './ui/format';
import { renderIssues, renderSettings, renderSummary, TimePanel, PanelCtx } from './ui/panels';
import { AppSettings, loadSettings, saveSettings } from './ui/settings';
import type { AnalyzeConfig, FromWorker, ToWorker } from './worker/protocol';

// ---------------------------------------------------------------- DOM
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  fileInfo: $('fileInfo'),
  fileInput: $<HTMLInputElement>('fileInput'),
  btnOpen: $<HTMLButtonElement>('btnOpen'),
  btnSample: $<HTMLButtonElement>('btnSample'),
  btnJson: $<HTMLButtonElement>('btnJson'),
  btnCsv: $<HTMLButtonElement>('btnCsv'),
  btnAbout: $<HTMLButtonElement>('btnAbout'),
  aboutDialog: $<HTMLDialogElement>('aboutDialog'),
  aboutBody: $('aboutBody'),
  panelSummary: $('panelSummary'),
  panelTime: $('panelTime'),
  panelIssues: $('panelIssues'),
  panelSettings: $('panelSettings'),
  issueBadge: $('issueBadge'),
  viewport: $('viewport'),
  viewer: $('viewer'),
  colorMode: $<HTMLSelectElement>('colorMode'),
  optSingle: $<HTMLInputElement>('optSingle'),
  optTravel: $<HTMLInputElement>('optTravel'),
  optRetract: $<HTMLInputElement>('optRetract'),
  optDim: $<HTMLInputElement>('optDim'),
  legend: $('legend'),
  layerControl: $('layerControl'),
  layerSlider: $<HTMLInputElement>('layerSlider'),
  layerNum: $('layerNum'),
  layerOf: $('layerOf'),
  layerZ: $('layerZ'),
  playback: $('playback'),
  btnPlay: $<HTMLButtonElement>('btnPlay'),
  playIcon: document.getElementById('playIcon') as unknown as SVGPathElement,
  playSpeed: $<HTMLSelectElement>('playSpeed'),
  moveSlider: $<HTMLInputElement>('moveSlider'),
  moveReadout: $('moveReadout'),
  sourceLine: $('sourceLine'),
  dropzone: $('dropzone'),
  dragOverlay: $('dragOverlay'),
  progress: $('progress'),
  progressLabel: $('progressLabel'),
  progressFill: $('progressFill'),
  progressDetail: $('progressDetail'),
  toast: $('toast'),
};

// ---------------------------------------------------------------- state
interface State {
  file: Blob | null;
  fileName: string;
  parsed: ParsedGcode | null;
  analysis: Analysis | null;
  perMove: PerMoveData | null;
  issues: Issue[];
  analysisMs: number;
  settings: AppSettings;
  colorMode: ColorMode;
  layer: number;
  /** fractional playhead: integer part = completed moves, fraction = progress in the next move */
  play: number;
  playing: boolean;
  hiddenSeverities: Set<Severity>;
  firstAnalysis: boolean;
}

const state: State = {
  file: null,
  fileName: '',
  parsed: null,
  analysis: null,
  perMove: null,
  issues: [],
  analysisMs: 0,
  settings: loadSettings(),
  colorMode: 'feature',
  layer: 0,
  play: 0,
  playing: false,
  hiddenSeverities: new Set(),
  firstAnalysis: true,
};

const viewer = new Viewer(el.viewer);
viewer.setBed({ ...state.settings.checks.buildVolume, originCenter: state.settings.checks.originCenter });
const timePanel = new TimePanel(el.panelTime, (l) => setLayer(l));
el.panelSummary.innerHTML = '<div class="empty">Load a G-code file to see the analysis.</div>';
el.panelIssues.innerHTML = '<div class="empty">No file loaded.</div>';
el.aboutBody.innerHTML = ABOUT_HTML;
for (const m of COLOR_MODES) el.colorMode.append(new Option(m.label, m.id));

// ---------------------------------------------------------------- worker
const worker = new Worker(new URL('./worker/parse.worker.ts', import.meta.url), { type: 'module' });
let requestId = 0;
let latestAnalyze = 0;
let loadId = 0;
const send = (msg: ToWorker) => worker.postMessage(msg);

function analyzeConfig(): AnalyzeConfig {
  const s = state.settings;
  return { machine: s.machine, filamentDiameter: s.material.diameter, checks: s.checks };
}

function requestAnalysis() {
  if (!state.parsed) return;
  latestAnalyze = ++requestId;
  send({ type: 'analyze', config: analyzeConfig(), requestId: latestAnalyze });
}

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'progress': {
      if (msg.requestId !== loadId) return;
      const f = msg.total ? msg.loaded / msg.total : 0;
      el.progressFill.style.width = `${(f * 100).toFixed(1)}%`;
      el.progressDetail.textContent = `${fmtBytes(msg.loaded)} of ${fmtBytes(msg.total)}`;
      if (f >= 1) el.progressLabel.textContent = 'Building toolpath…';
      break;
    }
    case 'parsed':
      if (msg.requestId !== loadId) return;
      onParsed(msg.parsed);
      break;
    case 'analysis':
      if (msg.requestId !== latestAnalyze) return;
      onAnalysis(msg.analysis, msg.perMove, msg.issues, msg.ms);
      break;
    case 'error':
      hideProgress();
      toast(`Error: ${msg.message}`, 6000);
      break;
  }
};
worker.onerror = (e) => {
  hideProgress();
  toast(`Worker error: ${e.message}`, 6000);
};

// ---------------------------------------------------------------- loading
function showProgress(label: string) {
  el.progress.hidden = false;
  el.progressLabel.textContent = label;
  el.progressFill.style.width = '0%';
  el.progressDetail.textContent = '';
}
function hideProgress() {
  el.progress.hidden = true;
}

let toastTimer = 0;
function toast(text: string, ms = 3500) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.toast.hidden = true), ms);
}

function loadBlob(blob: Blob, name: string) {
  stopPlay();
  state.file = blob;
  state.fileName = name;
  state.parsed = null;
  state.analysis = null;
  state.firstAnalysis = true;
  viewer.clearData();
  showProgress(`Parsing ${name}…`);
  loadId = ++requestId;
  send({ type: 'parse', file: blob, requestId: loadId });
}

async function loadSample() {
  try {
    showProgress('Downloading sample…');
    const res = await fetch('./samples/calibration-block.gcode');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    loadBlob(blob, 'calibration-block.gcode (sample)');
  } catch (e) {
    hideProgress();
    toast(`Could not load sample: ${(e as Error).message}`, 6000);
  }
}

function applyDetectedSettings(p: ParsedGcode): string[] {
  const st = p.settings;
  const s = state.settings;
  const applied: string[] = [];
  if (st.filamentDiameter && Math.abs(st.filamentDiameter - s.material.diameter) > 1e-6) {
    s.material.diameter = st.filamentDiameter;
    applied.push(`filament Ø ${st.filamentDiameter} mm`);
  }
  if (st.filamentType) {
    const m = MATERIALS.find((x) => st.filamentType!.toUpperCase().startsWith(x.name));
    if (m && m.name !== s.material.name) {
      s.material.name = m.name;
      s.material.density = m.density;
      s.material.costPerKg = m.costPerKg;
      applied.push(m.name);
    }
  }
  if (st.filamentDensity && st.filamentDensity > 0.5 && st.filamentDensity < 3 && st.filamentDensity !== s.material.density) {
    s.material.density = st.filamentDensity;
    applied.push(`ρ ${st.filamentDensity}`);
  }
  if (st.filamentCostPerKg && st.filamentCostPerKg > 0 && st.filamentCostPerKg !== s.material.costPerKg) {
    s.material.costPerKg = st.filamentCostPerKg;
    applied.push(`${st.filamentCostPerKg}/kg`);
  }
  if (st.nozzleDiameter && st.nozzleDiameter !== s.checks.nozzleDiameter) {
    s.checks.nozzleDiameter = st.nozzleDiameter;
    applied.push(`nozzle ${st.nozzleDiameter} mm`);
  }
  return applied;
}

function onParsed(p: ParsedGcode) {
  state.parsed = p;
  el.progressLabel.textContent = 'Simulating motion planner…';
  const applied = applyDetectedSettings(p);
  if (applied.length) {
    saveSettings(state.settings);
    toast(`Applied from file: ${applied.join(', ')}`);
  }
  renderSettingsPanel();
  viewer.setData(p);
  viewer.setLineWidth((state.settings.checks.nozzleDiameter || 0.4) * 1.1);
  el.dropzone.hidden = true;
  el.layerControl.hidden = false;
  el.playback.hidden = false;
  el.layerSlider.max = String(Math.max(0, p.layerStart.length - 1));
  el.fileInfo.innerHTML = `<b>${escapeHtml(state.fileName)}</b> · ${fmtBytes(p.meta.byteLength)} · ${fmtInt(p.meta.lineCount)} lines · ${fmtInt(p.moveCount)} moves${
    p.settings.slicer ? ` · ${escapeHtml(p.settings.slicer)}` : ''
  }`;
  requestAnalysis();
}

function onAnalysis(a: Analysis, pm: PerMoveData, issues: Issue[], ms: number) {
  if (!state.parsed) return;
  state.analysis = a;
  state.perMove = pm;
  state.issues = issues;
  state.analysisMs = ms;
  hideProgress();
  el.btnJson.disabled = false;
  el.btnCsv.disabled = false;
  updateColors();
  const ctx = panelCtx()!;
  renderSummary(el.panelSummary, ctx);
  timePanel.update(ctx);
  renderIssuesPanel();
  if (state.firstAnalysis) {
    state.firstAnalysis = false;
    fitView('iso');
    setLayer(a.layerCount - 1);
  } else setLayer(state.layer, state.play);
}

function panelCtx(): PanelCtx | null {
  if (!state.parsed || !state.analysis) return null;
  return {
    fileName: state.fileName,
    parsed: state.parsed,
    analysis: state.analysis,
    issues: state.issues,
    settings: state.settings,
    analysisMs: state.analysisMs,
  };
}

// ---------------------------------------------------------------- panels
function renderIssuesPanel() {
  const issues = state.issues;
  renderIssues(
    el.panelIssues,
    issues,
    state.hiddenSeverities,
    (i) => {
      setLayer(i.layer, i.move >= 0 ? i.move + 1 : undefined);
      el.optSingle.checked = true;
      viewer.setView({ singleLayer: true });
      if (i.move >= 0 && state.parsed) {
        const p = state.parsed.pos;
        const k = i.move;
        const c = new THREE.Vector3(p[3 * k + 3], p[3 * k + 4], p[3 * k + 5]);
        const r = new THREE.Vector3(15, 15, 5);
        viewer.frame(c.clone().sub(r), c.clone().add(r), 'iso');
      }
    },
    (s) => {
      if (state.hiddenSeverities.has(s)) state.hiddenSeverities.delete(s);
      else state.hiddenSeverities.add(s);
      renderIssuesPanel();
    },
  );
  const crit = issues.filter((i) => i.severity === 'critical').length;
  const warn = issues.filter((i) => i.severity === 'serious' || i.severity === 'warning').length;
  el.issueBadge.hidden = issues.length === 0;
  el.issueBadge.textContent = String(issues.filter((i) => i.layer >= 0).length);
  el.issueBadge.className = `badge ${crit ? 'critical' : warn ? 'warning' : ''}`;
}

let reanalyzeTimer = 0;
function renderSettingsPanel() {
  renderSettings(el.panelSettings, state.settings, (s, kind) => {
    saveSettings(s);
    if (kind === 'checks') {
      viewer.setBed({ ...s.checks.buildVolume, originCenter: s.checks.originCenter });
      viewer.setLineWidth((s.checks.nozzleDiameter || 0.4) * 1.1);
    }
    if (kind === 'material' && state.analysis && Math.abs(state.analysis.filamentDiameter - s.material.diameter) < 1e-9) {
      // density / cost only: no re-analysis needed
      const ctx = panelCtx();
      if (ctx) renderSummary(el.panelSummary, ctx);
      return;
    }
    clearTimeout(reanalyzeTimer);
    reanalyzeTimer = window.setTimeout(requestAnalysis, 250);
  });
}
renderSettingsPanel();

// ---------------------------------------------------------------- colours / legend
function updateColors() {
  if (!state.parsed || !state.perMove) return;
  const { colors, legend } = computeColors(state.parsed, state.perMove, state.colorMode);
  viewer.setColors(colors);
  renderLegend(legend);
}

function renderLegend(lg: Legend) {
  el.legend.hidden = false;
  if (lg.kind === 'categorical') {
    el.legend.innerHTML =
      `<div class="lt">${escapeHtml(lg.title)}</div>` +
      lg.items.map((i) => `<div class="li"><span class="sw" style="background:${i.color}"></span>${escapeHtml(i.name)}</div>`).join('') +
      (el.optTravel.checked ? `<div class="li"><span class="sw" style="background:#8f9bb0;opacity:.6"></span>Travel</div>` : '');
  } else {
    const f = (v: number) => v.toFixed(lg.decimals);
    el.legend.innerHTML = `<div class="lt">${escapeHtml(lg.title)}${lg.unit ? ` (${lg.unit})` : ''}</div>
      <div class="grad" style="background:linear-gradient(90deg,${lg.stops.join(',')})"></div>
      <div class="ends"><span>≤ ${f(lg.min)}</span><span>≥ ${f(lg.max)}</span></div>`;
  }
}

// ---------------------------------------------------------------- layer / playback
function layerRange(l: number): [number, number] {
  const p = state.parsed!;
  const s = p.layerStart[l] ?? 0;
  const e = l + 1 < p.layerStart.length ? p.layerStart[l + 1] : p.moveCount;
  return [s, e];
}

function setLayer(l: number, play?: number) {
  const p = state.parsed;
  if (!p) return;
  const n = p.layerStart.length;
  l = Math.max(0, Math.min(n - 1, Math.round(l)));
  state.layer = l;
  const [s, e] = layerRange(l);
  state.play = play === undefined ? e : Math.max(s, Math.min(e, play));
  el.layerSlider.value = String(l);
  el.layerNum.textContent = String(l + 1);
  el.layerOf.textContent = ` / ${n}`;
  el.layerZ.textContent = `Z ${p.layerZ[l].toFixed(2)}`;
  el.moveSlider.min = String(s);
  el.moveSlider.max = String(e);
  timePanel.setLayer(l);
  applyPlayhead();
}

function applyPlayhead() {
  const p = state.parsed;
  if (!p) return;
  const [s, e] = layerRange(state.layer);
  const idx = Math.floor(state.play);
  const frac = state.play - idx;
  el.moveSlider.value = String(idx);
  viewer.setView({
    layer: state.layer,
    playEnd: idx,
    singleLayer: el.optSingle.checked,
    showTravel: el.optTravel.checked,
    showRetracts: el.optRetract.checked,
    dimLower: el.optDim.checked,
  });
  // nozzle position: interpolate inside the current move
  const k = Math.min(idx, p.moveCount);
  let x = p.pos[3 * k],
    y = p.pos[3 * k + 1],
    z = p.pos[3 * k + 2];
  if (frac > 0 && k < p.moveCount) {
    x += (p.pos[3 * k + 3] - x) * frac;
    y += (p.pos[3 * k + 4] - y) * frac;
    z += (p.pos[3 * k + 5] - z) * frac;
  }
  const atEnd = idx >= e && !state.playing;
  viewer.setNozzle(x, y, z, !atEnd);
  // readout
  const total = e - s;
  const done = idx - s;
  let elapsed = 0,
    layerT = 0;
  if (state.perMove) {
    const t = state.perMove.time;
    for (let i = s; i < e; i++) {
      layerT += t[i];
      if (i < idx) elapsed += t[i];
    }
    if (idx < e) elapsed += t[idx] * frac;
  }
  const mv = Math.max(s, Math.min(e - 1, idx > s ? idx - 1 : s));
  const feat = FEATURES[p.feature[mv]]?.name ?? '';
  el.moveReadout.textContent = `${done}/${total} · ${fmtDuration(elapsed)} / ${fmtDuration(layerT)} · X${x.toFixed(2)} Y${y.toFixed(2)} Z${z.toFixed(2)} · F${(p.feed[mv] ?? 0).toFixed(0)}`;
  el.moveReadout.title = feat;
  scheduleSourceLine(atEnd ? -1 : idx < e ? idx : mv);
}

let srcTimer = 0;
let srcReq = 0;
function scheduleSourceLine(move: number) {
  clearTimeout(srcTimer);
  if (move < 0 || !state.file || !state.parsed) {
    el.sourceLine.hidden = true;
    return;
  }
  srcTimer = window.setTimeout(async () => {
    const p = state.parsed;
    if (!p || !state.file || move >= p.moveCount) return;
    const req = ++srcReq;
    const off = p.byteOffset[move];
    let text = '';
    try {
      text = await state.file.slice(off, off + 240).text();
    } catch (err) {
      console.warn('source line read failed', err);
      return;
    }
    if (req !== srcReq) return;
    const line = text.split(/\r?\n/)[0];
    el.sourceLine.innerHTML = `<span class="ln">${p.line[move]}</span>${escapeHtml(line)}`;
    el.sourceLine.hidden = false;
  }, state.playing ? 120 : 30);
}

let lastFrame = 0;
let playRaf = 0;
function startPlay() {
  if (!state.parsed || !state.perMove) return;
  const [s, e] = layerRange(state.layer);
  if (state.play >= e) {
    // restart this layer from the beginning
    state.play = s;
  }
  state.playing = true;
  el.playIcon.setAttribute('d', 'M3 2h4v12H3zM9 2h4v12H9z');
  lastFrame = performance.now();
  playRaf = requestAnimationFrame(tick);
}
function stopPlay() {
  state.playing = false;
  cancelAnimationFrame(playRaf);
  el.playIcon.setAttribute('d', 'M4 2l10 6-10 6z');
  if (state.parsed) applyPlayhead();
}
function tick(now: number) {
  if (!state.playing || !state.parsed || !state.perMove) return;
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  let budget = dt * Number(el.playSpeed.value);
  const t = state.perMove.time;
  let [, e] = layerRange(state.layer);
  let idx = Math.floor(state.play);
  let frac = state.play - idx;
  let guard = 0;
  while (budget > 0 && guard++ < 200000) {
    if (idx >= e) {
      if (state.layer >= state.parsed.layerStart.length - 1) {
        state.play = e;
        stopPlay();
        return;
      }
      setLayer(state.layer + 1, layerRange(state.layer + 1)[0]);
      [, e] = layerRange(state.layer);
      idx = Math.floor(state.play);
      frac = 0;
      continue;
    }
    const mt = t[idx];
    const remaining = mt * (1 - frac);
    if (mt <= 0 || budget >= remaining) {
      budget -= Math.max(0, remaining);
      idx++;
      frac = 0;
    } else {
      frac += budget / mt;
      budget = 0;
    }
  }
  state.play = idx + frac;
  applyPlayhead();
  playRaf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- camera
function fitView(view: 'iso' | 'top' | 'front' | 'fit') {
  const b = state.analysis?.printBounds;
  if (!b) {
    const bv = state.settings.checks.buildVolume;
    const o = state.settings.checks.originCenter;
    const min = new THREE.Vector3(o ? -bv.x / 2 : 0, o ? -bv.y / 2 : 0, 0);
    viewer.frame(min, min.clone().add(new THREE.Vector3(bv.x, bv.y, 20)), view === 'fit' ? 'iso' : view);
    return;
  }
  viewer.frame(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max), view === 'fit' ? 'iso' : view);
}

// ---------------------------------------------------------------- events
el.btnOpen.addEventListener('click', () => el.fileInput.click());
$('dzOpen').addEventListener('click', () => el.fileInput.click());
el.btnSample.addEventListener('click', loadSample);
$('dzSample').addEventListener('click', loadSample);
el.fileInput.addEventListener('change', () => {
  const f = el.fileInput.files?.[0];
  if (f) loadBlob(f, f.name);
  el.fileInput.value = '';
});
el.btnAbout.addEventListener('click', () => el.aboutDialog.showModal());
el.btnJson.addEventListener('click', () => {
  if (!state.parsed || !state.analysis) return;
  const sum = buildSummary(state.fileName, state.parsed, state.analysis, state.issues, state.settings);
  download(`${baseName()}-analysis.json`, JSON.stringify(sum, null, 2), 'application/json');
});
el.btnCsv.addEventListener('click', () => {
  if (!state.analysis) return;
  download(`${baseName()}-layers.csv`, layersCsv(state.analysis), 'text/csv');
});
function baseName() {
  return state.fileName.replace(/\s*\(sample\)$/, '').replace(/\.[^.]+$/, '') || 'gcode';
}

document.querySelectorAll<HTMLButtonElement>('.tab').forEach((t) =>
  t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    document.querySelectorAll<HTMLElement>('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === t.dataset.tab));
    if (t.dataset.tab === 'time') timePanel.redrawChart();
  }),
);

el.colorMode.addEventListener('change', () => {
  state.colorMode = el.colorMode.value as ColorMode;
  updateColors();
});
for (const box of [el.optSingle, el.optTravel, el.optRetract, el.optDim])
  box.addEventListener('change', () => {
    applyPlayhead();
    if (box === el.optTravel) updateColors();
  });
document.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((b) => b.addEventListener('click', () => fitView(b.dataset.cam as 'iso')));

el.layerSlider.addEventListener('input', () => {
  stopPlay();
  setLayer(Number(el.layerSlider.value));
});
el.moveSlider.addEventListener('input', () => {
  stopPlay();
  state.play = Number(el.moveSlider.value);
  applyPlayhead();
});
el.btnPlay.addEventListener('click', () => (state.playing ? stopPlay() : startPlay()));

// drag and drop anywhere on the page
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  el.dragOverlay.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el.dragOverlay.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dragOverlay.hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) loadBlob(f, f.name);
});

window.addEventListener('keydown', (e) => {
  const tgt = e.target as HTMLElement;
  if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'SELECT' || tgt.tagName === 'TEXTAREA') && (tgt as HTMLInputElement).type !== 'range' && (tgt as HTMLInputElement).type !== 'checkbox') return;
  if (el.aboutDialog.open) return;
  if (e.key === 'o' || e.key === 'O') {
    el.fileInput.click();
    return;
  }
  if (!state.parsed) return;
  const step = e.shiftKey ? 10 : 1;
  let handled = true;
  switch (e.key) {
    case 'ArrowUp':
    case 'PageUp':
      stopPlay();
      setLayer(state.layer + (e.key === 'PageUp' ? 10 : step));
      break;
    case 'ArrowDown':
    case 'PageDown':
      stopPlay();
      setLayer(state.layer - (e.key === 'PageDown' ? 10 : step));
      break;
    case 'Home':
      stopPlay();
      setLayer(0);
      break;
    case 'End':
      stopPlay();
      setLayer(state.parsed.layerStart.length - 1);
      break;
    case 'ArrowRight':
    case 'ArrowLeft': {
      stopPlay();
      const [s, en] = layerRange(state.layer);
      state.play = Math.max(s, Math.min(en, Math.floor(state.play) + (e.key === 'ArrowRight' ? step : -step)));
      applyPlayhead();
      break;
    }
    case ' ':
      state.playing ? stopPlay() : startPlay();
      break;
    case 's':
    case 'S':
      el.optSingle.checked = !el.optSingle.checked;
      applyPlayhead();
      break;
    case 't':
    case 'T':
      el.optTravel.checked = !el.optTravel.checked;
      applyPlayhead();
      updateColors();
      break;
    case 'r':
    case 'R':
      el.optRetract.checked = !el.optRetract.checked;
      applyPlayhead();
      break;
    case 'f':
    case 'F':
      fitView('fit');
      break;
    default:
      if (e.key >= '1' && e.key <= String(COLOR_MODES.length)) {
        const m = COLOR_MODES[Number(e.key) - 1];
        el.colorMode.value = m.id;
        state.colorMode = m.id;
        updateColors();
      } else handled = false;
  }
  if (handled) e.preventDefault();
});

// initial camera over the empty bed
fitView('iso');

// ?sample in the URL loads the bundled sample straight away (handy for demo links)
if (new URLSearchParams(location.search).has('sample')) loadSample();
