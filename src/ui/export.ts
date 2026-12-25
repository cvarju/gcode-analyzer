import { Analysis, materialUsage } from '../core/analysis';
import type { Issue } from '../core/issues';
import type { ParsedGcode } from '../core/types';
import type { AppSettings } from './settings';

const r = (v: number, d = 3) => (Number.isFinite(v) ? +v.toFixed(d) : null);

export function buildSummary(fileName: string, p: ParsedGcode, a: Analysis, issues: Issue[], s: AppSettings) {
  const m = materialUsage(a.filamentMm, s.material.diameter, s.material.density, s.material.costPerKg);
  const b = a.printBounds;
  return {
    tool: 'G-code Analyzer & Visualizer',
    generatedAt: new Date().toISOString(),
    file: {
      name: fileName,
      bytes: p.meta.byteLength,
      lines: p.meta.lineCount,
      slicer: p.settings.slicer ?? null,
      layerSource: p.meta.layerSource,
      extrusionMode: p.meta.extrusionMode,
      units: p.meta.units,
    },
    detectedSlicerSettings: p.settings,
    machine: { preset: s.presetKey, ...s.machine },
    material: s.material,
    time: {
      plannedSeconds: r(a.plannedSeconds, 1),
      naiveSeconds: r(a.naiveSeconds, 1),
      slicerSeconds: a.slicerSeconds ?? null,
      dwellSeconds: r(a.dwellSeconds, 1),
      nonExtrudeSeconds: r(a.nonExtrudeSeconds, 1),
    },
    filament: {
      lengthMm: r(a.filamentMm, 1),
      volumeCm3: r(m.volumeCm3, 2),
      massG: r(m.grams, 2),
      cost: r(m.cost, 2),
    },
    geometry: {
      layerCount: a.layerCount,
      firstLayerHeight: r(a.layerHeight.first),
      medianLayerHeight: r(a.layerHeight.median),
      printBounds: b ? { min: b.min.map((v) => r(v)), max: b.max.map((v) => r(v)) } : null,
      size: b ? { x: r(b.max[0] - b.min[0], 2), y: r(b.max[1] - b.min[1], 2), z: r(b.max[2] - b.min[2], 2) } : null,
    },
    motion: {
      moves: a.moveCount,
      extrudeMoves: a.extrudeMoves,
      travelMoves: a.travelMoves,
      extrudeMm: r(a.extrudeMm, 1),
      travelMm: r(a.travelMm, 1),
      retractions: a.retractions,
      zHops: a.zHops,
      arcs: a.arcs,
      maxFlowMm3s: r(a.flow.max, 2),
      avgFlowMm3s: r(a.flow.avg, 2),
      medianWidthMm: r(a.width.median),
    },
    features: a.features.map((f) => ({ name: f.name, seconds: r(f.time, 1), extrudeMm: r(f.extrudeMm, 1), filamentMm: r(f.filamentMm, 1) })),
    layers: a.layers.map((L) => ({
      layer: L.index + 1,
      z: r(L.z),
      height: r(L.height),
      seconds: r(L.time, 2),
      extrudeMm: r(L.extrudeMm, 1),
      travelMm: r(L.travelMm, 1),
      filamentMm: r(L.filamentMm, 2),
      retractions: L.retractions,
    })),
    issues: issues.map((i) => ({ severity: i.severity, category: i.category, title: i.title, detail: i.detail, layer: i.layer >= 0 ? i.layer + 1 : null })),
  };
}

export function layersCsv(a: Analysis): string {
  const rows = [['layer', 'z_mm', 'height_mm', 'time_s', 'extrude_mm', 'travel_mm', 'filament_mm', 'retractions'].join(',')];
  for (const L of a.layers) {
    rows.push(
      [L.index + 1, L.z.toFixed(3), L.height.toFixed(3), L.time.toFixed(2), L.extrudeMm.toFixed(1), L.travelMm.toFixed(1), L.filamentMm.toFixed(2), L.retractions].join(','),
    );
  }
  return rows.join('\n') + '\n';
}

export function download(name: string, content: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
