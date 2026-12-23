import { type SensitivityPresetName } from './contactDetection';
import {
  cloneCalibration,
  evaluateCalibrationQuality,
  SurfaceTransformer,
  type SurfaceCalibration
} from './homography';

export interface SurfaceFeaturePoint {
  /** Normalized frame coordinates [0..1]x[0..1] at capture time */
  x: number;
  y: number;
  /** Compact grayscale patch (e.g. 9x9 = 81 values, stored locally only) */
  patch: number[];
  /** Gradient corner strength score */
  strength: number;
}

export interface SurfaceReferenceSignature {
  /** Downsampled frame size used for patch extraction */
  frameWidth: number;
  frameHeight: number;
  /** Patch radius in downsampled pixels (e.g. 4 => 9x9 patch) */
  patchRadius: number;
  /** Average scene luminance [0..255] at capture time */
  meanLuminance: number;
  /** Reference corner points for offline planar tracking */
  features: SurfaceFeaturePoint[];
  /** Base calibration corners when the reference signature was captured */
  capturedAt: string;
}

export interface SurfaceProfile {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string;
  calibration: SurfaceCalibration;
  /** Stored 3x3 camera-to-surface homography matrix (row-major) */
  homography: number[];
  startOctave: number;
  octaveCount: number;
  sensitivityPreset: SensitivityPresetName;
  sensitivity: number;
  aspectRatio: number;
  qualityScore: number;
  isLocked: boolean;
  referenceSignature?: SurfaceReferenceSignature;
}

export interface ProfileCompatibility {
  compatible: boolean;
  confidence: number;
  reason: string;
}

export function createSurfaceProfile(params: {
  id?: string;
  name: string;
  calibration: SurfaceCalibration;
  startOctave: number;
  octaveCount: number;
  sensitivityPreset: SensitivityPresetName;
  sensitivity: number;
  aspectRatio: number;
  isLocked?: boolean;
  referenceSignature?: SurfaceReferenceSignature;
}): SurfaceProfile {
  const now = new Date().toISOString();
  const cal = cloneCalibration(params.calibration);
  const transformer = new SurfaceTransformer(cal);
  const homography = transformer.getCameraToSurfaceMatrix() ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const quality = evaluateCalibrationQuality(cal);

  return {
    id: params.id ?? `surf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: params.name.trim() || 'My Table',
    createdAt: now,
    updatedAt: now,
    lastUsedAt: now,
    calibration: cal,
    homography,
    startOctave: params.startOctave,
    octaveCount: params.octaveCount,
    sensitivityPreset: params.sensitivityPreset,
    sensitivity: params.sensitivity,
    aspectRatio: Number.isFinite(params.aspectRatio) && params.aspectRatio > 0 ? params.aspectRatio : 16 / 9,
    qualityScore: quality.score,
    isLocked: params.isLocked ?? true,
    referenceSignature: params.referenceSignature
  };
}

export function evaluateProfileCompatibility(
  profile: SurfaceProfile,
  currentAspectRatio: number
): ProfileCompatibility {
  const quality = evaluateCalibrationQuality(profile.calibration);
  if (!quality.isValid) {
    return {
      compatible: false,
      confidence: 0,
      reason: 'Saved corners are invalid. Please recalibrate.'
    };
  }
  if (currentAspectRatio > 0 && profile.aspectRatio > 0) {
    const ratioDiff = Math.abs(currentAspectRatio - profile.aspectRatio) / profile.aspectRatio;
    if (ratioDiff > 0.35) {
      return {
        compatible: false,
        confidence: 0.3,
        reason: 'Camera orientation or aspect ratio changed. Rotate phone or recalibrate.'
      };
    }
  }
  return {
    compatible: true,
    confidence: quality.score,
    reason: 'Profile matches current display geometry.'
  };
}
