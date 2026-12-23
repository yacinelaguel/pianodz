import { DEFAULT_CALIBRATION, type SurfaceCalibration } from '../core/homography';
import { type SensitivityPresetName } from '../core/contactDetection';
import { InstrumentVoice } from '../core/models';

export interface AppSettings {
  calibration: SurfaceCalibration;
  sensitivity: number;
  sensitivityPreset: SensitivityPresetName;
  startOctave: number;
  octaveCount: number;
  voice: InstrumentVoice;
  volume: number;
  reverb: number;
  showLabels: boolean;
  showSkeleton: boolean;
  mirrorCamera: boolean;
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

export const DEFAULT_SETTINGS: AppSettings = {
  calibration: { ...DEFAULT_CALIBRATION },
  sensitivity: 1.0,
  sensitivityPreset: 'BALANCED',
  startOctave: 3,
  octaveCount: 2,
  voice: InstrumentVoice.CONCERT_GRAND,
  volume: 0.85,
  reverb: 0.24,
  showLabels: true,
  showSkeleton: true,
  mirrorCamera: false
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
        ...DEFAULT_CALIBRATION,
        ...(parsed.calibration ?? {})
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
