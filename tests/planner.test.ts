import { describe, expect, it } from 'vitest';
import { parseGcode } from '../src/core/parser';
import { MachineLimits, planTimes, trapezoidTime } from '../src/core/planner';
import { analyze, materialUsage } from '../src/core/analysis';
import { DEFAULT_CHECKS, detectIssues } from '../src/core/issues';

/** Limits that never bind except acceleration, so results are hand-computable. */
const limits = (over: Partial<MachineLimits> = {}): MachineLimits => ({
  maxFeedrate: { x: 1000, y: 1000, z: 1000, e: 1000 },
  maxAccel: { x: 1e6, y: 1e6, z: 1e6, e: 1e6 },
  printAccel: 1000,
  travelAccel: 1000,
  retractAccel: 1000,
  junctionMode: 'jd',
  junctionDeviation: 0.013,
  jerk: { x: 10, y: 10, z: 0.4, e: 5 },
  minPlannerSpeed: 0,
  useGcodeLimits: false,
  ...over,
});

describe('trapezoid profile', () => {
  it('full trapezoid: 100 mm at 100 mm/s, a = 1000 mm/s^2, rest to rest', () => {
    // accel 0.1 s over 5 mm, cruise 90 mm in 0.9 s, decel 0.1 s => 1.1 s
    expect(trapezoidTime(100, 0, 0, 100, 1000)).toBeCloseTo(1.1, 9);
  });

  it('triangle: 10 mm cannot reach 200 mm/s', () => {
    // v_peak = sqrt(a L) = 100 mm/s, t = 2 * 100/1000 = 0.2 s
    expect(trapezoidTime(10, 0, 0, 200, 1000)).toBeCloseTo(0.2, 9);
  });

  it('non-zero entry and exit speeds', () => {
    // vi = 50, vf = 50, vmax = 100, a = 1000: ramps of 0.05 s and 3.75 mm each, cruise 92.5 mm
    expect(trapezoidTime(100, 50, 50, 100, 1000)).toBeCloseTo(0.05 + 0.05 + 92.5 / 100, 9);
  });
});

describe('planner', () => {
  it('single move matches the hand calculation (1.1 s) and the naive estimate (1.0 s)', () => {
    const p = parseGcode('G1 X100 F6000\n');
    const r = planTimes(p, limits());
    expect(r.totalSeconds).toBeCloseTo(1.1, 6);
    expect(r.naiveSeconds).toBeCloseTo(1.0, 6);
  });

  it('collinear moves join at full speed (no slowdown at the junction)', () => {
    const p = parseGcode('G1 X50 F6000\nG1 X100\n');
    const r = planTimes(p, limits());
    expect(r.totalSeconds).toBeCloseTo(1.1, 6);
  });

  it('a 180 degree reversal forces a stop', () => {
    const p = parseGcode('G1 X50 F6000\nG1 X0\n');
    const r = planTimes(p, limits());
    // each 50 mm leg: 0.1 + 0.1 + 40/100 = 0.6 s
    expect(r.totalSeconds).toBeCloseTo(1.2, 6);
  });

  it('a 90 degree corner uses the junction-deviation speed', () => {
    const p = parseGcode('G1 X50 F6000\nG1 Y50\n');
    const jd = 0.013;
    const r = planTimes(p, limits({ junctionDeviation: jd }));
    // cos(theta) = 0 -> sin(theta/2) = sqrt(0.5); R = jd*s/(1-s); v = sqrt(a R)
    const s = Math.sqrt(0.5);
    const vj = Math.sqrt(1000 * ((jd * s) / (1 - s)));
    const expected = trapezoidTime(50, 0, vj, 100, 1000) + trapezoidTime(50, vj, 0, 100, 1000);
    expect(r.totalSeconds).toBeCloseTo(expected, 6);
    expect(r.totalSeconds).toBeGreaterThan(1.1);
    expect(r.totalSeconds).toBeLessThan(1.2);
  });

  it('clamps feedrate to the per-axis maximum', () => {
    const p = parseGcode('G1 X100 F60000\n'); // 1000 mm/s requested
    const r = planTimes(p, limits({ maxFeedrate: { x: 100, y: 100, z: 10, e: 50 } }));
    expect(r.nominal[0]).toBeCloseTo(100);
    expect(r.totalSeconds).toBeCloseTo(1.1, 6);
  });

  it('diagonal moves are limited by the most constraining axis', () => {
    // 45 deg XZ move: |u_z| = 0.7071; z max 10 mm/s -> v <= 14.14 mm/s
    const p = parseGcode('G1 X10 Z10 F6000\n');
    const r = planTimes(p, limits({ maxFeedrate: { x: 1000, y: 1000, z: 10, e: 1000 } }));
    expect(r.nominal[0]).toBeCloseTo(10 / Math.SQRT1_2, 3);
  });

  it('applies M204 acceleration from the file when enabled', () => {
    const p = parseGcode('M204 T4000 P4000\nG1 X100 F6000\n');
    const on = planTimes(p, limits({ useGcodeLimits: true }));
    const off = planTimes(p, limits({ useGcodeLimits: false }));
    // with a = 4000: ramps 0.025 s, 1.25 mm each; cruise 97.5 mm
    expect(on.totalSeconds).toBeCloseTo(0.05 + 0.975, 6);
    expect(off.totalSeconds).toBeCloseTo(1.1, 6);
  });

  it('adds dwell time', () => {
    const p = parseGcode('G1 X100 F6000\nG4 P500\n');
    expect(planTimes(p, limits()).totalSeconds).toBeCloseTo(1.6, 6);
  });

  it('classic jerk mode allows non-zero start speed', () => {
    const p = parseGcode('G1 X100 F6000\n');
    const r = planTimes(p, limits({ junctionMode: 'jerk' }));
    // start/stop at jerk = 10 mm/s: ramps (100-10)/1000 = 0.09 s over 4.95 mm each
    const expected = 0.09 * 2 + (100 - 2 * 4.95) / 100;
    expect(r.totalSeconds).toBeCloseTo(expected, 6);
  });

  it('retraction (E-only) moves are timed using retract acceleration and E limits', () => {
    const p = parseGcode('M83\nG1 E-1 F2400\n'); // 40 mm/s requested, E max 25
    const r = planTimes(p, limits({ maxFeedrate: { x: 500, y: 500, z: 5, e: 25 } }));
    expect(r.nominal[0]).toBeCloseTo(25);
    expect(r.totalSeconds).toBeCloseTo(trapezoidTime(1, 0, 0, 25, 1000), 6);
  });
});

