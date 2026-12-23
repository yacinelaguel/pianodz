import { type FingerId, clamp } from './models';
import { PianoKeyboard } from './pianoKeyboard';

export interface NoteOnEvent {
  type: 'noteOn';
  midiNote: number;
  velocity: number;
  timestampMs: number;
  sourceKey: string;
  fingerId?: FingerId;
}

export interface NoteOffEvent {
  type: 'noteOff';
  midiNote: number;
  timestampMs: number;
  sourceKey: string;
  fingerId?: FingerId;
}

export type PianoNoteEvent = NoteOnEvent | NoteOffEvent;

/**
 * Maintains strict 1-to-1 ownership between active fingers (or touch pointers)
 * and triggered piano keys with reference counting for polyphonic chords.
 */
export class PianoMapper {
  private keyboard: PianoKeyboard;
  private readonly ownerToMidi = new Map<string, number>();
  private readonly keyHoldCount = new Map<number, number>();

  constructor(keyboard: PianoKeyboard = new PianoKeyboard(3, 2)) {
    this.keyboard = keyboard;
  }

  getKeyboard(): PianoKeyboard {
    return this.keyboard;
  }

  getActiveMidiNotes(): Set<number> {
    const out = new Set<number>();
    for (const [midi, count] of this.keyHoldCount.entries()) {
      if (count > 0) out.add(midi);
    }
    return out;
  }

  updateKeyboard(newKeyboard: PianoKeyboard, nowMs = performance.now()): PianoNoteEvent[] {
    const releases = this.releaseAll(nowMs);
    this.keyboard = newKeyboard;
    return releases;
  }

  onPressed(
    sourceKey: string,
    u: number,
    v: number,
    velocity: number,
    timestampMs: number,
    fingerId?: FingerId
  ): PianoNoteEvent[] {
    if (this.ownerToMidi.has(sourceKey)) return [];
    const key = this.keyboard.hitTest(u, v);
    if (!key) return [];

    this.ownerToMidi.set(sourceKey, key.midiNote);
    const newCount = (this.keyHoldCount.get(key.midiNote) ?? 0) + 1;
    this.keyHoldCount.set(key.midiNote, newCount);

    if (newCount === 1) {
      return [
        {
          type: 'noteOn',
          midiNote: key.midiNote,
          velocity: clamp(velocity, 0.15, 1.0),
          timestampMs,
          sourceKey,
          fingerId
        }
      ];
    }
    return [];
  }

  /**
   * Supports sliding a touch pointer smoothly across keys (glissando).
   */
  onSlide(
    sourceKey: string,
    u: number,
    v: number,
    velocity: number,
    timestampMs: number
  ): PianoNoteEvent[] {
    const key = this.keyboard.hitTest(u, v);
    const prevMidi = this.ownerToMidi.get(sourceKey);
    if (prevMidi === key?.midiNote) return [];

    const events: PianoNoteEvent[] = [];
    if (prevMidi !== undefined) {
      events.push(...this.onReleased(sourceKey, timestampMs));
    }
    if (key) {
      events.push(...this.onPressed(sourceKey, u, v, velocity, timestampMs));
    }
    return events;
  }

  onReleased(sourceKey: string, timestampMs: number, fingerId?: FingerId): PianoNoteEvent[] {
    const midi = this.ownerToMidi.get(sourceKey);
    if (midi === undefined) return [];
    this.ownerToMidi.delete(sourceKey);

    const remaining = Math.max(0, (this.keyHoldCount.get(midi) ?? 1) - 1);
    if (remaining === 0) {
      this.keyHoldCount.delete(midi);
      return [
        {
          type: 'noteOff',
          midiNote: midi,
          timestampMs,
          sourceKey,
          fingerId
        }
      ];
    }
    this.keyHoldCount.set(midi, remaining);
    return [];
  }

  /**
   * Returns the MIDI note currently owned by a finger/source key, or null if inactive.
   */
  activeNoteForFinger(sourceKey: string): number | null {
    return this.ownerToMidi.get(sourceKey) ?? null;
  }

  /**
   * Supports optional Legato Mode: when an already-pressed finger moves smoothly
   * onto a different neighboring key, release the previous key and trigger the new one.
   */
  onFingerMovedLegato(
    sourceKey: string,
    u: number,
    v: number,
    velocity: number,
    timestampMs: number,
    fingerId?: FingerId
  ): PianoNoteEvent[] {
    const prevMidi = this.ownerToMidi.get(sourceKey);
    if (prevMidi === undefined) return [];
    const key = this.keyboard.hitTest(u, v);
    if (!key || key.midiNote === prevMidi) return [];

    return [
      ...this.onReleased(sourceKey, timestampMs, fingerId),
      ...this.onPressed(sourceKey, u, v, velocity, timestampMs, fingerId)
    ];
  }

  releaseAll(timestampMs: number): PianoNoteEvent[] {
    if (this.keyHoldCount.size === 0) return [];
    const events: PianoNoteEvent[] = [];
    for (const midi of this.keyHoldCount.keys()) {
      events.push({
        type: 'noteOff',
        midiNote: midi,
        timestampMs,
        sourceKey: 'ALL'
      });
    }
    this.ownerToMidi.clear();
    this.keyHoldCount.clear();
    return events;
  }
}
