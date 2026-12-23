export type InteractionMode = 'SMART_PIANO' | 'FIXED_FINGER' | 'GUIDED_PIANO';

export const ALL_FINGER_KEYS = [
  'LEFT_THUMB',
  'LEFT_INDEX',
  'LEFT_MIDDLE',
  'LEFT_RING',
  'LEFT_PINKY',
  'RIGHT_THUMB',
  'RIGHT_INDEX',
  'RIGHT_MIDDLE',
  'RIGHT_RING',
  'RIGHT_PINKY'
] as const;

export type StableFingerKey = (typeof ALL_FINGER_KEYS)[number];

export const FINGER_SHORT_LABELS: Record<StableFingerKey, string> = {
  LEFT_THUMB: 'LT',
  LEFT_INDEX: 'LI',
  LEFT_MIDDLE: 'LM',
  LEFT_RING: 'LR',
  LEFT_PINKY: 'LP',
  RIGHT_THUMB: 'RT',
  RIGHT_INDEX: 'RI',
  RIGHT_MIDDLE: 'RM',
  RIGHT_RING: 'RR',
  RIGHT_PINKY: 'RP'
};

export const FINGER_DISPLAY_NAMES: Record<StableFingerKey, string> = {
  LEFT_THUMB: 'Left Thumb',
  LEFT_INDEX: 'Left Index',
  LEFT_MIDDLE: 'Left Middle',
  LEFT_RING: 'Left Ring',
  LEFT_PINKY: 'Left Pinky',
  RIGHT_THUMB: 'Right Thumb',
  RIGHT_INDEX: 'Right Index',
  RIGHT_MIDDLE: 'Right Middle',
  RIGHT_RING: 'Right Ring',
  RIGHT_PINKY: 'Right Pinky'
};

/**
 * Distinct high-contrast identity colors for each of the 10 logical fingers.
 */
export const FINGER_IDENTITY_COLORS: Record<StableFingerKey, string> = {
  LEFT_THUMB: '#38bdf8',
  LEFT_INDEX: '#0ea5e9',
  LEFT_MIDDLE: '#6366f1',
  LEFT_RING: '#a855f7',
  LEFT_PINKY: '#ec4899',
  RIGHT_THUMB: '#22c55e',
  RIGHT_INDEX: '#10b981',
  RIGHT_MIDDLE: '#eab308',
  RIGHT_RING: '#f97316',
  RIGHT_PINKY: '#ef4444'
};

/**
 * Default customizable Fixed Finger Mode note assignments.
 * Left Hand:  Thumb C4, Index D4, Middle E4, Ring F4, Pinky G4
 * Right Hand: Thumb C5, Index D5, Middle E5, Ring F5, Pinky G5
 */
export const DEFAULT_FIXED_FINGER_NOTES: Record<StableFingerKey, number> = {
  LEFT_THUMB: 60,
  LEFT_INDEX: 62,
  LEFT_MIDDLE: 64,
  LEFT_RING: 65,
  LEFT_PINKY: 67,
  RIGHT_THUMB: 72,
  RIGHT_INDEX: 74,
  RIGHT_MIDDLE: 76,
  RIGHT_RING: 77,
  RIGHT_PINKY: 79
};

export const INTERACTION_MODE_META: Record<
  InteractionMode,
  { shortLabel: string; label: string; description: string }
> = {
  SMART_PIANO: {
    shortLabel: 'Smart',
    label: 'Smart Piano',
    description: 'Any finger can play any key with sticky per-finger ownership & anti-jitter margins.'
  },
  FIXED_FINGER: {
    shortLabel: 'Fixed',
    label: 'Fixed Finger',
    description: 'Each finger always triggers its assigned note with zero neighboring-key interference.'
  },
  GUIDED_PIANO: {
    shortLabel: 'Guided',
    label: 'Guided Piano',
    description: 'Forgiving hit regions, color-coded fingers, target highlights & owner badges.'
  }
};

export function isStableFingerKey(key: string): key is StableFingerKey {
  return (ALL_FINGER_KEYS as readonly string[]).includes(key);
}

export function getFingerColor(key: string): string {
  return isStableFingerKey(key) ? FINGER_IDENTITY_COLORS[key] : '#94a3b8';
}

export function getFingerShortLabel(key: string): string {
  return isStableFingerKey(key) ? FINGER_SHORT_LABELS[key] : key.slice(0, 2).toUpperCase();
}
