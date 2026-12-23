import { clamp, midiToFrequency } from './models';

export type KeyColor = 'WHITE' | 'BLACK';

export interface PianoKey {
  midiNote: number;
  noteName: string;
  octave: number;
  color: KeyColor;
  label: string;
  frequencyHz: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const WHITE_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const WHITE_OFFSETS = [0, 2, 4, 5, 7, 9, 11] as const;
const BLACK_AFTER_WHITE: Record<number, readonly [string, number]> = {
  0: ['C#', 1],
  1: ['D#', 3],
  3: ['F#', 6],
  4: ['G#', 8],
  5: ['A#', 10]
};

/**
 * Defines a virtual piano keyboard in normalized coordinates [0..1] x [0..1].
 * Default: 2 octaves starting at C3 (MIDI 48) through B4 (MIDI 71).
 */
export class PianoKeyboard {
  readonly startOctave: number;
  readonly octaveCount: number;
  readonly whiteKeys: PianoKey[] = [];
  readonly blackKeys: PianoKey[] = [];
  readonly keys: PianoKey[] = [];

  constructor(startOctave = 3, octaveCount = 2) {
    this.startOctave = clamp(Math.round(startOctave), 1, 6);
    this.octaveCount = clamp(Math.round(octaveCount), 1, 4);

    const totalWhiteKeys = this.octaveCount * 7;
    const whiteWidth = 1 / totalWhiteKeys;
    const blackWidth = whiteWidth * 0.62;
    const blackHeight = 0.60;

    for (let octaveIndex = 0; octaveIndex < this.octaveCount; octaveIndex++) {
      const octave = this.startOctave + octaveIndex;
      const baseMidi = (octave + 1) * 12;

      for (let w = 0; w < 7; w++) {
        const globalWhiteIndex = octaveIndex * 7 + w;
        const left = globalWhiteIndex * whiteWidth;
        const right = left + whiteWidth;
        const midiNote = baseMidi + WHITE_OFFSETS[w];

        this.whiteKeys.push({
          midiNote,
          noteName: WHITE_NAMES[w],
          octave,
          color: 'WHITE',
          label: `${WHITE_NAMES[w]}${octave}`,
          frequencyHz: midiToFrequency(midiNote),
          left,
          right,
          top: 0,
          bottom: 1
        });

        const blackSpec = BLACK_AFTER_WHITE[w];
        if (blackSpec) {
          const [bName, bOffset] = blackSpec;
          const bMidi = baseMidi + bOffset;
          const boundaryX = right;
          this.blackKeys.push({
            midiNote: bMidi,
            noteName: bName,
            octave,
            color: 'BLACK',
            label: `${bName}${octave}`,
            frequencyHz: midiToFrequency(bMidi),
            left: Math.max(0, boundaryX - blackWidth / 2),
            right: Math.min(1, boundaryX + blackWidth / 2),
            top: 0,
            bottom: blackHeight
          });
        }
      }
    }

    this.keys = [...this.whiteKeys, ...this.blackKeys].sort((a, b) => a.midiNote - b.midiNote);
  }

  /**
   * Hit-tests normalized keyboard coordinates (u, v).
   * Black keys take z-order priority over overlapping white keys.
   */
  hitTest(u: number, v: number): PianoKey | null {
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    for (const k of this.blackKeys) {
      if (u >= k.left && u <= k.right && v >= k.top && v <= k.bottom) return k;
    }
    for (const k of this.whiteKeys) {
      if (u >= k.left && u <= k.right && v >= k.top && v <= k.bottom) return k;
    }
    return null;
  }

  keyByMidi(midiNote: number): PianoKey | undefined {
    return this.keys.find((k) => k.midiNote === midiNote);
  }
}
