import { DEFAULT_CALIBRATION, cloneCalibration, type SurfaceCalibration } from '../core/homography';
import { type SensitivityPresetName } from '../core/contactDetection';
import { DEFAULT_FIXED_FINGER_NOTES, type InteractionMode } from '../core/interactionMode';
import { InstrumentVoice } from '../core/models';
import { type SurfaceProfile } from '../core/surfaceProfile';

export interface AppSettings {
  calibration: SurfaceCalibration;
  sensitivity: number;
  sensitivityPreset: SensitivityPresetName;
  interactionMode: InteractionMode;
  fixedFingerNotes: Record<string, number>;
  startOctave: number;
  octaveCount: number;
  voice: InstrumentVoice;
  volume: number;
  reverb: number;
  showLabels: boolean;
  showSkeleton: boolean;
  mirrorCamera: boolean;
  keyboardLocked: boolean;
  fullscreenPreferred: boolean;
  lastSurfaceId: string | null;
}

export interface RecordedNoteEvent {
  type: 'noteOn' | 'noteOff';
  midiNote: number;
  velocity: number;
  offsetMs: number;
}

export interface PerformanceRecording {
  id: string;
  name: string;
  createdAt: string;
  durationMs: number;
  events: RecordedNoteEvent[];
}

const SETTINGS_KEY = 'touchtone_web_settings_v1';
const RECORDINGS_KEY = 'touchtone_web_recordings_v1';
const SURFACES_KEY = 'touchtone_web_surfaces_v1';
const MAX_SURFACES = 12;

export const DEFAULT_SETTINGS: AppSettings = {
  calibration: cloneCalibration(DEFAULT_CALIBRATION),
  sensitivity: 1.0,
  sensitivityPreset: 'BALANCED',
  interactionMode: 'SMART_PIANO',
  fixedFingerNotes: { ...DEFAULT_FIXED_FINGER_NOTES },
  startOctave: 3,
  octaveCount: 2,
  voice: InstrumentVoice.CONCERT_GRAND,
  volume: 0.85,
  reverb: 0.24,
  showLabels: true,
  showSkeleton: true,
  mirrorCamera: false,
  keyboardLocked: false,
  fullscreenPreferred: true,
  lastSurfaceId: null
};

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      calibration: {
        ...cloneCalibration(DEFAULT_CALIBRATION),
        ...(parsed.calibration ?? {})
      },
      fixedFingerNotes: {
        ...DEFAULT_FIXED_FINGER_NOTES,
        ...(parsed.fixedFingerNotes ?? {})
      }
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadSurfaceProfiles(): SurfaceProfile[] {
  try {
    const raw = localStorage.getItem(SURFACES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as SurfaceProfile[]).filter(
      (p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.calibration
    );
  } catch {
    return [];
  }
}

export function saveSurfaceProfiles(profiles: SurfaceProfile[]): void {
  try {
    localStorage.setItem(SURFACES_KEY, JSON.stringify(profiles.slice(0, MAX_SURFACES)));
  } catch {
    try {
      const compact = profiles.slice(0, MAX_SURFACES).map((p, idx) =>
        idx >= 3 ? { ...p, referenceSignature: undefined } : p
      );
      localStorage.setItem(SURFACES_KEY, JSON.stringify(compact));
    } catch {
      // Ignore unrecoverable storage quota errors
    }
  }
}

export function upsertSurfaceProfile(profile: SurfaceProfile): SurfaceProfile[] {
  const existing = loadSurfaceProfiles();
  const idx = existing.findIndex((p) => p.id === profile.id);
  const updated =
    idx >= 0
      ? existing.map((p, i) => (i === idx ? profile : p))
      : [profile, ...existing];
  updated.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  saveSurfaceProfiles(updated);
  return updated;
}

export function deleteSurfaceProfile(id: string): SurfaceProfile[] {
  const updated = loadSurfaceProfiles().filter((p) => p.id !== id);
  saveSurfaceProfiles(updated);
  return updated;
}

export function loadRecordings(): PerformanceRecording[] {
  try {
    const raw = localStorage.getItem(RECORDINGS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PerformanceRecording[]) : [];
  } catch {
    return [];
  }
}

export function saveRecordings(recordings: PerformanceRecording[]): void {
  try {
    localStorage.setItem(RECORDINGS_KEY, JSON.stringify(recordings.slice(0, 20)));
  } catch {
    // Ignore storage quota errors
  }
}
