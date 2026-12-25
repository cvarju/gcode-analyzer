// Generates public/samples/calibration-block.gcode: a synthetic but realistic
// PrusaSlicer-style print used by the "Load sample" button.
//
// Part: 20 x 20 x 16 mm block with a 8 mm through-hole (printed with G2 arcs),
// a cantilevered ledge from Z 10-12 mm (deliberate unsupported overhang),
// and a thin 5 x 5 mm spire on top (deliberately short layer times).
//
// Run: node scripts/generate-sample.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(here, '../public/samples/calibration-block.gcode');

const FIL_D = 1.75;
const FIL_A = Math.PI * (FIL_D / 2) ** 2;
const LAYER_H = 0.2;
const W = 0.45;
const W_FIRST = 0.5;
const RETRACT = 0.8;
const HOP = 0.2;
const C = { x: 110, y: 110 };
const HOLE_R = 4;

const out = [];
const emit = (s) => out.push(s);
const f3 = (v) => (Math.abs(v) < 5e-4 ? '0' : v.toFixed(3).replace(/\.?0+$/, ''));
const f5 = (v) => v.toFixed(5);

let cur = { x: 0, y: 0, z: 0 };
let curF = 0;
let retracted = false;

const eFor = (len, w, h) => (len * ((w - h) * h + (Math.PI * h * h) / 4)) / FIL_A;
const fword = (F) => {
  if (F === curF) return '';
  curF = F;
  return ` F${F}`;
};

function retract() {
  if (retracted) return;
  emit(`G1 E-${RETRACT.toFixed(2)}${fword(2100)}`);
  retracted = true;
}
function unretract() {
  if (!retracted) return;
  emit(`G1 E${RETRACT.toFixed(2)}${fword(2100)}`);
  retracted = false;
}
function travelTo(x, y) {
  const d = Math.hypot(x - cur.x, y - cur.y);
  if (d < 1e-3) return;
  if (d > 2) {
    retract();
    emit(`G1 Z${f3(cur.z + HOP)}${fword(720)}`);
    emit(`G1 X${f3(x)} Y${f3(y)}${fword(9000)}`);
    emit(`G1 Z${f3(cur.z)}${fword(720)}`);
  } else {
    emit(`G1 X${f3(x)} Y${f3(y)}${fword(9000)}`);
  }
  cur = { ...cur, x, y };
}
function extrudeTo(x, y, w, h, F) {
  unretract();
  const len = Math.hypot(x - cur.x, y - cur.y);
  if (len < 1e-4) return;
  emit(`G1 X${f3(x)} Y${f3(y)} E${f5(eFor(len, w, h))}${fword(F)}`);
  cur = { ...cur, x, y };
}
/** clockwise full circle as two G2 semicircles, starting at angle 0 */
function circleCW(cx, cy, r, w, h, F) {
  travelTo(cx + r, cy);
  unretract();
  const halfLen = Math.PI * r;
  emit(`G2 X${f3(cx - r)} Y${f3(cy)} I${f3(-r)} J0 E${f5(eFor(halfLen, w, h))}${fword(F)}`);
  emit(`G2 X${f3(cx + r)} Y${f3(cy)} I${f3(r)} J0 E${f5(eFor(halfLen, w, h))}`);
  cur = { ...cur, x: cx + r, y: cy };
}
function loop(poly, w, h, F) {
  travelTo(poly[0][0], poly[0][1]);
  for (let i = 1; i <= poly.length; i++) {
    const p = poly[i % poly.length];
    extrudeTo(p[0], p[1], w, h, F);
  }
}

/** inward offset of a CCW polygon by d (negative d = outward) */
function offset(poly, d) {
  const n = poly.length;
  const lines = [];
  for (let i = 0; i < n; i++) {
    const a = poly[i],
      b = poly[(i + 1) % n];
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const nx = -dy / len,
      ny = dx / len; // left normal = inward for CCW
    lines.push({ p: [a[0] + nx * d, a[1] + ny * d], d: [dx, dy] });
  }
  const res = [];
  for (let i = 0; i < n; i++) {
    const l1 = lines[(i - 1 + n) % n],
      l2 = lines[i];
    const den = l1.d[0] * l2.d[1] - l1.d[1] * l2.d[0];
    if (Math.abs(den) < 1e-12) {
      res.push(l2.p);
      continue;
    }
    const t = ((l2.p[0] - l1.p[0]) * l2.d[1] - (l2.p[1] - l1.p[1]) * l2.d[0]) / den;
    res.push([l1.p[0] + l1.d[0] * t, l1.p[1] + l1.d[1] * t]);
  }
  return res;
}
const rect = (x0, y0, x1, y1) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const circlePoly = (cx, cy, r, k = 72) => Array.from({ length: k }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / k), cy + r * Math.sin((2 * Math.PI * i) / k)]);

