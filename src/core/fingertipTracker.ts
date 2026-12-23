import {
  FINGER_SPECS,
  type FingerId,
  type HandSide,
  type Point2D,
  type Point3D,
  clamp,
  distance2D,
  magnitude3D,
  makeFingerId,
  sub3D
} from './models';
import { OneEuroFilter } from './oneEuroFilter';

export interface DetectedHand {
  side: HandSide;
  confidence: number;
  imageLandmarks: Point3D[];
}

export interface HandTrackingFrame {
  timestampMs: number;
  hands: DetectedHand[];
  inferenceTimeMs: number;
}

export type HandPresenceState =
  | 'VISIBLE'
  | 'TEMPORARILY_MISSING'
  | 'OUT_OF_FRAME'
  | 'REACQUIRING';

export interface TrackedFingertip {
  fingerId: FingerId;
  position: Point2D;
  previousPosition: Point2D;
  relativeDepth: number;
  previousDepth: number;
  velocityY: number;
  velocityX: number;
  depthVelocity: number;
  extensionRatio: number;
  confidence: number;
  timestampMs: number;
}

/**
 * Converts raw MediaPipe 21-landmark frames into temporally smoothed fingertip kinematics.
 * Tracks independent per-hand lifecycle states (VISIBLE, TEMPORARILY_MISSING, OUT_OF_FRAME,
 * REACQUIRING), immediately purges stale coordinates when a hand leaves the frame, and
 * resets velocity on re-entry to prevent jump spikes and phantom strikes.
 */
export class FingertipTracker {
  private readonly velocityAlpha: number;
  private readonly maxContinuousGapMs: number;
  private readonly maxJumpDistance: number;
  private readonly outOfFrameTimeoutMs: number;

  private readonly lastTips = new Map<string, TrackedFingertip>();
  private readonly tipFilters = new Map<string, [OneEuroFilter, OneEuroFilter, OneEuroFilter]>();
  private readonly handLastSeenMs = new Map<HandSide, number>();
  private readonly handPresence = new Map<HandSide, HandPresenceState>();

  constructor(
    velocityAlpha = 0.55,
    maxContinuousGapMs = 120,
    maxJumpDistance = 0.25,
    outOfFrameTimeoutMs = 180
  ) {
    this.velocityAlpha = velocityAlpha;
    this.maxContinuousGapMs = maxContinuousGapMs;
    this.maxJumpDistance = maxJumpDistance;
    this.outOfFrameTimeoutMs = outOfFrameTimeoutMs;
  }

