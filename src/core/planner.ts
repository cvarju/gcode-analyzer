// Trapezoidal motion planner used for print-time estimation. Pure TypeScript.
//
// Model (mirrors Marlin's planner, with unlimited look-ahead):
//  1. Every move is a block with length L, a unit direction u (X,Y,Z,E) and a
//     nominal (cruise) speed v_nom = min(F, v_max,a / |u_a|) over all axes a.
//  2. Block acceleration a = min(a_base, a_max,a / |u_a|) where a_base is the
//     print / travel / retract acceleration (M204 P/T/R).
//  3. The speed allowed at the junction between two blocks is limited by
//     junction deviation (Marlin JD) or classic jerk.
//  4. A backward pass makes sure every block can decelerate to the next
//     block's entry speed; a forward pass makes sure every entry speed is
//     reachable from the previous block. v_entry^2 <= v_exit^2 + 2 a L.
//  5. Each block then runs a trapezoid (accelerate, cruise, decelerate) or a
//     triangle if it is too short to reach v_nom, and its time is summed.

import { F_DWELL, F_EXTRUDE, F_HOME, LimitEvent, ParsedGcode } from './types';

export interface AxisValues {
  x: number;
  y: number;
  z: number;
  e: number;
}

export interface MachineLimits {
  /** mm/s */
  maxFeedrate: AxisValues;
  /** mm/s^2 */
  maxAccel: AxisValues;
  /** mm/s^2 (M204 P) */
  printAccel: number;
  /** mm/s^2 (M204 T) */
  travelAccel: number;
  /** mm/s^2 (M204 R) */
  retractAccel: number;
  junctionMode: 'jd' | 'jerk';
  /** mm (M205 J) */
  junctionDeviation: number;
  /** mm/s (M205 X Y Z E) */
  jerk: AxisValues;
  /** mm/s, speed used at full stops / reversals */
  minPlannerSpeed: number;
  /** apply M201/M203/M204/M205 found in the file on top of these values */
  useGcodeLimits: boolean;
}

export const MACHINE_PRESETS: Record<string, { label: string; limits: MachineLimits }> = {
  marlin: {
    label: 'Generic Marlin (Ender-3 class)',
    limits: {
      maxFeedrate: { x: 500, y: 500, z: 5, e: 25 },
      maxAccel: { x: 500, y: 500, z: 100, e: 5000 },
      printAccel: 500,
      travelAccel: 500,
      retractAccel: 500,
      junctionMode: 'jd',
      junctionDeviation: 0.013,
      jerk: { x: 10, y: 10, z: 0.3, e: 5 },
      minPlannerSpeed: 0.05,
      useGcodeLimits: true,
    },
  },
  prusa: {
    label: 'Prusa MK3S-like (classic jerk)',
    limits: {
      maxFeedrate: { x: 200, y: 200, z: 12, e: 120 },
      maxAccel: { x: 1000, y: 1000, z: 200, e: 5000 },
      printAccel: 1250,
      travelAccel: 1250,
      retractAccel: 1250,
      junctionMode: 'jerk',
      junctionDeviation: 0.02,
      jerk: { x: 8, y: 8, z: 0.4, e: 4.5 },
      minPlannerSpeed: 0.05,
      useGcodeLimits: true,
    },
  },
  corexy: {
    label: 'Fast CoreXY (Voron / Bambu class)',
    limits: {
      maxFeedrate: { x: 500, y: 500, z: 20, e: 60 },
      maxAccel: { x: 10000, y: 10000, z: 500, e: 5000 },
      printAccel: 5000,
      travelAccel: 10000,
      retractAccel: 5000,
      junctionMode: 'jd',
      junctionDeviation: 0.02,
      jerk: { x: 9, y: 9, z: 0.4, e: 2.5 },
      minPlannerSpeed: 0.05,
      useGcodeLimits: false,
    },
  },
};

export function cloneLimits(l: MachineLimits): MachineLimits {
  return {
    ...l,
    maxFeedrate: { ...l.maxFeedrate },
    maxAccel: { ...l.maxAccel },
    jerk: { ...l.jerk },
  };
}

export interface PlanResult {
  /** seconds per move (incl. dwell) */
  times: Float32Array;
  /** cruise speed actually allowed per move after axis limits, mm/s */
  nominal: Float32Array;
  totalSeconds: number;
  /** sum of L / F, ignoring acceleration and axis limits */
  naiveSeconds: number;
  /** sum of dwell time */
  dwellSeconds: number;
}

/**
 * Time to traverse distance L starting at vi, ending at vf, cruising at most
 * vmax with constant acceleration a. Exported for tests.
 */
