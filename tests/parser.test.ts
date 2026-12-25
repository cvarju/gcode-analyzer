import { describe, expect, it } from 'vitest';
import { GcodeParser, parseDuration, parseGcode } from '../src/core/parser';
import { mapFeatureLabel } from '../src/core/features';
import {
  F_ARC,
  F_EXTRUDE,
  F_RETRACT,
  F_TRAVEL,
  F_UNRETRACT,
  FEATURE_BRIDGE,
  FEATURE_INNER_WALL,
  FEATURE_OUTER_WALL,
  FEATURE_SKIRT,
  FEATURE_SOLID_INFILL,
  FEATURE_SPARSE_INFILL,
  FEATURE_SUPPORT,
  ParsedGcode,
} from '../src/core/types';

const end = (p: ParsedGcode, i: number) => [p.pos[3 * i + 3], p.pos[3 * i + 4], p.pos[3 * i + 5]];
const totalE = (p: ParsedGcode) => p.e.reduce((s, v) => s + (v > 0 ? v : 0), 0);

describe('positioning modes', () => {
  it('handles absolute XYZ and absolute E (G90 / M82)', () => {
    const p = parseGcode('G90\nM82\nG1 X10 Y0 Z0.2 E1 F1200\nG1 X20 E3\n');
    expect(p.moveCount).toBe(2);
    expect(end(p, 1)).toEqual([20, 0, expect.closeTo(0.2, 5)]);
    expect(p.e[0]).toBeCloseTo(1);
    expect(p.e[1]).toBeCloseTo(2);
    expect(p.feed[1]).toBeCloseTo(20); // 1200 mm/min
  });

  it('handles relative E with absolute XYZ (G90 + M83)', () => {
    const p = parseGcode('G90\nM83\nG1 X10 E1\nG1 X20 E1\nG1 X30 E1\n');
    expect(Array.from(p.e)).toEqual([1, 1, 1]);
    expect(end(p, 2)[0]).toBe(30);
  });

  it('G91 makes all axes relative, including E (Marlin semantics)', () => {
    const p = parseGcode('M82\nG91\nG1 X10 E2\nG1 X10 E2\nG90\nG1 X5\n');
    expect(end(p, 0)[0]).toBe(10);
    expect(end(p, 1)[0]).toBe(20);
    expect(p.e[1]).toBeCloseTo(2);
    expect(end(p, 2)[0]).toBe(5);
  });

  it('G92 resets the extruder and offsets XYZ', () => {
    const p = parseGcode('M82\nG1 X10 E5\nG92 E0\nG1 X20 E1\nG92 X0\nG1 X5\n');
    expect(p.e[1]).toBeCloseTo(1); // not -4
    expect(end(p, 2)[0]).toBeCloseTo(25); // logical X5 = physical 25
  });

  it('G20 converts inches to mm', () => {
    const p = parseGcode('G20\nG1 X1 F60\n');
    expect(end(p, 0)[0]).toBeCloseTo(25.4);
    expect(p.meta.units).toBe('inch');
  });

  it('ignores comments, checksums, line numbers and lowercase', () => {
    const p = parseGcode('N10 G1 X5 Y5 *45 ; move\ng1 x6 y5 (inline) e0.1\n; G1 X999\n');
    expect(p.moveCount).toBe(2);
    expect(end(p, 1)[0]).toBe(6);
    expect(p.flags[1] & F_EXTRUDE).toBeTruthy();
  });

  it('G28 homes to the origin', () => {
    const p = parseGcode('G1 X50 Y50 Z5\nG28 X\nG28\n');
    expect(end(p, 1)).toEqual([0, 50, 5]);
    expect(end(p, 2)).toEqual([0, 0, 0]);
  });

  it('parses lines split across chunk boundaries', () => {
    const parser = new GcodeParser();
    parser.pushText('G1 X1');
    parser.pushText('0 Y2');
    parser.pushText('0\nG1 X0');
    const p = parser.finish();
    expect(p.moveCount).toBe(2);
    expect(end(p, 0)).toEqual([10, 20, 0]);
  });
});

