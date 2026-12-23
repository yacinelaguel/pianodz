import { midiToNoteLabel } from './models';

export type HandSide = 'LEFT' | 'RIGHT';
export type FingerName = 'THUMB' | 'INDEX' | 'MIDDLE' | 'RING' | 'PINKY';

export type FingerId =
  | 'LEFT_THUMB'
  | 'LEFT_INDEX'
  | 'LEFT_MIDDLE'
  | 'LEFT_RING'
  | 'LEFT_PINKY'
  | 'RIGHT_THUMB'
  | 'RIGHT_INDEX'
  | 'RIGHT_MIDDLE'
  | 'RIGHT_RING'
  | 'RIGHT_PINKY';

export interface FingerSpec {
  id: FingerId;
  hand: HandSide;
  finger: FingerName;
  tip: number;
  pip: number;
  mcp: number;
  shortLabel: string;
  color: string;
  /** Semitone offset relative to the base octave C (left) or base+1 octave C (right). */
  defaultOffset: number;
}

export const FINGER_ORDER: readonly FingerSpec[] = [
  { id: 'LEFT_PINKY', hand: 'LEFT', finger: 'PINKY', tip: 20, pip: 18, mcp: 17, shortLabel: 'L5', color: '#fb7185', defaultOffset: 7 },
  { id: 'LEFT_RING', hand: 'LEFT', finger: 'RING', tip: 16, pip: 14, mcp: 13, shortLabel: 'L4', color: '#a78bfa', defaultOffset: 5 },
  { id: 'LEFT_MIDDLE', hand: 'LEFT', finger: 'MIDDLE', tip: 12, pip: 10, mcp: 9, shortLabel: 'L3', color: '#10b981', defaultOffset: 4 },
  { id: 'LEFT_INDEX', hand: 'LEFT', finger: 'INDEX', tip: 8, pip: 6, mcp: 5, shortLabel: 'L2', color: '#38bdf8', defaultOffset: 2 },
  { id: 'LEFT_THUMB', hand: 'LEFT', finger: 'THUMB', tip: 4, pip: 3, mcp: 2, shortLabel: 'L1', color: '#f59e0b', defaultOffset: 0 },
  { id: 'RIGHT_THUMB', hand: 'RIGHT', finger: 'THUMB', tip: 4, pip: 3, mcp: 2, shortLabel: 'R1', color: '#f59e0b', defaultOffset: 0 },
  { id: 'RIGHT_INDEX', hand: 'RIGHT', finger: 'INDEX', tip: 8, pip: 6, mcp: 5, shortLabel: 'R2', color: '#38bdf8', defaultOffset: 2 },
  { id: 'RIGHT_MIDDLE', hand: 'RIGHT', finger: 'MIDDLE', tip: 12, pip: 10, mcp: 9, shortLabel: 'R3', color: '#10b981', defaultOffset: 4 },
  { id: 'RIGHT_RING', hand: 'RIGHT', finger: 'RING', tip: 16, pip: 14, mcp: 13, shortLabel: 'R4', color: '#a78bfa', defaultOffset: 5 },
  { id: 'RIGHT_PINKY', hand: 'RIGHT', finger: 'PINKY', tip: 20, pip: 18, mcp: 17, shortLabel: 'R5', color: '#fb7185', defaultOffset: 7 }
] as const;

export const FINGER_BY_ID = new Map<FingerId, FingerSpec>(FINGER_ORDER.map((f) => [f.id, f]));

export const FINGERS_FOR_HAND: Record<HandSide, readonly FingerSpec[]> = {
  LEFT: FINGER_ORDER.filter((f) => f.hand === 'LEFT'),
  RIGHT: FINGER_ORDER.filter((f) => f.hand === 'RIGHT')
};

const STORE_KEY = 'pianodz-fixed-fingers-v1';
const SCALE_SEMITONES = [0, 2, 4, 5, 7, 9, 11, 12]; // Major scale offsets for quick cycling

export class FixedFingerMap {
  /** Custom semitone offset from base C for each finger (0..12). */
  private offsets = new Map<FingerId, number>();

  constructor() {
    this.resetDefaults();
    this.load();
  }

  resetDefaults(): void {
    for (const spec of FINGER_ORDER) {
      this.offsets.set(spec.id, spec.defaultOffset);
    }
  }

  getMidi(id: FingerId, baseOctave: number): number {
    const spec = FINGER_BY_ID.get(id)!;
    const octave = spec.hand === 'LEFT' ? baseOctave : baseOctave + 1;
    const baseMidi = (octave + 1) * 12;
    const offset = this.offsets.get(id) ?? spec.defaultOffset;
    return Math.min(96, Math.max(24, baseMidi + offset));
  }

  getNoteLabel(id: FingerId, baseOctave: number): string {
    return midiToNoteLabel(this.getMidi(id, baseOctave));
  }

  cycleNote(id: FingerId): void {
    const current = this.offsets.get(id) ?? 0;
    const idx = SCALE_SEMITONES.indexOf(current);
    const next = SCALE_SEMITONES[(idx + 1) % SCALE_SEMITONES.length];
    this.offsets.set(id, next);
    this.save();
  }

  private load(): void {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}');
      for (const spec of FINGER_ORDER) {
        const val = raw[spec.id];
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 12) {
          this.offsets.set(spec.id, Math.round(val));
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  private save(): void {
    try {
      const obj: Record<string, number> = {};
      for (const [id, val] of this.offsets) obj[id] = val;
      localStorage.setItem(STORE_KEY, JSON.stringify(obj));
    } catch {
      // Ignore storage errors
    }
  }
}

export function resolveHandSide(categoryName: string | undefined, fallbackIndex: number): HandSide {
  if (categoryName === 'Left') return 'LEFT';
  if (categoryName === 'Right') return 'RIGHT';
  return fallbackIndex === 0 ? 'LEFT' : 'RIGHT';
}
