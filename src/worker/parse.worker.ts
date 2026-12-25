// Runs the parser, planner, analysis and issue detection off the main thread.
// The parsed file is kept here so machine-limit changes only re-run the planner.

import { analyze } from '../core/analysis';
import { detectIssues } from '../core/issues';
import { GcodeParser } from '../core/parser';
import type { ParsedGcode } from '../core/types';
import type { AnalyzeConfig, FromWorker, ToWorker } from './protocol';

interface WorkerScope {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null;
}
const ctx = self as unknown as WorkerScope;
let parsed: ParsedGcode | null = null;

function post(msg: FromWorker, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

function runAnalysis(config: AnalyzeConfig, requestId: number) {
  if (!parsed) throw new Error('No file loaded');
  const t0 = performance.now();
  const { analysis, perMove } = analyze(parsed, { machine: config.machine, filamentDiameter: config.filamentDiameter });
  const issues = detectIssues(parsed, analysis, perMove, config.checks);
  const ms = performance.now() - t0;
  post({ type: 'analysis', analysis, perMove, issues, ms, requestId }, [
    perMove.time.buffer,
    perMove.nominal.buffer,
    perMove.avgSpeed.buffer,
    perMove.width.buffer,
    perMove.flow.buffer,
    perMove.layer.buffer,
  ]);
}

ctx.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'parse') {
      parsed = null;
      const parser = new GcodeParser();
      const total = msg.file.size;
      const reader = msg.file.stream().getReader();
      let loaded = 0;
      let lastPost = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(value);
        loaded += value.length;
        const now = performance.now();
        if (now - lastPost > 50) {
          lastPost = now;
          post({ type: 'progress', loaded, total, requestId: msg.requestId });
        }
      }
      post({ type: 'progress', loaded: total, total, requestId: msg.requestId });
      parsed = parser.finish();
      // structured clone (copy) so the worker keeps its own arrays for re-planning
      // (the main thread applies detected slicer settings, then requests analysis)
      post({ type: 'parsed', parsed, requestId: msg.requestId });
    } else if (msg.type === 'analyze') {
      runAnalysis(msg.config, msg.requestId);
    }
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err), requestId: msg.requestId });
  }
};