export function trapezoidTime(L: number, vi: number, vf: number, vmax: number, a: number): number {
  if (L <= 0) return 0;
  if (!(a > 0) || !Number.isFinite(a)) return L / vmax;
  const vi2 = vi * vi,
    vf2 = vf * vf,
    vm2 = vmax * vmax;
  const da = (vm2 - vi2) / (2 * a);
  const dd = (vm2 - vf2) / (2 * a);
  if (da + dd <= L) {
    return (vmax - vi) / a + (vmax - vf) / a + (L - da - dd) / vmax;
  }
  // triangle profile: never reaches vmax
  const vp = Math.sqrt(Math.max(a * L + (vi2 + vf2) / 2, Math.max(vi2, vf2)));
  return Math.max(0, (vp - vi) / a) + Math.max(0, (vp - vf) / a);
}

function applyEvent(lim: MachineLimits, ev: LimitEvent) {
  const v = ev.values;
  const set = (o: AxisValues) => {
    if (v.X !== undefined) o.x = v.X;
    if (v.Y !== undefined) o.y = v.Y;
    if (v.Z !== undefined) o.z = v.Z;
    if (v.E !== undefined) o.e = v.E;
  };
  switch (ev.code) {
    case 201:
      set(lim.maxAccel);
      break;
    case 203:
      set(lim.maxFeedrate);
      break;
    case 204:
      if (v.S !== undefined) {
        lim.printAccel = v.S;
        lim.travelAccel = v.S;
      }
      if (v.P !== undefined) lim.printAccel = v.P;
      if (v.T !== undefined) lim.travelAccel = v.T;
      if (v.R !== undefined) lim.retractAccel = v.R;
      break;
    case 205:
      set(lim.jerk);
      if (v.J !== undefined) lim.junctionDeviation = v.J;
      break;
  }
}

