export interface Point2D {
  x: number;
  y: number;
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export function distance2D(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

export function isInsideUnitSquare(p: Point2D): boolean {
  return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
}

export function magnitude3D(v: Point3D): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

export function sub3D(a: Point3D, b: Point3D): Point3D {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export type HandSide = 'LEFT' | 'RIGHT';

export type FingerType = 'THUMB' | 'INDEX' | 'MIDDLE' | 'RING' | 'PINKY';

export interface FingerSpec {
  type: FingerType;
  displayName: string;
  tipLandmarkIndex: number;
  dipLandmarkIndex: number;
  pipLandmarkIndex: number;
  mcpLandmarkIndex: number;
}

export const FINGER_SPECS: readonly FingerSpec[] = [
  { type: 'THUMB', displayName: 'Thumb', tipLandmarkIndex: 4, dipLandmarkIndex: 3, pipLandmarkIndex: 2, mcpLandmarkIndex: 1 },
  { type: 'INDEX', displayName: 'Index', tipLandmarkIndex: 8, dipLandmarkIndex: 7, pipLandmarkIndex: 6, mcpLandmarkIndex: 5 },
  { type: 'MIDDLE', displayName: 'Middle', tipLandmarkIndex: 12, dipLandmarkIndex: 11, pipLandmarkIndex: 10, mcpLandmarkIndex: 9 },
  { type: 'RING', displayName: 'Ring', tipLandmarkIndex: 16, dipLandmarkIndex: 15, pipLandmarkIndex: 14, mcpLandmarkIndex: 13 },
  { type: 'PINKY', displayName: 'Pinky', tipLandmarkIndex: 20, dipLandmarkIndex: 19, pipLandmarkIndex: 18, mcpLandmarkIndex: 17 }
] as const;

export interface FingerId {
  handSide: HandSide;
  fingerType: FingerType;
  stableKey: string;
}

export function makeFingerId(handSide: HandSide, fingerType: FingerType): FingerId {
  return {
    handSide,
    fingerType,
    stableKey: `${handSide}_${fingerType}`
  };
}

export const enum InstrumentVoice {
  CONCERT_GRAND = 0,
  BRIGHT_STUDIO = 1,
  FELT_SOFT = 2
}

export const INSTRUMENT_VOICES: Record<InstrumentVoice, { name: string; description: string }> = {
  [InstrumentVoice.CONCERT_GRAND]: {
    name: 'Concert Grand',
    description: 'Warm, balanced acoustic resonance'
  },
  [InstrumentVoice.BRIGHT_STUDIO]: {
    name: 'Studio Upright',
    description: 'Crisp attack suited for melodies'
  },
  [InstrumentVoice.FELT_SOFT]: {
    name: 'Intimate Felt',
    description: 'Muted, gentle tone for late practice'
  }
};

export interface LatencyMetrics {
  inferenceMs: number;
  contactDetectionMs: number;
  pianoMappingMs: number;
  totalContactToSoundMs: number;
  fps: number;
  activeVoices: number;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function midiToFrequency(midiNote: number): number {
  return 440 * Math.pow(2, (midiNote - 69) / 12);
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToNoteLabel(midiNote: number): string {
  const octave = Math.floor(midiNote / 12) - 1;
  return `${NOTE_NAMES[midiNote % 12]}${octave}`;
}
