import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/core/analysis';
import { DEFAULT_CHECKS, detectIssues } from '../src/core/issues';
import { GcodeParser } from '../src/core/parser';
import { MACHINE_PRESETS } from '../src/core/planner';

describe('bundled sample file (integration)', () => {
  const bytes = readFileSync(resolve(__dirname, '../public/samples/calibration-block.gcode'));
  const parser = new GcodeParser();
  // feed in odd-sized chunks to exercise chunk-boundary handling
  for (let i = 0; i < bytes.length; i += 7919) parser.push(new Uint8Array(bytes.subarray(i, i + 7919)));
  const p = parser.finish();
  const { analysis, perMove } = analyze(p, { machine: MACHINE_PRESETS.marlin.limits, filamentDiameter: 1.75 });
  const issues = detectIssues(p, analysis, perMove, DEFAULT_CHECKS);

  it('parses 100 layers from slicer comments', () => {
    expect(p.meta.layerSource).toBe('comments');
    expect(analysis.layerCount).toBe(100);
    expect(analysis.layerHeight.median).toBeCloseTo(0.2, 3);
    expect(p.settings.filamentDiameter).toBe(1.75);
  });

  it('planner estimate is longer than the naive estimate', () => {
    expect(analysis.plannedSeconds).toBeGreaterThan(analysis.naiveSeconds);
    expect(analysis.printBounds!.max[2]).toBeCloseTo(20, 3);
  });

  it('flags the ledge overhang and the spire cooling problem', () => {
    const overhang = issues.filter((i) => i.category === 'Overhang');
    expect(overhang.some((i) => i.layer === 50)).toBe(true); // first ledge layer, Z = 10.2
    expect(issues.some((i) => i.category === 'Cooling' && i.layer >= 80)).toBe(true);
    expect(issues.some((i) => i.category === 'Build volume')).toBe(false);
  });
});
