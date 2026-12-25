import {
  FEATURE_BRIDGE,
  FEATURE_INNER_WALL,
  FEATURE_OUTER_WALL,
  FEATURE_SKIRT,
  FEATURE_SOLID_INFILL,
  FEATURE_SPARSE_INFILL,
  FEATURE_SUPPORT,
  FEATURE_UNKNOWN,
} from './types';

/**
 * Map a slicer feature label onto a canonical category.
 * Handles Cura (;TYPE:WALL-OUTER), PrusaSlicer/SuperSlicer (;TYPE:External perimeter),
 * OrcaSlicer/Bambu Studio (;FEATURE: Outer wall) and Simplify3D (; feature outer perimeter).
 */
export function mapFeatureLabel(label: string): number {
  const s = label.trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!s) return FEATURE_UNKNOWN;
  if (s.includes('support')) return FEATURE_SUPPORT; // support, support interface, support material
  if (s.includes('skirt') || s.includes('brim')) return FEATURE_SKIRT;
  if (s.includes('bridge') || s.includes('overhang')) return FEATURE_BRIDGE;
  if (
    s.includes('outer') ||
    s.includes('external') ||
    s === 'wall outer' ||
    s === 'perimeter outer'
  )
    return FEATURE_OUTER_WALL;
  if (s.includes('inner') || s.includes('perimeter') || s.includes('wall')) return FEATURE_INNER_WALL;
  if (
    s.includes('solid') ||
    s.includes('skin') ||
    s.includes('top') ||
    s.includes('bottom') ||
    s.includes('ironing')
  )
    return FEATURE_SOLID_INFILL;
  if (s.includes('infill') || s === 'fill' || s.includes('sparse')) return FEATURE_SPARSE_INFILL;
  return FEATURE_UNKNOWN; // gap fill, custom, wipe tower, prime tower, ...
}