describe('analysis', () => {
  const g = [';LAYER_CHANGE', 'M83', 'G1 Z0.2 F600', 'G1 X10 Y0 E0.3384 F1200', 'G1 X10 Y10 E0.3384', ';LAYER_CHANGE', 'G1 Z0.4', 'G1 X0 Y10 E0.3384'].join('\n');

  it('computes filament, distances and estimated extrusion width', () => {
    const p = parseGcode(g);
    const { analysis, perMove } = analyze(p, { machine: limits(), filamentDiameter: 1.75 });
    expect(analysis.filamentMm).toBeCloseTo(3 * 0.3384, 4);
    expect(analysis.extrudeMm).toBeCloseTo(30, 4);
    // 0.03384 mm filament / mm at 0.2 mm layer height => ~0.45 mm bead width
    expect(perMove.width[1]).toBeCloseTo(0.45, 2);
    expect(analysis.printBounds!.max[0]).toBeCloseTo(10);
  });

  it('material mass and cost', () => {
    // 1 m of 1.75 mm PLA = 2405 mm^3 -> 2.98 g
    const m = materialUsage(1000, 1.75, 1.24, 25);
    expect(m.volumeCm3).toBeCloseTo(2.405, 3);
    expect(m.grams).toBeCloseTo(2.982, 2);
    expect(m.cost).toBeCloseTo(0.0746, 3);
  });

  it('flags moves outside the build volume and short layers', () => {
    const p = parseGcode('M83\nG1 Z0.2\nG1 X300 Y10 E5 F6000\n');
    const { analysis, perMove } = analyze(p, { machine: limits(), filamentDiameter: 1.75 });
    const issues = detectIssues(p, analysis, perMove, DEFAULT_CHECKS);
    expect(issues.some((i) => i.category === 'Build volume' && i.severity === 'critical')).toBe(true);
    expect(issues.some((i) => i.category === 'Cooling')).toBe(true);
  });

  it('flags an unsupported overhang', () => {
    const lines = ['M83', 'G1 Z0.2 F1200'];
    // layer 0: 10 mm line at y = 0; layer 1: same line plus a 10 mm extension over air
    lines.push('G1 X0 Y0', 'G1 X10 Y0 E0.4');
    lines.push(';LAYER_CHANGE', 'G1 Z0.4', 'G1 X0 Y0', 'G1 X10 Y0 E0.4', 'G1 X10 Y10 E0.4');
    const p = parseGcode(';LAYER_CHANGE\n' + lines.join('\n'));
    const { analysis, perMove } = analyze(p, { machine: limits(), filamentDiameter: 1.75 });
    const issues = detectIssues(p, analysis, perMove, DEFAULT_CHECKS);
    const oh = issues.find((i) => i.category === 'Overhang');
    expect(oh).toBeDefined();
    expect(oh!.layer).toBe(1);
  });
});
