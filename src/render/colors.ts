// Per-move colour computation for the different colour modes (pure, no Three.js).

import type { PerMoveData } from '../core/analysis';
import { F_EXTRUDE, FEATURES, ParsedGcode } from '../core/types';

export type ColorMode = 'feature' | 'feedrate' | 'speed' | 'flow' | 'width' | 'layer';

export const COLOR_MODES: { id: ColorMode; label: string }[] = [
  { id: 'feature', label: 'Feature type' },
  { id: 'feedrate', label: 'Feedrate (commanded)' },
  { id: 'speed', label: 'Speed (simulated avg.)' },
  { id: 'flow', label: 'Volumetric flow' },
  { id: 'width', label: 'Extrusion width (est.)' },
  { id: 'layer', label: 'Layer' },
];

export type Legend =
  | { kind: 'categorical'; title: string; items: { name: string; color: string }[] }
  | { kind: 'continuous'; title: string; unit: string; min: number; max: number; stops: string[]; decimals: number };

/** Single-hue blue sequential ramp, dark-surface steps (low = recedes toward the surface). */
export const SEQ_STOPS = ['#1757ac', '#2370cd', '#338ced', '#6aabf1', '#9dc8f7', '#cce3fd'];
export const TRAVEL_COLOR = '#8f9bb0';

function hexToRgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

const SEQ_RGB = SEQ_STOPS.map(hexToRgb);

/** sample the sequential ramp at t in [0,1] */
export function rampRgb(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (SEQ_RGB.length - 1);
  const i = Math.min(SEQ_RGB.length - 2, Math.floor(x));
  const f = x - i;
  const a = SEQ_RGB[i],
    b = SEQ_RGB[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

function robustRange(values: Float32Array, mask: (i: number) => boolean): [number, number] {
  const sample: number[] = [];
  const stride = Math.max(1, Math.floor(values.length / 100000));
  for (let i = 0; i < values.length; i += stride) if (mask(i) && Number.isFinite(values[i])) sample.push(values[i]);
  if (sample.length === 0) return [0, 1];
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor(sample.length * 0.02)];
  const hi = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.98))];
  if (hi - lo < 1e-6) return [lo - 0.5, hi + 0.5];
  return [lo, hi];
}

export function computeColors(p: ParsedGcode, pm: PerMoveData, mode: ColorMode): { colors: Uint8Array; legend: Legend } {
  const n = p.moveCount;
  const colors = new Uint8Array(n * 3);
  const travel = hexToRgb(TRAVEL_COLOR);
  const isExt = (i: number) => (p.flags[i] & F_EXTRUDE) !== 0;

  if (mode === 'feature') {
    const pal = FEATURES.map((f) => hexToRgb(f.color));
    const used = new Set<number>();
    for (let i = 0; i < n; i++) {
      const c = isExt(i) ? pal[p.feature[i]] ?? pal[0] : travel;
      if (isExt(i)) used.add(p.feature[i]);
      colors[3 * i] = c[0];
      colors[3 * i + 1] = c[1];
      colors[3 * i + 2] = c[2];
    }
    return {
      colors,
      legend: {
        kind: 'categorical',
        title: 'Feature type',
        items: FEATURES.filter((f) => used.has(f.id)).map((f) => ({ name: f.name, color: f.color })),
      },
    };
  }

  let values: Float32Array;
  let title: string;
  let unit: string;
  let decimals = 0;
  switch (mode) {
    case 'feedrate':
      values = p.feed;
      title = 'Feedrate (commanded)';
      unit = 'mm/s';
      break;
    case 'speed':
      values = pm.avgSpeed;
      title = 'Avg. speed incl. accel.';
      unit = 'mm/s';
      break;
    case 'flow':
      values = pm.flow;
      title = 'Volumetric flow';
      unit = 'mm³/s';
      decimals = 1;
      break;
    case 'width':
      values = pm.width;
      title = 'Extrusion width (est.)';
      unit = 'mm';
      decimals = 2;
      break;
    case 'layer':
    default: {
      values = new Float32Array(n);
      for (let i = 0; i < n; i++) values[i] = pm.layer[i] + 1;
      title = 'Layer';
      unit = '';
      break;
    }
  }
  let [lo, hi] = robustRange(values, isExt);
  if (mode === 'layer') {
    lo = 1;
    hi = Math.max(2, p.layerStart.length);
  }
  const span = hi - lo || 1;
  for (let i = 0; i < n; i++) {
    const c = isExt(i) ? rampRgb((values[i] - lo) / span) : travel;
    colors[3 * i] = c[0];
    colors[3 * i + 1] = c[1];
    colors[3 * i + 2] = c[2];
  }
  return { colors, legend: { kind: 'continuous', title, unit, min: lo, max: hi, stops: SEQ_STOPS, decimals } };
}
