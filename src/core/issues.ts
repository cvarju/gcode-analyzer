// Rule-based issue detection. Pure TS, operates on parsed data + analysis output.

import { Analysis, PerMoveData } from './analysis';
import {
  F_DWELL,
  F_EXTRUDE,
  F_HOME,
  F_RETRACT,
  F_TRAVEL,
  F_UNRETRACT,
  FEATURE_BRIDGE,
  FEATURE_SKIRT,
  FEATURE_SUPPORT,
  ParsedGcode,
} from './types';

export type Severity = 'critical' | 'serious' | 'warning' | 'info';

export interface Issue {
  severity: Severity;
  category: string;
  title: string;
  detail: string;
  layer: number;
  move: number;
}

export interface CheckConfig {
  buildVolume: { x: number; y: number; z: number };
  /** true for delta / origin-at-centre machines: X,Y range is [-x/2, x/2] */
  originCenter: boolean;
  /** travel moves longer than this without a retraction are flagged, mm */
  longTravelMm: number;
  /** layers faster than this are flagged as a cooling risk, s */
  minLayerTime: number;
  /** relative deviation from the median layer height that is flagged */
  layerHeightTolerance: number;
  maxRetractionsPerLayer: number;
  /** hot-end volumetric flow limit, mm^3/s */
  maxFlow: number;
  detectOverhangs: boolean;
  /** report a layer when more than this length of extrusion is unsupported, mm */
  overhangMinMm: number;
  /** material below within this distance on all four sides counts as support (bridging span), mm */
  enclosureMm: number;
  nozzleDiameter: number;
}

export const DEFAULT_CHECKS: CheckConfig = {
  buildVolume: { x: 220, y: 220, z: 250 },
  originCenter: false,
  longTravelMm: 20,
  minLayerTime: 8,
  layerHeightTolerance: 0.25,
  maxRetractionsPerLayer: 60,
  maxFlow: 15,
  detectOverhangs: true,
  overhangMinMm: 3,
  enclosureMm: 5,
  nozzleDiameter: 0.4,
};

const MAX_PER_CATEGORY = 40;
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, serious: 1, warning: 2, info: 3 };

const fmt = (v: number, d = 1) => v.toFixed(d);