/** Plan every move in the file and return per-move times. */
export function planTimes(p: ParsedGcode, base: MachineLimits): PlanResult {
  const n = p.moveCount;
  const lim = cloneLimits(base);
  const pos = p.pos;
  const L = new Float64Array(n);
  const nominal = new Float64Array(n);
  const accel = new Float64Array(n);
  const maxEntry = new Float64Array(n);
  const endCap = new Float64Array(n); // exit cap when not joined to the next block
  const joined = new Uint8Array(n); // block i's entry is a junction with block i-1
  const times = new Float32Array(n);

  const dwellAt = new Map<number, number>();
  for (let k = 0; k < p.dwellIndex.length; k++) dwellAt.set(p.dwellIndex[k], p.dwellSeconds[k]);

  let naive = 0;
  let dwellTotal = 0;
  let evPtr = 0;
  const events = lim.useGcodeLimits ? p.limitEvents : [];

  // previous block's unit vector (4D) and xyz-normalised unit vector
  let pv = false;
  let pux = 0,
    puy = 0,
    puz = 0,
    pue = 0;
  let pxx = 0,
    pxy = 0,
    pxz = 0;
  let pNom = 0;
  let pXYZ = false;

  for (let i = 0; i < n; i++) {
    while (evPtr < events.length && events[evPtr].moveIndex <= i) applyEvent(lim, events[evPtr++]);
    const fl = p.flags[i];
    if (fl & (F_DWELL | F_HOME)) {
      if (fl & F_DWELL) {
        const d = dwellAt.get(i) ?? 0;
        times[i] = d;
        dwellTotal += d;
        naive += d;
      }
      pv = false;
      continue;
    }
    const dx = pos[3 * i + 3] - pos[3 * i];
    const dy = pos[3 * i + 4] - pos[3 * i + 1];
    const dz = pos[3 * i + 5] - pos[3 * i + 2];
    const de = p.e[i];
    const xyz = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const len = xyz > 1e-9 ? xyz : Math.abs(de);
    if (len <= 1e-9) {
      pv = false;
      continue;
    }
    L[i] = len;
    const inv = 1 / len;
    const ux = Math.abs(dx * inv),
      uy = Math.abs(dy * inv),
      uz = Math.abs(dz * inv),
      ue = Math.abs(de * inv);

    const F = Math.max(p.feed[i], 0.1);
    naive += len / F;

    let v = F;
    const mf = lim.maxFeedrate;
    if (ux > 0 && mf.x > 0) v = Math.min(v, mf.x / ux);
    if (uy > 0 && mf.y > 0) v = Math.min(v, mf.y / uy);
    if (uz > 0 && mf.z > 0) v = Math.min(v, mf.z / uz);
    if (ue > 0 && mf.e > 0) v = Math.min(v, mf.e / ue);
    nominal[i] = v;

    let a = xyz <= 1e-9 ? lim.retractAccel : fl & F_EXTRUDE ? lim.printAccel : lim.travelAccel;
    const ma = lim.maxAccel;
    if (ux > 0 && ma.x > 0) a = Math.min(a, ma.x / ux);
    if (uy > 0 && ma.y > 0) a = Math.min(a, ma.y / uy);
    if (uz > 0 && ma.z > 0) a = Math.min(a, ma.z / uz);
    if (ue > 0 && ma.e > 0) a = Math.min(a, ma.e / ue);
    accel[i] = a;

    // signed unit vectors
    const sx = dx * inv,
      sy = dy * inv,
      sz = dz * inv,
      se = de * inv;
    const isXYZ = xyz > 1e-9;
    const xinv = isXYZ ? 1 / xyz : 0;
    const nx = dx * xinv,
      ny = dy * xinv,
      nz = dz * xinv;

    // speed allowed when starting from / stopping to rest
    let safe: number;
    if (lim.junctionMode === 'jerk') {
      const j = lim.jerk;
      safe = v;
      if (ux > 0) safe = Math.min(safe, j.x / ux);
      if (uy > 0) safe = Math.min(safe, j.y / uy);
      if (uz > 0) safe = Math.min(safe, j.z / uz);
      if (ue > 0) safe = Math.min(safe, j.e / ue);
    } else safe = Math.min(v, lim.minPlannerSpeed);
    endCap[i] = safe;

    if (pv) {
      let vj: number;
      if (lim.junctionMode === 'jd') {
        if (isXYZ && pXYZ) {
          const cos = -(pxx * nx + pxy * ny + pxz * nz);
          if (cos > 0.999999) vj = lim.minPlannerSpeed;
          else if (cos < -0.999999) vj = Infinity;
          else {
            const sinHalf = Math.sqrt(0.5 * (1 - cos));
            const R = (lim.junctionDeviation * sinHalf) / (1 - sinHalf);
            vj = Math.sqrt(a * R);
          }
        } else vj = lim.minPlannerSpeed;
      } else {
        // classic jerk: per-axis velocity change across the junction <= jerk
        const j = lim.jerk;
        vj = Infinity;
        const cx = Math.abs(sx - pux),
          cy = Math.abs(sy - puy),
          cz = Math.abs(sz - puz),
          ce = Math.abs(se - pue);
        if (cx > 1e-9) vj = Math.min(vj, j.x / cx);
        if (cy > 1e-9) vj = Math.min(vj, j.y / cy);
        if (cz > 1e-9) vj = Math.min(vj, j.z / cz);
        if (ce > 1e-9) vj = Math.min(vj, j.e / ce);
        vj = Math.max(vj, Math.min(safe, endCap[i - 1] ?? safe));
      }
      maxEntry[i] = Math.min(vj, v, pNom);
      joined[i] = 1;
    } else {
      maxEntry[i] = safe;
      joined[i] = 0;
    }

    pv = true;
    pux = sx;
    puy = sy;
    puz = sz;
    pue = se;
    pxx = nx;
    pxy = ny;
    pxz = nz;
    pXYZ = isXYZ;
    pNom = v;
  }

  // the block before a non-joined block must stop to its own safe speed
  const entry = new Float64Array(n);
  // backward pass
  let nextEntry = 0;
  let nextJoined = false;
  for (let i = n - 1; i >= 0; i--) {
    if (L[i] === 0) {
      nextJoined = false;
      continue;
    }
    const exit = nextJoined ? nextEntry : endCap[i];
    entry[i] = Math.min(maxEntry[i], Math.sqrt(exit * exit + 2 * accel[i] * L[i]));
    nextEntry = entry[i];
    nextJoined = joined[i] === 1;
  }
  // forward pass
  for (let i = 1; i < n; i++) {
    if (L[i] === 0 || !joined[i]) continue;
    // find previous moving block (joined implies it's i-1)
    const k = i - 1;
    const reach = Math.sqrt(entry[k] * entry[k] + 2 * accel[k] * L[k]);
    if (entry[i] > reach) entry[i] = reach;
  }
  // block times
  let total = dwellTotal;
  for (let i = 0; i < n; i++) {
    if (L[i] === 0) continue;
    const nextIsJoined = i + 1 < n && joined[i + 1] === 1 && L[i + 1] > 0;
    let vf = nextIsJoined ? entry[i + 1] : Math.min(endCap[i], Math.sqrt(entry[i] * entry[i] + 2 * accel[i] * L[i]));
    const vi = entry[i];
    vf = Math.min(vf, nominal[i]);
    const t = trapezoidTime(L[i], Math.min(vi, nominal[i]), vf, nominal[i], accel[i]);
    times[i] = t;
    total += t;
  }

  return {
    times,
    nominal: Float32Array.from(nominal),
    totalSeconds: total,
    naiveSeconds: naive,
    dwellSeconds: dwellTotal,
  };
}