  update(frame: HandTrackingFrame): TrackedFingertip[] {
    const output: TrackedFingertip[] = [];
    const seenKeys = new Set<string>();
    const visibleSides = new Set<HandSide>();

    for (const hand of frame.hands) {
      if (hand.imageLandmarks.length < 21) continue;
      visibleSides.add(hand.side);

      const lastSeen = this.handLastSeenMs.get(hand.side);
      const wasMissing =
        lastSeen !== undefined && frame.timestampMs - lastSeen > this.maxContinuousGapMs;
      this.handLastSeenMs.set(hand.side, frame.timestampMs);
      this.handPresence.set(hand.side, wasMissing ? 'REACQUIRING' : 'VISIBLE');

      for (const spec of FINGER_SPECS) {
        const id = makeFingerId(hand.side, spec.type);
        seenKeys.add(id.stableKey);

        const tip = hand.imageLandmarks[spec.tipLandmarkIndex];
        const dip = hand.imageLandmarks[spec.dipLandmarkIndex];
        const pip = hand.imageLandmarks[spec.pipLandmarkIndex];
        const prev = this.lastTips.get(id.stableKey);

        const tip2D: Point2D = { x: tip.x, y: tip.y };
        const isDiscontinuous =
          !prev ||
          wasMissing ||
          frame.timestampMs - prev.timestampMs > this.maxContinuousGapMs ||
          distance2D(tip2D, prev.position) > this.maxJumpDistance;

        const dtSec = isDiscontinuous
          ? 1 / 30
          : Math.max(1, frame.timestampMs - prev.timestampMs) / 1000;

        let filters = this.tipFilters.get(id.stableKey);
        if (!filters) {
          filters = [
            new OneEuroFilter(1.6, 0.08),
            new OneEuroFilter(1.6, 0.08),
            new OneEuroFilter(1.4, 0.06)
          ];
          this.tipFilters.set(id.stableKey, filters);
        }

        let smoothedPos: Point2D;
        let smoothedDepth: number;
        if (isDiscontinuous) {
          filters[0].reset(tip.x);
          filters[1].reset(tip.y);
          filters[2].reset(tip.z);
          smoothedPos = tip2D;
          smoothedDepth = tip.z;
        } else {
          smoothedPos = {
            x: filters[0].filter(tip.x, dtSec),
            y: filters[1].filter(tip.y, dtSec)
          };
          smoothedDepth = filters[2].filter(tip.z, dtSec);
        }

        const rawVx = isDiscontinuous ? 0 : (smoothedPos.x - prev.position.x) / dtSec;
        const rawVy = isDiscontinuous ? 0 : (smoothedPos.y - prev.position.y) / dtSec;
        const rawVz = isDiscontinuous ? 0 : (smoothedDepth - prev.relativeDepth) / dtSec;

        const vx = isDiscontinuous
          ? 0
          : prev.velocityX + this.velocityAlpha * (rawVx - prev.velocityX);
        const vy = isDiscontinuous
          ? 0
          : prev.velocityY + this.velocityAlpha * (rawVy - prev.velocityY);
        const vz = isDiscontinuous
          ? 0
          : prev.depthVelocity + this.velocityAlpha * (rawVz - prev.depthVelocity);

        const tracked: TrackedFingertip = {
          fingerId: id,
          position: smoothedPos,
          previousPosition: isDiscontinuous ? smoothedPos : prev.position,
          relativeDepth: smoothedDepth,
          previousDepth: isDiscontinuous ? smoothedDepth : prev.relativeDepth,
          velocityY: vy,
          velocityX: vx,
          depthVelocity: vz,
          extensionRatio: computeExtensionRatio(pip, dip, tip),
          confidence: hand.confidence,
          timestampMs: frame.timestampMs
        };

        this.lastTips.set(id.stableKey, tracked);
        output.push(tracked);
      }
    }

    // Update missing / out-of-frame state independently per hand
    for (const side of ['LEFT', 'RIGHT'] as const) {
      if (!visibleSides.has(side)) {
        const lastSeen = this.handLastSeenMs.get(side);
        if (lastSeen !== undefined) {
          const gap = frame.timestampMs - lastSeen;
          if (gap > this.outOfFrameTimeoutMs) {
            this.handPresence.set(side, 'OUT_OF_FRAME');
            for (const spec of FINGER_SPECS) {
              const key = `${side}_${spec.type}`;
              this.lastTips.delete(key);
              this.tipFilters.delete(key);
            }
          } else {
            this.handPresence.set(side, 'TEMPORARILY_MISSING');
          }
        }
      }
    }

    for (const [key, tip] of this.lastTips.entries()) {
      if (!seenKeys.has(key) && frame.timestampMs - tip.timestampMs > this.outOfFrameTimeoutMs) {
        this.tipFilters.delete(key);
        this.lastTips.delete(key);
      }
    }

    return output;
  }

  getHandPresence(side: HandSide): HandPresenceState {
    return this.handPresence.get(side) ?? 'OUT_OF_FRAME';
  }

  reset(): void {
    this.lastTips.clear();
    this.tipFilters.clear();
    this.handLastSeenMs.clear();
    this.handPresence.clear();
  }
}

export function computeExtensionRatio(pip: Point3D, dip: Point3D, tip: Point3D): number {
  const v1 = sub3D(pip, dip);
  const v2 = sub3D(tip, dip);
  const denom = magnitude3D(v1) * magnitude3D(v2);
  if (denom < 1e-6) return 1;
  const dot = v1.x * v2.x + v1.y * v2.y + v1.z * v2.z;
  const cosTheta = clamp(dot / denom, -1, 1);
  return clamp(Math.acos(cosTheta) / Math.PI, 0, 1);
}