describe('retractions', () => {
  it('classifies retract, travel, unretract and z-hop', () => {
    const g = [
      'M83',
      'G1 Z0.2 F600',
      'G1 X10 Y0 E0.5 F1200', // extrude
      'G1 E-0.8 F2400', // retract
      'G1 Z0.6', // hop up
      'G1 X50 Y50 F9000', // travel
      'G1 Z0.2', // hop down
      'G1 E0.8', // unretract
      'G1 X60 E0.3',
    ].join('\n');
    const p = parseGcode(g);
    expect(p.flags[2] & F_RETRACT).toBeTruthy();
    expect(p.flags[4] & F_TRAVEL).toBeTruthy();
    expect(p.flags[6] & F_UNRETRACT).toBeTruthy();
    expect(p.meta.retractions).toBe(1);
    expect(p.meta.unretractions).toBe(1);
    expect(p.meta.zHops).toBe(1);
    expect(totalE(p)).toBeCloseTo(0.5 + 0.8 + 0.3);
  });

  it('counts firmware retraction G10/G11 and a wipe-retract once', () => {
    const p = parseGcode('M83\nG1 X1 E1\nG10\nG1 X5\nG11\nG1 X6 E1\nG1 X7 E-0.4\nG1 X8 E-0.4\n');
    expect(p.meta.retractions).toBe(2);
    expect(p.meta.unretractions).toBe(1);
  });
});

