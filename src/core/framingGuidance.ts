import { type Point2D, clamp } from './models';
import { type CalibrationQuality } from './homography';

export type FramingStatus =
  | 'GOOD'
  | 'NO_HANDS'
  | 'HANDS_NEAR_EDGE'
  | 'SURFACE_TOO_CLOSE'
  | 'SURFACE_TOO_FAR'
  | 'CALIBRATION_INVALID';

export interface FramingGuidance {
  status: FramingStatus;
  message: string;
  isOptimal: boolean;
  confidence: number;
  handsDetected: number;
}

const EDGE_MARGIN = 0.045;
const TOO_CLOSE_AREA = 0.86;
const TOO_FAR_AREA = 0.14;

/**
 * Pure-TS Stand-and-Play framing evaluator (zero extra CV cost).
 */
export function evaluateFramingGuidance(
  quality: CalibrationQuality,
  handPoints: readonly Point2D[],
  handsCount: number,
  averageTrackingConfidence: number
): FramingGuidance {
  const conf = clamp(averageTrackingConfidence, 0, 1);

  if (!quality.isValid) {
    return {
      status: 'CALIBRATION_INVALID',
      message: 'Adjust the 4 corners onto your table',
      isOptimal: false,
      confidence: 0,
      handsDetected: handsCount
    };
  }
  if (quality.normalizedArea > TOO_CLOSE_AREA) {
    return {
      status: 'SURFACE_TOO_CLOSE',
      message: 'Move phone slightly back',
      isOptimal: false,
      confidence: conf,
      handsDetected: handsCount
    };
  }
  if (quality.normalizedArea < TOO_FAR_AREA) {
    return {
      status: 'SURFACE_TOO_FAR',
      message: 'Move phone closer to the table',
      isOptimal: false,
      confidence: conf,
      handsDetected: handsCount
    };
  }
  if (handsCount === 0) {
    return {
      status: 'NO_HANDS',
      message: 'Place hands over the table',
      isOptimal: false,
      confidence: 0,
      handsDetected: 0
    };
  }

  const nearEdge = handPoints.some(
    (p) =>
      p.x < EDGE_MARGIN ||
      p.x > 1 - EDGE_MARGIN ||
      p.y < EDGE_MARGIN ||
      p.y > 1 - EDGE_MARGIN
  );
  if (nearEdge) {
    return {
      status: 'HANDS_NEAR_EDGE',
      message: 'Hands near frame edge',
      isOptimal: false,
      confidence: clamp(conf * 0.7, 0, 1),
      handsDetected: handsCount
    };
  }

  return {
    status: 'GOOD',
    message: 'Ready',
    isOptimal: true,
    confidence: conf,
    handsDetected: handsCount
  };
}
