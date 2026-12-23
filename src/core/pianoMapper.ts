import {
  DEFAULT_FIXED_FINGER_NOTES,
  isStableFingerKey,
  type InteractionMode
} from './interactionMode';
import { type FingerId, clamp, midiToNoteLabel, type Point2D } from './models';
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

export interface OwnershipSnapshot {
  sourceKey: string;
  midiNote: number;
  noteLabel: string;
}

/**
 * Single authoritative Sticky Key Ownership Manager for TouchToneWeb.
 *
 * Rules enforced:
 *  - Every finger owns at most one active MIDI note (`ownerToMidi`).
 *  - Reverse map `midiToOwners` tracks every finger holding a given note so
 *    one finger can NEVER release or steal another finger's note.
 *  - Held fingers cannot retrigger the same note until a genuine release occurs.
 *  - Supports all 3 interaction modes:
 *      - SMART_PIANO (default): any finger -> any key, sticky lock, anti-jitter dead zone.
 *      - FIXED_FINGER: each logical finger always triggers its assigned MIDI note.
 *      - GUIDED_PIANO: forgiving hit regions + explicit target/owner metadata.
 */
export class PianoMapper {
  private keyboard: PianoKeyboard;
  private mode: InteractionMode = 'SMART_PIANO';
  private fixedFingerNotes: Record<string, number> = { ...DEFAULT_FIXED_FINGER_NOTES };
  private readonly ownerToMidi = new Map<string, number>();
  private readonly midiToOwners = new Map<number, Set<string>>();

  constructor(keyboard: PianoKeyboard = new PianoKeyboard(3, 2)) {
    this.keyboard = keyboard;
  }

  getKeyboard(): PianoKeyboard {
    return this.keyboard;
  }

  getInteractionMode(): InteractionMode {
    return this.mode;
  }

  setInteractionMode(mode: InteractionMode, nowMs = performance.now()): PianoNoteEvent[] {
    if (this.mode === mode) return [];
    const releases = this.releaseAll(nowMs);
    this.mode = mode;
    return releases;
  }

  getFixedFingerNotes(): Record<string, number> {
    return { ...this.fixedFingerNotes };
  }

  setFixedFingerNotes(mapping: Record<string, number>): void {
    this.fixedFingerNotes = { ...DEFAULT_FIXED_FINGER_NOTES, ...mapping };
  }

  setFixedFingerNote(fingerKey: string, midiNote: number): void {
    this.fixedFingerNotes[fingerKey] = clamp(Math.round(midiNote), 24, 96);
  }

  getFixedNoteForFinger(fingerKey: string): number | null {
    return fingerKey in this.fixedFingerNotes ? this.fixedFingerNotes[fingerKey] : null;
  }

  getActiveMidiNotes(): Set<number> {
    const out = new Set<number>();
    for (const [midi, owners] of this.midiToOwners.entries()) {
      if (owners.size > 0) out.add(midi);
    }
    return out;
  }

  getOwnersForMidi(midiNote: number): string[] {
    const owners = this.midiToOwners.get(midiNote);
    return owners ? Array.from(owners) : [];
  }

  getNoteOwnerMap(): ReadonlyMap<number, readonly string[]> {
    const out = new Map<number, readonly string[]>();
    for (const [midi, owners] of this.midiToOwners.entries()) {
      if (owners.size > 0) out.set(midi, Array.from(owners));
    }
    return out;
  }

  getOwnershipSnapshot(): OwnershipSnapshot[] {
    const out: OwnershipSnapshot[] = [];
    for (const [sourceKey, midiNote] of this.ownerToMidi.entries()) {
      out.push({ sourceKey, midiNote, noteLabel: midiToNoteLabel(midiNote) });
    }
    return out;
  }

  updateKeyboard(newKeyboard: PianoKeyboard, nowMs = performance.now()): PianoNoteEvent[] {
    const releases = this.releaseAll(nowMs);
    this.keyboard = newKeyboard;
    return releases;
  }

  /**
   * Resolves which MIDI note a given finger/pointer is currently targeting
   * without mutating ownership state (used for Guided Piano & Live Debug View).
   */
  resolveTargetMidi(sourceKey: string, u: number, v: number): number | null {
    if (this.mode === 'FIXED_FINGER' && isStableFingerKey(sourceKey)) {
      return this.getFixedNoteForFinger(sourceKey);
    }
    const key =
      this.mode === 'GUIDED_PIANO'
        ? this.keyboard.hitTestWithOptions(u, v, { forgiving: true })
        : this.keyboard.hitTestWithOptions(u, v, { deadZoneFraction: 0.05 });
    return key ? key.midiNote : null;
  }

  onPressed(
    sourceKey: string,
    u: number,
    v: number,
    velocity: number,
    timestampMs: number,
    fingerId?: FingerId
  ): PianoNoteEvent[] {
    // Sticky ownership invariant: a finger already holding a note never retriggers or steals
    if (this.ownerToMidi.has(sourceKey)) return [];

    const targetMidi = this.resolveTargetMidi(sourceKey, u, v);
    if (targetMidi === null) return [];

    this.ownerToMidi.set(sourceKey, targetMidi);
    let owners = this.midiToOwners.get(targetMidi);
    if (!owners) {
      owners = new Set<string>();
      this.midiToOwners.set(targetMidi, owners);
    }
    owners.add(sourceKey);

    // Trigger audio only when this is the first owner claiming the note
    if (owners.size === 1) {
      return [
        {
          type: 'noteOn',
          midiNote: targetMidi,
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
   * Supports sliding a direct touch pointer smoothly across keys (glissando).
   * Not used for camera-tracked fingers so hovering/sliding cannot create random notes.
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

    const owners = this.midiToOwners.get(midi);
    if (owners) {
      owners.delete(sourceKey);
      if (owners.size > 0) {
        // Another finger still owns this note — do NOT stop it!
        return [];
      }
      this.midiToOwners.delete(midi);
    }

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

  activeNoteForFinger(sourceKey: string): number | null {
    return this.ownerToMidi.get(sourceKey) ?? null;
  }

  /**
   * Supports optional Legato Mode when explicitly invoked.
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
    if (this.midiToOwners.size === 0) return [];
    const events: PianoNoteEvent[] = [];
    for (const midi of this.midiToOwners.keys()) {
      events.push({
        type: 'noteOff',
        midiNote: midi,
        timestampMs,
        sourceKey: 'ALL'
      });
    }
    this.ownerToMidi.clear();
    this.midiToOwners.clear();
    return events;
  }
}

/**
 * Detects abnormally close camera-space fingertips so ambiguous contact starts
 * can be handled conservatively without merging identities or disturbing held notes.
 */
export function detectFingerCollisions(
  fingers: readonly { sourceKey: string; position: Point2D; confidence: number }[],
  minSeparation = 0.022
): Set<string> {
  const ambiguous = new Set<string>();
  for (let i = 0; i < fingers.length; i++) {
    for (let j = i + 1; j < fingers.length; j++) {
      const a = fingers[i];
      const b = fingers[j];
      const dist = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
      if (dist < minSeparation) {
        // Conservative: mark the lower-confidence finger as ambiguous (or both if tied)
        if (a.confidence < b.confidence - 0.05) {
          ambiguous.add(a.sourceKey);
        } else if (b.confidence < a.confidence - 0.05) {
          ambiguous.add(b.sourceKey);
        } else {
          ambiguous.add(a.sourceKey);
          ambiguous.add(b.sourceKey);
        }
      }
    }
  }
  return ambiguous;
}