export function detectIssues(p: ParsedGcode, a: Analysis, pm: PerMoveData, cfg: CheckConfig): Issue[] {
  const out: Issue[] = [];
  const perCat = new Map<string, number>();
  const overflow = new Map<string, { count: number; severity: Severity }>();
  const push = (iss: Issue) => {
    const c = perCat.get(iss.category) ?? 0;
    if (c >= MAX_PER_CATEGORY) {
      const o = overflow.get(iss.category) ?? { count: 0, severity: iss.severity };
      o.count++;
      overflow.set(iss.category, o);
      return;
    }
    perCat.set(iss.category, c + 1);
    out.push(iss);
  };

  const n = p.moveCount;
  const pos = p.pos;
  const layers = a.layers;
  const bv = cfg.buildVolume;
  const xmin = cfg.originCenter ? -bv.x / 2 : 0,
    xmax = cfg.originCenter ? bv.x / 2 : bv.x;
  const ymin = cfg.originCenter ? -bv.y / 2 : 0,
    ymax = cfg.originCenter ? bv.y / 2 : bv.y;
  const tol = 0.01;

  // first / last extrusion: travel checks only between them
  let firstExtrude = -1,
    lastExtrude = -1;
  for (let i = 0; i < n; i++)
    if (p.flags[i] & F_EXTRUDE) {
      if (firstExtrude < 0) firstExtrude = i;
      lastExtrude = i;
    }

  // ---- per-move scans, aggregated per layer ----
  for (const L of layers) {
    let oobExtrude = 0,
      oobTravel = 0,
      oobFirst = -1,
      oobWorst = '';
    let longTravels = 0,
      longFirst = -1,
      longMax = 0;
    let clamped = 0,
      clampedFirst = -1,
      clampedMaxF = 0,
      clampedMaxN = 0;
    let flowOver = 0,
      flowFirst = -1,
      flowMax = 0;
    let retracted = false;
    for (let i = L.start; i < L.end; i++) {
      const fl = p.flags[i];
      if (fl & (F_HOME | F_DWELL)) continue;
      const x = pos[3 * i + 3],
        y = pos[3 * i + 4],
        z = pos[3 * i + 5];
      if (x < xmin - tol || x > xmax + tol || y < ymin - tol || y > ymax + tol || z < -tol || z > bv.z + tol) {
        if (fl & F_EXTRUDE) oobExtrude++;
        else oobTravel++;
        if (oobFirst < 0) {
          oobFirst = i;
          oobWorst = `X${fmt(x, 2)} Y${fmt(y, 2)} Z${fmt(z, 2)}`;
        }
      }
      if (fl & F_RETRACT) retracted = true;
      else if (fl & (F_UNRETRACT | F_EXTRUDE)) retracted = false;
      if (fl & F_TRAVEL && !(fl & F_RETRACT) && !retracted && i > firstExtrude && i < lastExtrude) {
        const dx = x - pos[3 * i],
          dy = y - pos[3 * i + 1];
        const len = Math.hypot(dx, dy);
        if (len > cfg.longTravelMm) {
          longTravels++;
          if (longFirst < 0) longFirst = i;
          if (len > longMax) longMax = len;
        }
      }
      const F = p.feed[i];
      const nom = pm.nominal[i];
      if (nom > 0 && F > nom * 1.02 + 0.5) {
        clamped++;
        if (clampedFirst < 0) clampedFirst = i;
        if (F - nom > clampedMaxF - clampedMaxN) {
          clampedMaxF = F;
          clampedMaxN = nom;
        }
      }
      if (fl & F_EXTRUDE && pm.flow[i] > cfg.maxFlow) {
        const dx = x - pos[3 * i],
          dy = y - pos[3 * i + 1];
        if (Math.hypot(dx, dy) > 1) {
          flowOver++;
          if (flowFirst < 0) flowFirst = i;
          if (pm.flow[i] > flowMax) flowMax = pm.flow[i];
        }
      }
    }
    if (oobExtrude + oobTravel > 0) {
      push({
        severity: oobExtrude > 0 ? 'critical' : 'warning',
        category: 'Build volume',
        title: oobExtrude > 0 ? 'Extrusion outside build volume' : 'Travel outside build volume',
        detail: `${oobExtrude + oobTravel} move(s) leave the ${bv.x}x${bv.y}x${bv.z} mm volume (first at ${oobWorst}).`,
        layer: L.index,
        move: oobFirst,
      });
    }
    if (longTravels > 0) {
      push({
        severity: 'warning',
        category: 'Stringing risk',
        title: 'Long travel without retraction',
        detail: `${longTravels} travel move(s) over ${cfg.longTravelMm} mm with filament not retracted (longest ${fmt(longMax)} mm).`,
        layer: L.index,
        move: longFirst,
      });
    }
    if (clamped > 0) {
      push({
        severity: 'info',
        category: 'Feedrate limit',
        title: 'Feedrate exceeds machine limits',
        detail: `${clamped} move(s) request more than the axis limits allow (e.g. ${fmt(clampedMaxF, 0)} mm/s commanded, ${fmt(clampedMaxN, 0)} mm/s possible). Firmware will clamp them.`,
        layer: L.index,
        move: clampedFirst,
      });
    }
    if (flowOver > 0) {
      push({
        severity: 'serious',
        category: 'Volumetric flow',
        title: 'Volumetric flow above hot-end limit',
        detail: `${flowOver} move(s) exceed ${cfg.maxFlow} mm³/s (peak ${fmt(flowMax)} mm³/s). Risk of under-extrusion.`,
        layer: L.index,
        move: flowFirst,
      });
    }
    if (L.extrudeMm > 0 && L.time < cfg.minLayerTime) {
      push({
        severity: 'warning',
        category: 'Cooling',
        title: 'Very short layer time',
        detail: `Layer prints in ${fmt(L.time)} s (< ${cfg.minLayerTime} s). The previous layer may not have cooled; consider min-layer-time slowdown or printing multiple parts.`,
        layer: L.index,
        move: L.start,
      });
    }
    if (L.retractions > cfg.maxRetractionsPerLayer) {
      push({
        severity: 'warning',
        category: 'Retractions',
        title: 'Excessive retractions on layer',
        detail: `${L.retractions} retractions on this layer (> ${cfg.maxRetractionsPerLayer}). Repeated retraction over the same filament section can grind it.`,
        layer: L.index,
        move: L.start,
      });
    }
  }

  // ---- layer height consistency ----
  const med = a.layerHeight.median;
  if (med > 0) {
    for (let l = 1; l < layers.length; l++) {
      const h = layers[l].height;
      if (layers[l].extrudeMm <= 0) continue;
      if (h <= 0) {
        push({
          severity: 'serious',
          category: 'Layer height',
          title: 'Non-increasing layer Z',
          detail: `Layer Z ${fmt(layers[l].z, 3)} mm is not above the previous layer (${fmt(layers[l - 1].z, 3)} mm).`,
          layer: l,
          move: layers[l].start,
        });
      } else if (Math.abs(h - med) > cfg.layerHeightTolerance * med) {
        push({
          severity: 'info',
          category: 'Layer height',
          title: 'Inconsistent layer height',
          detail: `Layer height ${fmt(h, 3)} mm vs median ${fmt(med, 3)} mm (variable layer height or a Z jump).`,
          layer: l,
          move: layers[l].start,
        });
      }
    }
  }

  // ---- unsupported extrusion (overhang / bridge) ----
  if (cfg.detectOverhangs && layers.length > 1) {
    const cell = Math.max(0.2, cfg.nozzleDiameter);
    const step = cell / 2;
    const key = (x: number, y: number) => (Math.floor(x / cell) + 50000) * 100000 + (Math.floor(y / cell) + 50000);
    const rasterize = (L: (typeof layers)[number], set: Set<number>) => {
      for (let i = L.start; i < L.end; i++) {
        if (!(p.flags[i] & F_EXTRUDE)) continue;
        const x0 = pos[3 * i],
          y0 = pos[3 * i + 1];
        const dx = pos[3 * i + 3] - x0,
          dy = pos[3 * i + 4] - y0;
        const len = Math.hypot(dx, dy);
        const k = Math.max(1, Math.ceil(len / step));
        for (let s = 0; s <= k; s++) set.add(key(x0 + (dx * s) / k, y0 + (dy * s) / k));
      }
    };
    const reach = Math.max(2, Math.round(cfg.enclosureMm / cell));
    const enclosed = (set: Set<number>, cx: number, cy: number) => {
      const hit = (sx: number, sy: number) => {
        for (let k = 1; k <= reach; k++) if (set.has((cx + sx * k) * 100000 + cy + sy * k)) return true;
        return false;
      };
      return hit(1, 0) && hit(-1, 0) && hit(0, 1) && hit(0, -1);
    };
    let prev = new Set<number>();
    rasterize(layers[0], prev);
    for (let l = 1; l < layers.length; l++) {
      const L = layers[l];
      const cur = new Set<number>();
      let unsupported = 0,
        first = -1,
        bridgeLabelled = 0;
      for (let i = L.start; i < L.end; i++) {
        if (!(p.flags[i] & F_EXTRUDE)) continue;
        const f = p.feature[i];
        const x0 = pos[3 * i],
          y0 = pos[3 * i + 1];
        const dx = pos[3 * i + 3] - x0,
          dy = pos[3 * i + 4] - y0;
        const len = Math.hypot(dx, dy);
        const k = Math.max(1, Math.ceil(len / step));
        const checkThis = f !== FEATURE_SUPPORT && f !== FEATURE_SKIRT;
        for (let s = 0; s <= k; s++) {
          const x = x0 + (dx * s) / k,
            y = y0 + (dy * s) / k;
          cur.add(key(x, y));
          if (!checkThis || s === 0) continue;
          const cx = Math.floor(x / cell) + 50000,
            cy = Math.floor(y / cell) + 50000;
          let ok = false;
          for (let ox = -1; ox <= 1 && !ok; ox++)
            for (let oy = -1; oy <= 1 && !ok; oy++) if (prev.has((cx + ox) * 100000 + cy + oy)) ok = true;
          // Not directly on top of a bead: accept it if it is enclosed by the layer below
          // in both X and Y (sparse infill / skin spanning between walls), reject otherwise.
          if (!ok) ok = enclosed(prev, cx, cy);
          if (!ok) {
            const segLen = len / k;
            unsupported += segLen;
            if (f === FEATURE_BRIDGE) bridgeLabelled += segLen;
            if (first < 0) first = i;
          }
        }
      }
      if (unsupported > cfg.overhangMinMm) {
        const mostlyBridge = bridgeLabelled > unsupported * 0.6;
        push({
          severity: mostlyBridge ? 'info' : 'warning',
          category: 'Overhang',
          title: mostlyBridge ? 'Bridge over open space' : 'Possible unsupported overhang',
          detail: `${fmt(unsupported)} mm of extrusion has no material from the layer below within ~${fmt(cell * 1.5, 2)} mm${
            mostlyBridge ? ' (slicer labelled it as bridge/overhang).' : '. Check that supports or bridging settings are adequate.'
          }`,
          layer: l,
          move: first,
        });
      }
      prev = cur;
    }
  }

  overflow.forEach((o, cat) => {
    out.push({
      severity: o.severity,
      category: cat,
      title: `${o.count} more "${cat}" issue(s) not listed`,
      detail: 'Only the first 40 issues of each category are listed individually.',
      layer: -1,
      move: -1,
    });
  });

  const lk = (l: number) => (l < 0 ? 1e9 : l);
  out.sort((x, y) => SEVERITY_ORDER[x.severity] - SEVERITY_ORDER[y.severity] || lk(x.layer) - lk(y.layer));
  return out;
}