/** rectilinear fill of rings (even-odd) at angle deg with line spacing */
function fill(rings, angleDeg, spacing) {
  const th = (angleDeg * Math.PI) / 180;
  const dir = [Math.cos(th), Math.sin(th)];
  const nrm = [-Math.sin(th), Math.cos(th)];
  let smin = Infinity,
    smax = -Infinity;
  for (const r of rings)
    for (const p of r) {
      const s = p[0] * nrm[0] + p[1] * nrm[1];
      smin = Math.min(smin, s);
      smax = Math.max(smax, s);
    }
  const segs = [];
  let flip = false;
  for (let s = smin + spacing / 2; s < smax; s += spacing) {
    const ts = [];
    for (const r of rings) {
      for (let i = 0; i < r.length; i++) {
        const a = r[i],
          b = r[(i + 1) % r.length];
        const sa = a[0] * nrm[0] + a[1] * nrm[1] - s;
        const sb = b[0] * nrm[0] + b[1] * nrm[1] - s;
        if ((sa < 0) === (sb < 0)) continue;
        const u = sa / (sa - sb);
        const x = a[0] + (b[0] - a[0]) * u,
          y = a[1] + (b[1] - a[1]) * u;
        ts.push(x * dir[0] + y * dir[1]);
      }
    }
    ts.sort((a, b) => a - b);
    const line = [];
    for (let k = 0; k + 1 < ts.length; k += 2) {
      if (ts[k + 1] - ts[k] < 0.3) continue;
      const p0 = [nrm[0] * s + dir[0] * ts[k], nrm[1] * s + dir[1] * ts[k]];
      const p1 = [nrm[0] * s + dir[0] * ts[k + 1], nrm[1] * s + dir[1] * ts[k + 1]];
      line.push([p0, p1]);
    }
    if (flip) line.reverse().forEach((sg) => sg.reverse());
    flip = !flip;
    segs.push(...line);
  }
  return segs;
}
function emitFill(segs, w, h, F) {
  for (const [a, b] of segs) {
    travelTo(a[0], a[1]);
    extrudeTo(b[0], b[1], w, h, F);
  }
}

// ---------------------------------------------------------------- header
emit('; generated by gcode-analyzer sample generator (PrusaSlicer-style output)');
emit('; part: 20x20x16 mm block, 8 mm arc-printed hole, cantilever ledge, 5x5 mm spire');
emit('');
emit('M73 P0 R0');
emit('M201 X1000 Y1000 Z200 E5000 ; sets maximum accelerations, mm/sec^2');
emit('M203 X200 Y200 Z12 E120 ; sets maximum feedrates, mm/sec');
emit('M204 P1000 R1000 T1250 ; sets acceleration (P, T) and retract acceleration (R), mm/sec^2');
emit('M205 X8.00 Y8.00 Z0.40 E4.50 ; sets the jerk limits, mm/sec');
emit('M107');
emit(';TYPE:Custom');
emit('M140 S60 ; set bed temp');
emit('M104 S210 ; set extruder temp');
emit('G28 ; home all axes');
emit('M190 S60 ; wait for bed temp');
emit('M109 S210 ; wait for extruder temp');
emit('G21 ; set units to millimeters');
emit('G90 ; use absolute coordinates');
emit('M83 ; extruder relative mode');
emit('G1 Z2 F720');
emit('G1 X10 Y5 F9000');
emit('G1 Z0.3 F720');
emit('G1 X80 Y5 E10.5 F1000 ; purge line');
emit('G1 X100 Y5 E3 F1000');
emit('G92 E0');
cur = { x: 100, y: 5, z: 0.3 };
curF = 1000;

// ---------------------------------------------------------------- layers
const BODY_TOP = 16.0;
const SPIRE_TOP = 20.0;
const LEDGE = { z0: 10.0, z1: 12.0 };
const body = rect(100, 100, 120, 120);
const union = [
  [100, 100],
  [120, 100],
  [120, 104],
  [128, 104],
  [128, 116],
  [120, 116],
  [120, 120],
  [100, 120],
];
const spire = rect(101.5, 101.5, 106.5, 106.5);
const peri2 = W / 2 + W * 0.9; // centre line of 2nd perimeter
const infillInset = peri2 + W * 0.85;

