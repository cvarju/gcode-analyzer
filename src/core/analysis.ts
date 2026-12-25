// Aggregate statistics computed from a parsed file + planner output. Pure TS.

import { planTimes, MachineLimits, PlanResult } from './planner';
import { F_DWELL, F_EXTRUDE, F_HOME, F_TRAVEL, FEATURE_SKIRT, FEATURE_UNKNOWN, FEATURES, ParsedGcode } from './types';

export interface LayerStat {
  index: number;
  z: number;
  height: number;
  start: number;
  end: number;
  time: number;
  extrudeMm: number;
  travelMm: number;
  filamentMm: number;
  retractions: number;
}

export interface FeatureStat {
  id: number;
  name: string;
  color: string;
  time: number;
  extrudeMm: number;
  filamentMm: number;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface Analysis {
  plannedSeconds: number;
  naiveSeconds: number;
  dwellSeconds: number;
  /** travel, retraction, z-hop and dwell time */
  nonExtrudeSeconds: number;
  slicerSeconds?: number;
  moveCount: number;
  extrudeMoves: number;
  travelMoves: number;
  retractions: number;
  unretractions: number;
  zHops: number;
  arcs: number;
  extrudeMm: number;
  travelMm: number;
  filamentMm: number;
  filamentVolumeMm3: number;
  filamentDiameter: number;
  layerCount: number;
  layers: LayerStat[];
  features: FeatureStat[];
  /** extents of extrusion moves (the printed part; excludes unlabelled purge lines when features are labelled) */
  printBounds: Bounds | null;
  /** extents of every move (incl. travel / purge / parking) */
  allBounds: Bounds | null;
  layerHeight: { first: number; median: number; min: number; max: number };
  feedrate: { min: number; max: number; avgExtrude: number };
  flow: { max: number; avg: number };
  width: { median: number; p5: number; p95: number };
}

export interface PerMoveData {
  /** planner time per move, s */
  time: Float32Array;
  /** allowed cruise speed per move, mm/s */
  nominal: Float32Array;
  /** average planned speed L / t, mm/s */
  avgSpeed: Float32Array;
  /** estimated extrusion width, mm (0 for non-extrusion) */
  width: Float32Array;
  /** volumetric flow at cruise speed, mm^3/s (0 for non-extrusion) */
  flow: Float32Array;
  /** layer index per move */
  layer: Uint32Array;
}

export interface AnalyzeOptions {
  machine: MachineLimits;
  filamentDiameter: number;
}

function quantile(sorted: ArrayLike<number>, q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i];
}

export function moveLayers(p: ParsedGcode): Uint32Array {
  const out = new Uint32Array(p.moveCount);
  const ls = p.layerStart;
  for (let l = 0; l < ls.length; l++) {
    const s = ls[l];
    const e = l + 1 < ls.length ? ls[l + 1] : p.moveCount;
    out.fill(l, s, e);
  }
  return out;
}

export function layerHeights(p: ParsedGcode): Float32Array {
  const h = new Float32Array(p.layerZ.length);
  for (let i = 0; i < h.length; i++) h[i] = i === 0 ? p.layerZ[0] : p.layerZ[i] - p.layerZ[i - 1];
  return h;
}

