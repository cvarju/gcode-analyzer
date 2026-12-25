import type { Analysis, PerMoveData } from '../core/analysis';
import type { CheckConfig, Issue } from '../core/issues';
import type { MachineLimits } from '../core/planner';
import type { ParsedGcode } from '../core/types';

export interface AnalyzeConfig {
  machine: MachineLimits;
  filamentDiameter: number;
  checks: CheckConfig;
}

export type ToWorker =
  | { type: 'parse'; file: Blob; requestId: number }
  | { type: 'analyze'; config: AnalyzeConfig; requestId: number };

export type FromWorker =
  | { type: 'progress'; loaded: number; total: number; requestId: number }
  | { type: 'parsed'; parsed: ParsedGcode; requestId: number }
  | { type: 'analysis'; analysis: Analysis; perMove: PerMoveData; issues: Issue[]; ms: number; requestId: number }
  | { type: 'error'; message: string; requestId: number };