describe('arcs', () => {
  it('interpolates a G2 clockwise semicircle with I/J', () => {
    // from (0,0) to (20,0) about centre (10,0), clockwise => passes through (10,10)
    const p = parseGcode('M83\nG1 X0 Y0\nG2 X20 Y0 I10 J0 E2\n');
    const arcMoves = Array.from(p.flags).filter((f) => f & F_ARC).length;
    expect(arcMoves).toBeGreaterThan(10);
    expect(p.meta.arcs).toBe(1);
    let maxY = -Infinity;
    for (let i = 0; i < p.moveCount; i++) maxY = Math.max(maxY, end(p, i)[1]);
    expect(maxY).toBeCloseTo(10, 1);
    expect(end(p, p.moveCount - 1)[0]).toBeCloseTo(20);
    // all points lie on the circle
    for (let i = 0; i < p.moveCount; i++) {
      const [x, y] = end(p, i);
      expect(Math.hypot(x - 10, y)).toBeCloseTo(10, 3);
    }
    expect(totalE(p)).toBeCloseTo(2);
  });

  it('G3 is counter-clockwise (passes below the chord)', () => {
    const p = parseGcode('G3 X20 Y0 I10 J0\n');
    let minY = Infinity;
    for (let i = 0; i < p.moveCount; i++) minY = Math.min(minY, end(p, i)[1]);
    expect(minY).toBeCloseTo(-10, 1);
  });

  it('full circle when start == end', () => {
    const p = parseGcode('G1 X10 Y0\nG2 X10 Y0 I-10 J0\n');
    let len = 0;
    for (let i = 1; i < p.moveCount; i++) {
      const a = [p.pos[3 * i], p.pos[3 * i + 1]];
      const b = end(p, i);
      len += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    expect(len).toBeCloseTo(2 * Math.PI * 10, 0);
  });

  it('supports the R form', () => {
    const p = parseGcode('G2 X20 Y0 R10\n');
    let maxY = -Infinity;
    for (let i = 0; i < p.moveCount; i++) maxY = Math.max(maxY, end(p, i)[1]);
    expect(maxY).toBeCloseTo(10, 1);
  });
});

describe('layer detection', () => {
  const layerGcode = (withComments: boolean) => {
    const lines = ['M83', 'G28'];
    for (let l = 0; l < 3; l++) {
      if (withComments) lines.push(';LAYER_CHANGE');
      const z = 0.2 + 0.2 * l;
      lines.push(`G1 Z${z.toFixed(2)}`);
      lines.push('G1 X0 Y0', 'G1 X10 Y0 E0.5', 'G1 X10 Y10 E0.5');
      lines.push('G1 E-0.5', `G1 Z${(z + 0.4).toFixed(2)}`, 'G1 X20 Y20', `G1 Z${z.toFixed(2)}`, 'G1 E0.5');
    }
    return lines.join('\n');
  };

  it('detects layers from Z increase while extruding', () => {
    const p = parseGcode(layerGcode(false));
    expect(p.meta.layerSource).toBe('z-height');
    expect(p.layerStart.length).toBe(3);
    expect(Array.from(p.layerZ).map((z) => +z.toFixed(2))).toEqual([0.2, 0.4, 0.6]);
    // z-hops inside a layer must not create layers
    expect(p.meta.zHops).toBe(3);
    // layer 1 starts right after the last extrusion of layer 0
    const firstMoveOfLayer1 = p.layerStart[1];
    expect(p.flags[firstMoveOfLayer1 - 1] & F_EXTRUDE).toBeTruthy();
  });

  it('prefers slicer layer comments when present', () => {
    const p = parseGcode(layerGcode(true));
    expect(p.meta.layerSource).toBe('comments');
    expect(p.layerStart.length).toBe(3);
    expect(Array.from(p.layerZ).map((z) => +z.toFixed(2))).toEqual([0.2, 0.4, 0.6]);
  });

  it('recognises Cura ;LAYER:n and Simplify3D markers', () => {
    const cura = parseGcode(';LAYER:0\nG1 Z0.2\nG1 X10 E1\n;LAYER:1\nG1 Z0.4\nG1 X0 E2\n;LAYER_COUNT:2\n');
    expect(cura.layerStart.length).toBe(2);
    const s3d = parseGcode('; layer 1, Z = 0.2\nG1 Z0.2\nG1 X10 E1\n; layer 2, Z = 0.4\nG1 Z0.4\nG1 X0 E2\n');
    expect(s3d.layerStart.length).toBe(2);
  });
});

describe('slicer metadata', () => {
  it('reads PrusaSlicer-style settings and feature types', () => {
    const g = [
      '; generated by PrusaSlicer 2.7.1+win64 on 2024-01-01 at 10:00:00 UTC',
      ';TYPE:External perimeter',
      'G1 X10 E1',
      ';TYPE:Internal infill',
      'G1 X20 E1',
      '; filament_diameter = 1.75',
      '; nozzle_diameter = 0.4',
      '; layer_height = 0.2',
      '; temperature = 215',
      '; estimated printing time (normal mode) = 1h 2m 3s',
    ].join('\n');
    const p = parseGcode(g);
    expect(p.settings.slicer).toBe('PrusaSlicer 2.7.1+win64');
    expect(p.settings.filamentDiameter).toBe(1.75);
    expect(p.settings.nozzleDiameter).toBe(0.4);
    expect(p.settings.layerHeight).toBe(0.2);
    expect(p.settings.nozzleTemp).toBe(215);
    expect(p.settings.slicerTimeSeconds).toBe(3723);
    expect(p.feature[0]).toBe(FEATURE_OUTER_WALL);
    expect(p.feature[1]).toBe(FEATURE_SPARSE_INFILL);
  });

  it('reads Cura header and temperatures from M-codes', () => {
    const p = parseGcode(';FLAVOR:Marlin\n;TIME:4567\n;Layer height: 0.12\nM104 S205\nM140 S60\n');
    expect(p.settings.flavor).toBe('Marlin');
    expect(p.settings.slicerTimeSeconds).toBe(4567);
    expect(p.settings.layerHeight).toBe(0.12);
    expect(p.settings.nozzleTemp).toBe(205);
    expect(p.settings.bedTemp).toBe(60);
  });

  it('records machine limit commands', () => {
    const p = parseGcode('M201 X1000 Y1000\nM204 P800 T1500\nG1 X10\n');
    expect(p.limitEvents.length).toBe(2);
    expect(p.limitEvents[1].values).toEqual({ P: 800, T: 1500 });
  });

  it('maps feature labels across slicers', () => {
    expect(mapFeatureLabel('WALL-OUTER')).toBe(FEATURE_OUTER_WALL);
    expect(mapFeatureLabel('WALL-INNER')).toBe(FEATURE_INNER_WALL);
    expect(mapFeatureLabel('Perimeter')).toBe(FEATURE_INNER_WALL);
    expect(mapFeatureLabel('Outer wall')).toBe(FEATURE_OUTER_WALL);
    expect(mapFeatureLabel('SKIN')).toBe(FEATURE_SOLID_INFILL);
    expect(mapFeatureLabel('Top solid infill')).toBe(FEATURE_SOLID_INFILL);
    expect(mapFeatureLabel('FILL')).toBe(FEATURE_SPARSE_INFILL);
    expect(mapFeatureLabel('Sparse infill')).toBe(FEATURE_SPARSE_INFILL);
    expect(mapFeatureLabel('Bridge infill')).toBe(FEATURE_BRIDGE);
    expect(mapFeatureLabel('Overhang perimeter')).toBe(FEATURE_BRIDGE);
    expect(mapFeatureLabel('SUPPORT-INTERFACE')).toBe(FEATURE_SUPPORT);
    expect(mapFeatureLabel('Skirt/Brim')).toBe(FEATURE_SKIRT);
    expect(mapFeatureLabel('outer perimeter')).toBe(FEATURE_OUTER_WALL);
  });

  it('parses durations', () => {
    expect(parseDuration('1d 2h 3m 4s')).toBe(93784);
    expect(parseDuration('45m 10s')).toBe(2710);
    expect(parseDuration('n/a')).toBeUndefined();
  });
});

describe('dwell', () => {
  it('records G4 P (ms) and S (s)', () => {
    const p = parseGcode('G4 P500\nG4 S2\n');
    expect(Array.from(p.dwellSeconds)).toEqual([0.5, 2]);
  });
});