export function analyze(p: ParsedGcode, opts: AnalyzeOptions): { analysis: Analysis; perMove: PerMoveData; plan: PlanResult } {
  const plan = planTimes(p, opts.machine);
  const n = p.moveCount;
  const pos = p.pos;
  const d = opts.filamentDiameter;
  const filArea = Math.PI * (d / 2) * (d / 2);
  const layerOf = moveLayers(p);
  const heights = layerHeights(p);
  const nominalLayerH = p.settings.layerHeight ?? 0.2;

  const avgSpeed = new Float32Array(n);
  const width = new Float32Array(n);
  const flow = new Float32Array(n);

  const layers: LayerStat[] = [];
  for (let l = 0; l < p.layerStart.length; l++) {
    layers.push({
      index: l,
      z: p.layerZ[l],
      height: heights[l],
      start: p.layerStart[l],
      end: l + 1 < p.layerStart.length ? p.layerStart[l + 1] : n,
      time: 0,
      extrudeMm: 0,
      travelMm: 0,
      filamentMm: 0,
      retractions: 0,
    });
  }
  const feats = FEATURES.map((f) => ({ id: f.id, name: f.name, color: f.color, time: 0, extrudeMm: 0, filamentMm: 0 }));

  let extrudeMm = 0,
    travelMm = 0,
    filament = 0;
  let extrudeMoves = 0,
    travelMoves = 0;
  let fMin = Infinity,
    fMax = 0,
    fWeighted = 0;
  let flowMax = 0,
    flowTimeSum = 0,
    flowVol = 0;
  const pmin: [number, number, number] = [Infinity, Infinity, Infinity];
  const pmax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const amin: [number, number, number] = [Infinity, Infinity, Infinity];
  const amax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const widthSamples: number[] = [];
  const sampleStride = Math.max(1, Math.floor(n / 200000));

  // When the slicer labels features, unlabelled extrusion (purge lines, custom start
  // G-code) is excluded from the part's bounding box.
  let labelled = false;
  for (let i = 0; i < n && !labelled; i++) if (p.flags[i] & F_EXTRUDE && p.feature[i] !== FEATURE_UNKNOWN) labelled = true;

  let retractedPrev = false;
  let nonExtrudeSeconds = 0;
  for (let i = 0; i < n; i++) {
    const fl = p.flags[i];
    const t = plan.times[i];
    const L = layers[layerOf[i]];
    L.time += t;
    if (fl & F_EXTRUDE) feats[p.feature[i]].time += t;
    else nonExtrudeSeconds += t;
    if (fl & (F_HOME | F_DWELL)) continue;
    const x0 = pos[3 * i],
      y0 = pos[3 * i + 1],
      z0 = pos[3 * i + 2];
    const x1 = pos[3 * i + 3],
      y1 = pos[3 * i + 4],
      z1 = pos[3 * i + 5];
    const dx = x1 - x0,
      dy = y1 - y0,
      dz = z1 - z0;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (t > 0 && len > 0) avgSpeed[i] = len / t;
    const de = p.e[i];
    if (de > 0) filament += de;
    // bounds of all motion
    if (x1 < amin[0]) amin[0] = x1;
    if (x1 > amax[0]) amax[0] = x1;
    if (y1 < amin[1]) amin[1] = y1;
    if (y1 > amax[1]) amax[1] = y1;
    if (z1 < amin[2]) amin[2] = z1;
    if (z1 > amax[2]) amax[2] = z1;
    if (fl & F_EXTRUDE) {
      extrudeMoves++;
      extrudeMm += len;
      L.extrudeMm += len;
      L.filamentMm += de;
      const f = feats[p.feature[i]];
      f.extrudeMm += len;
      f.filamentMm += de;
      const F = p.feed[i];
      if (F < fMin) fMin = F;
      if (F > fMax) fMax = F;
      fWeighted += F * len;
      if (!labelled || (p.feature[i] !== FEATURE_UNKNOWN && p.feature[i] !== FEATURE_SKIRT)) {
        pmin[0] = Math.min(pmin[0], x0, x1);
        pmax[0] = Math.max(pmax[0], x0, x1);
        pmin[1] = Math.min(pmin[1], y0, y1);
        pmax[1] = Math.max(pmax[1], y0, y1);
        pmin[2] = Math.min(pmin[2], z0, z1);
        pmax[2] = Math.max(pmax[2], z0, z1);
      }
      if (len > 1e-6) {
        const area = (de * filArea) / len; // cross-section of the deposited bead, mm^2
        let h = heights[layerOf[i]];
        if (!(h > 0.01) || h > 2) h = nominalLayerH;
        // Slic3r bead model: rectangle with semicircular ends, A = (w - h) h + pi h^2 / 4
        const w = area / h + h * (1 - Math.PI / 4);
        width[i] = Math.max(0, w);
        const q = area * plan.nominal[i];
        flow[i] = q;
        if (q > flowMax && len > 0.5) flowMax = q;
        flowVol += de * filArea;
        flowTimeSum += t;
        if (i % sampleStride === 0 && len > 0.3) widthSamples.push(w);
      }
    } else if (fl & F_TRAVEL) {
      travelMoves++;
      travelMm += len;
      L.travelMm += len;
    }
    const retracted = (fl & 4) !== 0;
    if (retracted && !retractedPrev) L.retractions++;
    retractedPrev = retracted ? true : fl & (8 | F_EXTRUDE) ? false : retractedPrev;
  }

  const hs = Array.from(heights.slice(1)).filter((h) => h > 0).sort((a, b) => a - b);
  widthSamples.sort((a, b) => a - b);
  const finite = (b: [number, number, number]) => b.every((v) => Number.isFinite(v));

  const analysis: Analysis = {
    plannedSeconds: plan.totalSeconds,
    naiveSeconds: plan.naiveSeconds,
    dwellSeconds: plan.dwellSeconds,
    nonExtrudeSeconds,
    slicerSeconds: p.settings.slicerTimeSeconds,
    moveCount: n,
    extrudeMoves,
    travelMoves,
    retractions: p.meta.retractions,
    unretractions: p.meta.unretractions,
    zHops: p.meta.zHops,
    arcs: p.meta.arcs,
    extrudeMm,
    travelMm,
    filamentMm: filament,
    filamentVolumeMm3: filament * filArea,
    filamentDiameter: d,
    layerCount: layers.length,
    layers,
    features: feats.filter((f) => f.extrudeMm > 0 || f.time > 0),
    printBounds: finite(pmin) ? { min: pmin, max: pmax } : null,
    allBounds: finite(amin) ? { min: amin, max: amax } : null,
    layerHeight: {
      first: heights[0] ?? 0,
      median: quantile(hs, 0.5),
      min: hs[0] ?? 0,
      max: hs[hs.length - 1] ?? 0,
    },
    feedrate: { min: Number.isFinite(fMin) ? fMin : 0, max: fMax, avgExtrude: extrudeMm > 0 ? fWeighted / extrudeMm : 0 },
    flow: { max: flowMax, avg: flowTimeSum > 0 ? flowVol / flowTimeSum : 0 },
    width: { median: quantile(widthSamples, 0.5), p5: quantile(widthSamples, 0.05), p95: quantile(widthSamples, 0.95) },
  };
  return {
    analysis,
    perMove: { time: plan.times, nominal: plan.nominal, avgSpeed, width, flow, layer: layerOf },
    plan,
  };
}

/** Filament mass and cost; density in g/cm^3, cost per kg. */
export function materialUsage(filamentMm: number, diameterMm: number, density: number, costPerKg: number) {
  const volumeMm3 = filamentMm * Math.PI * (diameterMm / 2) ** 2;
  const grams = (volumeMm3 / 1000) * density;
  return { volumeMm3, volumeCm3: volumeMm3 / 1000, grams, cost: (grams / 1000) * costPerKg };
}

export interface MaterialPreset {
  name: string;
  density: number;
  costPerKg: number;
}

export const MATERIALS: MaterialPreset[] = [
  { name: 'PLA', density: 1.24, costPerKg: 25 },
  { name: 'PETG', density: 1.27, costPerKg: 28 },
  { name: 'ABS', density: 1.04, costPerKg: 26 },
  { name: 'TPU', density: 1.21, costPerKg: 40 },
];
