import { MATERIALS } from '../core/analysis';
import { CheckConfig, DEFAULT_CHECKS } from '../core/issues';
import { cloneLimits, MACHINE_PRESETS, MachineLimits } from '../core/planner';

export interface MaterialSettings {
  name: string;
  diameter: number;
  density: number;
  costPerKg: number;
  currency: string;
}

export interface AppSettings {
  presetKey: string;
  machine: MachineLimits;
  material: MaterialSettings;
  checks: CheckConfig;
}

const KEY = 'gcode-analyzer:settings:v1';

export function defaultSettings(): AppSettings {
  return {
    presetKey: 'marlin',
    machine: cloneLimits(MACHINE_PRESETS.marlin.limits),
    material: { name: 'PLA', diameter: 1.75, density: MATERIALS[0].density, costPerKg: MATERIALS[0].costPerKg, currency: '$' },
    checks: structuredClone(DEFAULT_CHECKS),
  };
}

export function loadSettings(): AppSettings {
  const d = defaultSettings();
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return d;
    const s = JSON.parse(raw) as Partial<AppSettings>;
    return {
      presetKey: s.presetKey ?? d.presetKey,
      machine: { ...d.machine, ...s.machine, maxFeedrate: { ...d.machine.maxFeedrate, ...s.machine?.maxFeedrate }, maxAccel: { ...d.machine.maxAccel, ...s.machine?.maxAccel }, jerk: { ...d.machine.jerk, ...s.machine?.jerk } },
      material: { ...d.material, ...s.material },
      checks: { ...d.checks, ...s.checks, buildVolume: { ...d.checks.buildVolume, ...s.checks?.buildVolume } },
    };
  } catch {
    return d;
  }
}

export function saveSettings(s: AppSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage may be unavailable (private mode) */
  }
}
