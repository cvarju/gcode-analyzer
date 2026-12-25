// Sidebar panel rendering (summary, time, issues, settings).

import { Analysis, materialUsage, MATERIALS } from '../core/analysis';
import type { Issue, Severity } from '../core/issues';
import { cloneLimits, MACHINE_PRESETS } from '../core/planner';
import type { ParsedGcode } from '../core/types';
import { LayerTimeChart } from './chart';
import { escapeHtml, fmtBytes, fmtDuration, fmtInt, fmtLength, fmtNum, h, pct } from './format';
import type { AppSettings } from './settings';

export interface PanelCtx {
  fileName: string;
  parsed: ParsedGcode;
  analysis: Analysis;
  issues: Issue[];
  settings: AppSettings;
  analysisMs: number;
}

const SEV_COLOR: Record<Severity, string> = {
  critical: 'var(--critical)',
  serious: 'var(--serious)',
  warning: 'var(--warning)',
  info: 'var(--accent)',
};
export const SEV_LABEL: Record<Severity, string> = { critical: 'Critical', serious: 'Serious', warning: 'Warning', info: 'Info' };

export function severityIcon(s: Severity): string {
  const c = SEV_COLOR[s];
  if (s === 'critical')
    return `<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 1h6l4 4v6l-4 4H5l-4-4V5z" fill="${c}"/><path d="M8 4.5v4.5M8 11v.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>`;
  if (s === 'serious' || s === 'warning')
    return `<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l7 12.5H1z" fill="${c}"/><path d="M8 6v4M8 11.8v.4" stroke="#0b0b0b" stroke-width="1.8" stroke-linecap="round"/></svg>`;
  return `<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="${c}"/><path d="M8 7.2v4.3M8 4.6v.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>`;
}