const nLayers = Math.round(SPIRE_TOP / LAYER_H);
let elapsed = 0;
for (let li = 0; li < nLayers; li++) {
  const z = +(LAYER_H * (li + 1)).toFixed(3);
  const first = li === 0;
  const w = first ? W_FIRST : W;
  const h = LAYER_H;
  emit(';LAYER_CHANGE');
  emit(`;Z:${f3(z)}`);
  emit(`;HEIGHT:${f3(h)}`);
  retract();
  emit(`G1 Z${f3(z)}${fword(720)}`);
  cur.z = z;
  if (li === 1) emit('M106 S255 ; part cooling fan on');
  emit(`M73 P${Math.round((li / nLayers) * 100)}`);

  const sp = (F) => (first ? Math.min(F, 1200) : F);

  if (first) {
    emit(';TYPE:Skirt/Brim');
    emit(`;WIDTH:${W_FIRST}`);
    for (const d of [-4, -4.5]) loop(offset(body, d), w, h, 1200);
  }

  if (z <= BODY_TOP + 1e-6) {
    const inLedge = z > LEDGE.z0 + 1e-6 && z <= LEDGE.z1 + 1e-6;
    const outline = inLedge ? union : body;
    // hole perimeters (arcs)
    emit(';TYPE:Perimeter');
    emit(`;WIDTH:${w}`);
    circleCW(C.x, C.y, HOLE_R + peri2, w, h, sp(2700));
    emit(';TYPE:External perimeter');
    circleCW(C.x, C.y, HOLE_R + w / 2, w, h, sp(1500));
    // outer perimeters
    const ledgeFirst = inLedge && z <= LEDGE.z0 + LAYER_H + 1e-6;
    emit(ledgeFirst ? ';TYPE:Overhang perimeter' : ';TYPE:Perimeter');
    loop(offset(outline, peri2), w, h, sp(ledgeFirst ? 900 : 2700));
    emit(ledgeFirst ? ';TYPE:Overhang perimeter' : ';TYPE:External perimeter');
    loop(offset(outline, w / 2), w, h, sp(ledgeFirst ? 900 : 1500));

    // body infill
    const bottom = z <= 0.8 + 1e-6;
    const top = z > BODY_TOP - 0.8 + 1e-6;
    const angle = li % 2 === 0 ? 45 : 135;
    const bodyRings = [offset(body, infillInset), circlePoly(C.x, C.y, HOLE_R + infillInset)];
    if (bottom || top) {
      emit(top && z > BODY_TOP - 0.2 - 1e-6 ? ';TYPE:Top solid infill' : ';TYPE:Solid infill');
      emitFill(fill(bodyRings, angle, W * 0.9), w, h, sp(top ? 2400 : 3600));
    } else {
      emit(';TYPE:Internal infill');
      emitFill(fill(bodyRings, angle, 2.2), w, h, sp(4800));
    }
    if (inLedge) {
      const ledgeRing = [rect(120 - infillInset, 104 + infillInset, 128 - infillInset, 116 - infillInset)];
      const ledgeLayer = Math.round((z - LEDGE.z0) / LAYER_H); // 1..10
      if (ledgeLayer === 1) {
        emit(';TYPE:Bridge infill');
        emitFill(fill(ledgeRing, 0, W * 0.9), W, h, 1500);
      } else if (ledgeLayer >= 9) {
        emit(';TYPE:Top solid infill');
        emitFill(fill(ledgeRing, angle, W * 0.9), w, h, 2400);
      } else if (ledgeLayer <= 3) {
        emit(';TYPE:Solid infill');
        emitFill(fill(ledgeRing, angle, W * 0.9), w, h, 3600);
      } else {
        emit(';TYPE:Internal infill');
        emitFill(fill(ledgeRing, angle, 2.2), w, h, 4800);
      }
    }
  } else {
    // spire
    emit(';TYPE:Perimeter');
    loop(offset(spire, peri2), w, h, 2700);
    emit(';TYPE:External perimeter');
    loop(offset(spire, w / 2), w, h, 1500);
    const topLayer = z > SPIRE_TOP - 0.2 - 1e-6;
    emit(topLayer ? ';TYPE:Top solid infill' : ';TYPE:Solid infill');
    emitFill(fill([offset(spire, infillInset)], li % 2 === 0 ? 45 : 135, W * 0.9), w, h, 2400);
  }
  elapsed++;
}

// ---------------------------------------------------------------- end
emit(';TYPE:Custom');
retract();
emit(`G1 Z${f3(cur.z + 10)} F720 ; lift`);
emit('G1 X0 Y200 F9000 ; present print');
emit('M107');
emit('M104 S0');
emit('M140 S0');
emit('M84');
emit('M73 P100 R0');
emit('');
emit('; filament_diameter = 1.75');
emit('; filament_density = 1.24');
emit('; filament_cost = 25');
emit('; filament_type = PLA');
emit('; nozzle_diameter = 0.4');
emit('; layer_height = 0.2');
emit('; first_layer_height = 0.2');
emit('; temperature = 210');
emit('; bed_temperature = 60');
emit('; printer_model = Generic 220 mm Marlin i3');
emit('; retract_length = 0.8');
emit('; retract_lift = 0.2');
emit('; perimeters = 2');
emit('; fill_density = 20%');

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, out.join('\n') + '\n');
console.log(`wrote ${outFile}: ${out.length} lines, ${elapsed} layers`);
