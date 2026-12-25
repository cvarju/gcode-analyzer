// Shared data types for the parser, planner and analysis. No DOM access in src/core.

/** Bit flags stored per move in ParsedGcode.flags */
export const F_EXTRUDE = 1; // XYZ motion with positive E
export const F_TRAVEL = 2; // XYZ motion without positive E
export const F_RETRACT = 4; // negative E (with or without motion, incl. G10)
export const F_UNRETRACT = 8; // positive E without motion (incl. G11)
export const F_ARC = 16; // segment generated from G2/G3 interpolation
export const F_DWELL = 32; // G4 dwell (zero length)
export const F_HOME = 64; // G28 homing (not timed, not rendered)
export const F_FWRETRACT = 128; // firmware retraction G10/G11 (no E delta known)

/** Canonical feature categories (slicer-specific names are mapped onto these). */
export const FEATURE_UNKNOWN = 0;
export const FEATURE_OUTER_WALL = 1;
export const FEATURE_INNER_WALL = 2;
export const FEATURE_SPARSE_INFILL = 3;
export const FEATURE_SOLID_INFILL = 4;
export const FEATURE_BRIDGE = 5;
export const FEATURE_SUPPORT = 6;
export const FEATURE_SKIRT = 7;

export interface FeatureDef {
  id: number;
  name: string;
  color: string;
}

/**
 * Eight categories max so the categorical palette stays colour-blind safe.
 * Colours are the validated dark-surface categorical slots, in fixed order;
 * "Other" is neutral grey.
 */
export const FEATURES: FeatureDef[] = [
  { id: FEATURE_UNKNOWN, name: 'Other / unknown', color: '#8a8f98' },
  { id: FEATURE_OUTER_WALL, name: 'Outer wall', color: '#338ced' },
  { id: FEATURE_INNER_WALL, name: 'Inner wall', color: '#e76624' },
  { id: FEATURE_SPARSE_INFILL, name: 'Sparse infill', color: '#00a888' },
  { id: FEATURE_SOLID_INFILL, name: 'Solid / top / bottom', color: '#d28e05' },
  { id: FEATURE_BRIDGE, name: 'Bridge / overhang', color: '#e24d8b' },
  { id: FEATURE_SUPPORT, name: 'Support', color: '#0aac23' },
  { id: FEATURE_SKIRT, name: 'Skirt / brim', color: '#9887ef' },
];

export interface SlicerSettings {
  slicer?: string;
  flavor?: string;
  filamentDiameter?: number;
  nozzleDiameter?: number;
  layerHeight?: number;
  firstLayerHeight?: number;
  nozzleTemp?: number;
  bedTemp?: number;
  filamentDensity?: number;
  filamentCostPerKg?: number;
  filamentType?: string;
  printer?: string;
  /** Slicer's own time estimate, seconds, if found in comments */
  slicerTimeSeconds?: number;
  /** Slicer's own filament estimate, mm */
  slicerFilamentMm?: number;
}

/** A machine-limit change found in the file (M201/M203/M204/M205). */
export interface LimitEvent {
  /** applies to moves with index >= moveIndex */
  moveIndex: number;
  code: number; // 201, 203, 204, 205
  values: Partial<Record<'X' | 'Y' | 'Z' | 'E' | 'P' | 'R' | 'T' | 'S' | 'J', number>>;
}

export interface ParsedGcode {
  moveCount: number;
  /** 3*(moveCount+1) floats; move i goes from point i to point i+1 */
  pos: Float32Array;
  /** filament delta (mm) per move */
  e: Float32Array;
  /** commanded feedrate (mm/s) per move */
  feed: Float32Array;
  flags: Uint8Array;
  feature: Uint8Array;
  /** 1-based source line number */
  line: Uint32Array;
  /** byte offset of the source line start */
  byteOffset: Uint32Array;
  /** dwell durations: parallel arrays */
  dwellIndex: Uint32Array;
  dwellSeconds: Float32Array;
  /** layer i covers moves [layerStart[i], layerStart[i+1]) (last ends at moveCount) */
  layerStart: Uint32Array;
  layerZ: Float32Array;
  limitEvents: LimitEvent[];
  settings: SlicerSettings;
  meta: ParseMeta;
}

export interface ParseMeta {
  lineCount: number;
  byteLength: number;
  layerSource: 'comments' | 'z-height';
  retractions: number;
  unretractions: number;
  zHops: number;
  arcs: number;
  units: 'mm' | 'inch' | 'mixed';
  extrusionMode: 'absolute' | 'relative' | 'mixed';
  /** counts per command, e.g. { G1: 1200, M104: 2 } */
  commandCounts: Record<string, number>;
  featureLabelsSeen: string[];
  parseMs: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}