function stat(k: string, v: string, s?: string) {
  return `<div class="stat"><div class="k">${k}</div><div class="v" title="${escapeHtml(v)}">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
}

export function renderSummary(el: HTMLElement, c: PanelCtx) {
  const { analysis: a, parsed: p, settings: s } = c;
  const mat = materialUsage(a.filamentMm, s.material.diameter, s.material.density, s.material.costPerKg);
  const b = a.printBounds;
  const size = b ? `${fmtNum(b.max[0] - b.min[0], 1)} × ${fmtNum(b.max[1] - b.min[1], 1)} × ${fmtNum(b.max[2] - b.min[2], 1)}` : '—';
  const delta = (v: number | undefined) => (v && a.plannedSeconds > 0 ? `${v > a.plannedSeconds ? '+' : ''}${(((v - a.plannedSeconds) / a.plannedSeconds) * 100).toFixed(0)}%` : '');
  const totalDist = a.extrudeMm + a.travelMm;
  const st = p.settings;
  const detected: [string, string | undefined][] = [
    ['Slicer', st.slicer],
    ['Printer', st.printer],
    ['Flavor', st.flavor],
    ['Filament', st.filamentType],
    ['Filament Ø', st.filamentDiameter !== undefined ? `${st.filamentDiameter} mm` : undefined],
    ['Nozzle Ø', st.nozzleDiameter !== undefined ? `${st.nozzleDiameter} mm` : undefined],
    ['Layer height', st.layerHeight !== undefined ? `${st.layerHeight} mm` : undefined],
    ['First layer', st.firstLayerHeight !== undefined ? `${st.firstLayerHeight} mm` : undefined],
    ['Nozzle temp', st.nozzleTemp !== undefined ? `${st.nozzleTemp} °C` : undefined],
    ['Bed temp', st.bedTemp !== undefined ? `${st.bedTemp} °C` : undefined],
    ['Slicer filament', st.slicerFilamentMm !== undefined ? fmtLength(st.slicerFilamentMm) : undefined],
  ];
  const detectedRows = detected.filter(([, v]) => v !== undefined);

  el.innerHTML = `
    <div class="hero">
      <div class="hero-label">Estimated print time · trapezoidal planner</div>
      <div class="hero-value">${fmtDuration(a.plannedSeconds)}</div>
      <div class="compare">
        <span class="muted">Naive (Σ distance / feedrate)</span><span class="num">${fmtDuration(a.naiveSeconds)}</span><span class="num delta">${delta(a.naiveSeconds)}</span>
        <span class="muted">Slicer's own estimate</span><span class="num">${a.slicerSeconds ? fmtDuration(a.slicerSeconds) : '<span class="muted">not in file</span>'}</span><span class="num delta">${delta(a.slicerSeconds)}</span>
        <span class="muted">Travel, retract &amp; dwell share</span><span class="num">${fmtDuration(a.nonExtrudeSeconds)}</span><span class="num delta">${pct(a.nonExtrudeSeconds, a.plannedSeconds, 0)}</span>
      </div>
    </div>

    <h3>Material · ${escapeHtml(s.material.name)} Ø${s.material.diameter} mm</h3>
    <div class="stats">
      ${stat('Filament length', fmtLength(a.filamentMm))}
      ${stat('Mass', `${fmtNum(mat.grams, 1)} g`, `ρ ${s.material.density} g/cm³`)}
      ${stat('Volume', `${fmtNum(mat.volumeCm3, 2)} cm³`)}
      ${stat('Cost', `${escapeHtml(s.material.currency)}${fmtNum(mat.cost, 2)}`, `at ${escapeHtml(s.material.currency)}${s.material.costPerKg}/kg`)}
    </div>

    <h3>Geometry</h3>
    <div class="stats">
      ${stat('Print size (mm)', size, b ? `X ${fmtNum(b.min[0], 1)}…${fmtNum(b.max[0], 1)} · Y ${fmtNum(b.min[1], 1)}…${fmtNum(b.max[1], 1)}` : '')}
      ${stat('Layers', fmtInt(a.layerCount), `from ${p.meta.layerSource === 'comments' ? 'slicer comments' : 'Z changes'}`)}
      ${stat('Layer height', `${fmtNum(a.layerHeight.median, 2)} mm`, `first ${fmtNum(a.layerHeight.first, 2)} · range ${fmtNum(a.layerHeight.min, 2)}–${fmtNum(a.layerHeight.max, 2)}`)}
      ${stat('Extrusion width', `${fmtNum(a.width.median, 2)} mm`, `p5–p95 ${fmtNum(a.width.p5, 2)}–${fmtNum(a.width.p95, 2)}`)}
    </div>

    <h3>Motion</h3>
    <div class="split-bar" role="img" aria-label="Extrusion vs travel distance">
      <div style="flex:${a.extrudeMm};background:#338ced" title="Extrusion"></div>
      <div style="flex:${a.travelMm};background:#8f9bb0" title="Travel"></div>
    </div>
    <div class="small muted" style="display:flex;justify-content:space-between;margin-bottom:8px">
      <span><span style="color:#338ced">■</span> Extrusion ${fmtLength(a.extrudeMm)} (${pct(a.extrudeMm, totalDist, 0)})</span>
      <span><span style="color:#8f9bb0">■</span> Travel ${fmtLength(a.travelMm)} (${pct(a.travelMm, totalDist, 0)})</span>
    </div>
    <table class="kv">
      <tr><td>Moves (extrude / travel)</td><td>${fmtInt(a.moveCount)} (${fmtInt(a.extrudeMoves)} / ${fmtInt(a.travelMoves)})</td></tr>
      <tr><td>Retractions · Z-hops</td><td>${fmtInt(a.retractions)} · ${fmtInt(a.zHops)}</td></tr>
      <tr><td>Arcs (G2/G3)</td><td>${fmtInt(a.arcs)}</td></tr>
      <tr><td>Feedrate, extrusion (min / avg / max)</td><td>${fmtNum(a.feedrate.min, 0)} / ${fmtNum(a.feedrate.avgExtrude, 0)} / ${fmtNum(a.feedrate.max, 0)} mm/s</td></tr>
      <tr><td>Volumetric flow (avg / peak)</td><td>${fmtNum(a.flow.avg, 1)} / ${fmtNum(a.flow.max, 1)} mm³/s</td></tr>
      <tr><td>Dwell time</td><td>${fmtDuration(a.dwellSeconds)}</td></tr>
    </table>

    ${
      detectedRows.length
        ? `<h3>Detected slicer settings</h3><table class="kv">${detectedRows.map(([k, v]) => `<tr><td>${k}</td><td>${escapeHtml(v!)}</td></tr>`).join('')}</table>`
        : ''
    }

    <h3>File</h3>
    <table class="kv">
      <tr><td>Name</td><td>${escapeHtml(c.fileName)}</td></tr>
      <tr><td>Size · lines</td><td>${fmtBytes(p.meta.byteLength)} · ${fmtInt(p.meta.lineCount)}</td></tr>
      <tr><td>Extrusion mode · units</td><td>${p.meta.extrusionMode} E · ${p.meta.units}</td></tr>
      <tr><td>Parse · analysis time</td><td>${fmtInt(p.meta.parseMs)} ms · ${fmtInt(c.analysisMs)} ms</td></tr>
    </table>
  `;
}

// ---------------------------------------------------------------- time panel

export class TimePanel {
  private chart: LayerTimeChart;
  private featEl: HTMLElement;
  private layerEl: HTMLElement;
  private tableBody: HTMLTableSectionElement;
  private ctx: PanelCtx | null = null;
  private current = -1;

  constructor(el: HTMLElement, private onSelect: (layer: number) => void) {
    el.innerHTML = '';
    const chartHost = h('div');
    this.featEl = h('div');
    this.layerEl = h('div');
    const table = h('table', { class: 'data-table' });
    table.innerHTML = '<thead><tr><th>Layer</th><th>Z mm</th><th>h mm</th><th>Time</th><th>Filament</th><th>Retr.</th></tr></thead>';
    this.tableBody = h('tbody');
    table.append(this.tableBody);
    this.tableBody.addEventListener('click', (e) => {
      const tr = (e.target as HTMLElement).closest('tr');
      if (tr?.dataset.layer) this.onSelect(Number(tr.dataset.layer));
    });
    const details = h('details', { class: 'table-view' }, h('summary', {}, 'Per-layer table'), h('div', { class: 'table-scroll' }, table));
    el.append(
      h('h3', {}, 'Time per layer'),
      chartHost,
      h('p', { class: 'hint' }, 'Click a bar to jump to that layer.'),
      details,
      h('h3', {}, 'Current layer'),
      this.layerEl,
      h('h3', {}, 'Time by feature (extrusion moves)'),
      this.featEl,
    );
    this.chart = new LayerTimeChart(chartHost, onSelect);
  }

  update(ctx: PanelCtx) {
    this.ctx = ctx;
    const a = ctx.analysis;
    this.chart.setData(a.layers, ctx.settings.checks.minLayerTime);
    const total = a.plannedSeconds || 1;
    const rows = [...a.features]
      .sort((x, y) => y.time - x.time)
      .map(
        (f) => `<div class="feat-row">
          <span class="sw" style="background:${f.color}"></span><span>${escapeHtml(f.name)}</span>
          <span class="num">${fmtDuration(f.time)}</span><span class="num muted">${pct(f.time, total, 0)}</span>
          <div class="bar"><div style="width:${(100 * f.time) / total}%;background:${f.color}"></div></div>
        </div>`,
      );
    rows.push(`<div class="feat-row">
        <span class="sw" style="background:#8f9bb0"></span><span>Travel, retraction &amp; dwell</span>
        <span class="num">${fmtDuration(a.nonExtrudeSeconds)}</span><span class="num muted">${pct(a.nonExtrudeSeconds, total, 0)}</span>
        <div class="bar"><div style="width:${(100 * a.nonExtrudeSeconds) / total}%;background:#8f9bb0"></div></div>
      </div>`);
    this.featEl.innerHTML = rows.join('');
    // per-layer table (cap rows for huge files)
    const maxRows = 3000;
    this.tableBody.innerHTML = a.layers
      .slice(0, maxRows)
      .map(
        (L) =>
          `<tr data-layer="${L.index}"><td>${L.index + 1}</td><td>${L.z.toFixed(2)}</td><td>${L.height.toFixed(2)}</td><td>${fmtDuration(L.time)}</td><td>${fmtLength(L.filamentMm)}</td><td>${L.retractions}</td></tr>`,
      )
      .join('');
    this.current = -1;
  }

  setLayer(l: number) {
    if (!this.ctx) return;
    this.chart.setCurrent(l);
    if (l === this.current) return;
    const prev = this.tableBody.querySelector('tr.current');
    prev?.classList.remove('current');
    this.tableBody.querySelector(`tr[data-layer="${l}"]`)?.classList.add('current');
    this.current = l;
    const L = this.ctx.analysis.layers[l];
    if (!L) return;
    const issues = this.ctx.issues.filter((i) => i.layer === l);
    this.layerEl.innerHTML = `<table class="kv">
      <tr><td>Layer</td><td>${l + 1} of ${this.ctx.analysis.layerCount}</td></tr>
      <tr><td>Z · height</td><td>${L.z.toFixed(3)} mm · ${L.height.toFixed(3)} mm</td></tr>
      <tr><td>Time</td><td>${fmtDuration(L.time)}</td></tr>
      <tr><td>Extrusion · travel</td><td>${fmtLength(L.extrudeMm)} · ${fmtLength(L.travelMm)}</td></tr>
      <tr><td>Filament</td><td>${fmtLength(L.filamentMm)}</td></tr>
      <tr><td>Retractions</td><td>${L.retractions}</td></tr>
      <tr><td>Issues on this layer</td><td>${issues.length ? issues.map((i) => `<span class="sev-${i.severity}">${escapeHtml(i.title)}</span>`).join('<br>') : 'none'}</td></tr>
    </table>`;
  }

  redrawChart() {
    this.chart.draw();
  }
}

// ---------------------------------------------------------------- issues panel

export function renderIssues(el: HTMLElement, issues: Issue[], hidden: Set<Severity>, onJump: (i: Issue) => void, onToggle: (s: Severity) => void) {
  el.innerHTML = '';
  const counts: Record<Severity, number> = { critical: 0, serious: 0, warning: 0, info: 0 };
  for (const i of issues) counts[i.severity]++;
  const filters = h('div', { class: 'issue-filters' });
  (Object.keys(counts) as Severity[]).forEach((s) => {
    const chip = h('button', { class: `chip ${hidden.has(s) ? '' : 'on'}`, 'aria-pressed': String(!hidden.has(s)) });
    chip.innerHTML = `${severityIcon(s)} ${SEV_LABEL[s]} <b>${counts[s]}</b>`;
    chip.addEventListener('click', () => onToggle(s));
    filters.append(chip);
  });
  el.append(filters);
  if (!issues.length) {
    const ok = h('div', { class: 'all-clear' });
    ok.innerHTML = `<svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="var(--good)"/><path d="M4.5 8.2l2.3 2.3 4.7-4.8" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>
      <div><b>No issues found</b><div class="muted small">with the current checks. Thresholds are in Settings → Checks.</div></div>`;
    el.append(ok);
    return;
  }
  const list = issues.filter((i) => !hidden.has(i.severity));
  for (const i of list) {
    const btn = h('button', { class: 'issue', type: 'button' });
    btn.innerHTML = `${severityIcon(i.severity)}
      <span class="title"><span class="sev-label sev-${i.severity}">${SEV_LABEL[i.severity]}</span>${escapeHtml(i.title)}</span>
      <span class="where">${i.layer >= 0 ? `Layer ${i.layer + 1}` : ''}</span>
      <span class="detail">${escapeHtml(i.detail)}</span>`;
    if (i.layer >= 0) btn.addEventListener('click', () => onJump(i));
    else btn.style.cursor = 'default';
    el.append(btn);
  }
}

// ---------------------------------------------------------------- settings panel

type Path = (string | number)[];

function getAt(obj: unknown, path: Path): unknown {
  return path.reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k as string], obj);
}
function setAt(obj: unknown, path: Path, v: unknown) {
  const last = path[path.length - 1];
  const parent = getAt(obj, path.slice(0, -1)) as Record<string, unknown>;
  parent[last as string] = v;
}

export function renderSettings(el: HTMLElement, s: AppSettings, onChange: (s: AppSettings, kind: 'machine' | 'material' | 'checks') => void) {
  el.innerHTML = '';
  const num = (label: string, path: Path, kind: 'machine' | 'material' | 'checks', step = 'any', title?: string) => {
    const input = h('input', { type: 'number', step, value: String(getAt(s, path)), title });
    input.addEventListener('change', () => {
      const v = parseFloat(input.value);
      if (!Number.isFinite(v)) return;
      setAt(s, path, v);
      if (kind === 'machine') {
        s.presetKey = 'custom';
        presetSel.value = 'custom';
      }
      onChange(s, kind);
    });
    return h('label', { class: 'field' }, h('span', { title: title ?? label }, label), input);
  };
  const check = (label: string, path: Path, kind: 'machine' | 'material' | 'checks') => {
    const input = h('input', { type: 'checkbox' });
    input.checked = Boolean(getAt(s, path));
    input.addEventListener('change', () => {
      setAt(s, path, input.checked);
      onChange(s, kind);
    });
    return h('label', { class: 'check' }, input, label);
  };

  // machine
  const presetSel = h('select');
  for (const [k, v] of Object.entries(MACHINE_PRESETS)) presetSel.append(h('option', { value: k }, v.label));
  presetSel.append(h('option', { value: 'custom' }, 'Custom'));
  presetSel.value = s.presetKey;
  presetSel.addEventListener('change', () => {
    const p = MACHINE_PRESETS[presetSel.value];
    if (!p) return;
    s.presetKey = presetSel.value;
    s.machine = cloneLimits(p.limits);
    onChange(s, 'machine');
    renderSettings(el, s, onChange);
  });
  const jdSel = h('select');
  jdSel.append(h('option', { value: 'jd' }, 'Junction deviation (Marlin 2)'), h('option', { value: 'jerk' }, 'Classic jerk'));
  jdSel.value = s.machine.junctionMode;
  jdSel.addEventListener('change', () => {
    s.machine.junctionMode = jdSel.value as 'jd' | 'jerk';
    s.presetKey = 'custom';
    presetSel.value = 'custom';
    onChange(s, 'machine');
  });

  const axes = ['x', 'y', 'z', 'e'] as const;
  el.append(
    h('h3', {}, 'Machine limits (time planner)'),
    h('label', { class: 'field full' }, h('span', {}, 'Preset'), presetSel),
    h('p', { class: 'hint' }, 'Max feedrate per axis, mm/s'),
    h('div', { class: 'form-grid four' }, ...axes.map((a) => num(a.toUpperCase(), ['machine', 'maxFeedrate', a], 'machine'))),
    h('p', { class: 'hint' }, 'Max acceleration per axis, mm/s²'),
    h('div', { class: 'form-grid four' }, ...axes.map((a) => num(a.toUpperCase(), ['machine', 'maxAccel', a], 'machine'))),
    h('p', { class: 'hint' }, 'Move acceleration (M204), mm/s²'),
    h(
      'div',
      { class: 'form-grid four' },
      num('Print', ['machine', 'printAccel'], 'machine'),
      num('Travel', ['machine', 'travelAccel'], 'machine'),
      num('Retract', ['machine', 'retractAccel'], 'machine'),
      num('Min v', ['machine', 'minPlannerSpeed'], 'machine', 'any', 'Minimum planner speed at full stops, mm/s'),
    ),
    h('label', { class: 'field full', style: 'margin-top:8px' }, h('span', {}, 'Cornering model'), jdSel),
    h(
      'div',
      { class: 'form-grid four', style: 'margin-top:8px' },
      num('JD mm', ['machine', 'junctionDeviation'], 'machine', 'any', 'Junction deviation, mm (M205 J)'),
      ...(['x', 'y', 'e'] as const).map((a) => num(`Jerk ${a.toUpperCase()}`, ['machine', 'jerk', a], 'machine', 'any', `Jerk ${a.toUpperCase()}, mm/s (M205)`)),
    ),
    h('div', { class: 'form-grid', style: 'margin-top:8px' }, check('Apply M201/M203/M204/M205 found in the file', ['machine', 'useGcodeLimits'], 'machine')),
  );

  // material
  const matSel = h('select');
  for (const m of MATERIALS) matSel.append(h('option', { value: m.name }, m.name));
  matSel.append(h('option', { value: 'Custom' }, 'Custom'));
  matSel.value = MATERIALS.some((m) => m.name === s.material.name) ? s.material.name : 'Custom';
  matSel.addEventListener('change', () => {
    const m = MATERIALS.find((x) => x.name === matSel.value);
    s.material.name = matSel.value;
    if (m) {
      s.material.density = m.density;
      s.material.costPerKg = m.costPerKg;
    }
    onChange(s, 'material');
    renderSettings(el, s, onChange);
  });
  el.append(
    h('h3', {}, 'Material'),
    h(
      'div',
      { class: 'form-grid' },
      h('label', { class: 'field' }, h('span', {}, 'Preset'), matSel),
      num('Filament Ø, mm', ['material', 'diameter'], 'material'),
      num('Density, g/cm³', ['material', 'density'], 'material'),
      num('Cost per kg', ['material', 'costPerKg'], 'material'),
    ),
  );

  // checks
  el.append(
    h('h3', {}, 'Checks'),
    h(
      'div',
      { class: 'form-grid' },
      num('Bed X, mm', ['checks', 'buildVolume', 'x'], 'checks'),
      num('Bed Y, mm', ['checks', 'buildVolume', 'y'], 'checks'),
      num('Max Z, mm', ['checks', 'buildVolume', 'z'], 'checks'),
      num('Nozzle Ø, mm', ['checks', 'nozzleDiameter'], 'checks'),
      check('Origin at bed centre (delta / Klipper-style)', ['checks', 'originCenter'], 'checks'),
      num('Long travel, mm', ['checks', 'longTravelMm'], 'checks', 'any', 'Travel longer than this without retraction is flagged'),
      num('Min layer time, s', ['checks', 'minLayerTime'], 'checks'),
      num('Layer-height tol.', ['checks', 'layerHeightTolerance'], 'checks', 'any', 'Fractional deviation from the median, e.g. 0.25 = 25%'),
      num('Max retractions/layer', ['checks', 'maxRetractionsPerLayer'], 'checks'),
      num('Max flow, mm³/s', ['checks', 'maxFlow'], 'checks', 'any', 'Hot-end volumetric flow limit'),
      num('Bridge span, mm', ['checks', 'enclosureMm'], 'checks', 'any', 'Material below within this distance on all sides counts as support'),
      check('Detect unsupported overhangs / bridges', ['checks', 'detectOverhangs'], 'checks'),
    ),
    h('p', { class: 'hint' }, 'Settings are saved in this browser. Changing machine limits re-runs the planner in the background.'),
  );
}
