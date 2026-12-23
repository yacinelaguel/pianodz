import { type FingerId, type Point2D, clamp, isInsideUnitSquare } from './models';
import { SurfaceTransformer } from './homography';
import { type TrackedFingertip } from './fingertipTracker';

export type ContactState =
  | 'IDLE'
  | 'APPROACHING'
  | 'CONTACT_CANDIDATE'
  | 'PRESSED'
  | 'RELEASING'
  | 'LOST_TRACKING';

export interface ContactConfig {
  approachVelocityY: number;
  impactDecelerationThreshold: number;
  minConfidence: number;
  releaseVelocityY: number;
  releaseLiftDisplacement: number;
  confirmCandidateMs: number;
  minHoldMs: number;
  retriggerCooldownMs: number;
  lostTrackingTimeoutMs: number;
  maxLateralSlideVelocity: number;
  minContactScore: number;
}

export function createContactConfig(sensitivity = 1.0): ContactConfig {
  const s = clamp(sensitivity, 0.5, 1.5);
  const inv = 1.0 / s;
  return {
    approachVelocityY: 0.22 * inv,
    impactDecelerationThreshold: 2.6 * inv,
    minConfidence: 0.45,
    releaseVelocityY: -0.18,
    releaseLiftDisplacement: 0.024,
    confirmCandidateMs: 22,
    minHoldMs: 45,
    retriggerCooldownMs: 55,
    lostTrackingTimeoutMs: 160,
    maxLateralSlideVelocity: 0.9,
    minContactScore: clamp(0.52 - (s - 1.0) * 0.14, 0.32, 0.72)
  };
}

export interface FingerContactStatus {
  fingerId: FingerId;
  state: ContactState;
  cameraPosition: Point2D;
  keyboardPosition: Point2D | null;
  contactConfidence: number;
  velocityY: number;
  decelerationY: number;
  isInsideKeyboard: boolean;
  lastStateChangeMs: number;
}

export interface ContactStartEvent {
  type: 'contactStart';
  fingerId: FingerId;
  keyboardPosition: Point2D;
  velocity: number;
  confidence: number;
  timestampMs: number;
}

export interface ContactEndEvent {
  type: 'contactEnd';
  fingerId: FingerId;
  timestampMs: number;
  lostTracking: boolean;
}

export type ContactEvent = ContactStartEvent | ContactEndEvent;

/**
 * Per-finger 6-state contact detection state machine fusing:
 *  1. Downward fingertip velocity (image-space approach)
 *  2. Sharp deceleration impulse (rigid table stops downward finger motion)
 *  3. Relative landmark depth trend (z-axis approach)
 *  4. Finger curl/articulation ratio (DIP-PIP-TIP angle)
 *  5. Surface boundary containment (homography-projected position inside keyboard)
 *  6. Temporal confirmation (CONTACT_CANDIDATE debounce), positional lift release, and cooldown
 */
export class FingerContactStateMachine {
  readonly fingerId: FingerId;
  private config: ContactConfig;
  private state: ContactState = 'IDLE';
  private lastStateChangeMs = 0;
  private lastObservedMs = 0;
  private lastVelocityY = 0;
  private lastDecelY = 0;
  private peakApproachVelocityY = 0;
  private pressStartY = 0;
  private lastReleaseMs = -10_000;
  private lastCameraPos: Point2D = { x: 0, y: 0 };
  private lastKeyboardPos: Point2D | null = null;
  private lastContactScore = 0;
  private lastInside = false;

  constructor(fingerId: FingerId, config: ContactConfig = createContactConfig(1.0)) {
    this.fingerId = fingerId;
    this.config = config;
  }

  updateConfig(newConfig: ContactConfig): void {
    this.config = newConfig;
  }

  getLastObservedMs(): number {
    return this.lastObservedMs;
  }

  currentStatus(): FingerContactStatus {
    return {
      fingerId: this.fingerId,
      state: this.state,
      cameraPosition: this.lastCameraPos,
      keyboardPosition: this.lastKeyboardPos,
      contactConfidence: this.lastContactScore,
      velocityY: this.lastVelocityY,
      decelerationY: this.lastDecelY,
      isInsideKeyboard: this.lastInside,
      lastStateChangeMs: this.lastStateChangeMs
    };
  }

  process(tip: TrackedFingertip, keyboardPos: Point2D | null): ContactEvent | null {
    const dtSec =
      this.lastObservedMs > 0
        ? Math.max(1, tip.timestampMs - this.lastObservedMs) / 1000
        : 1 / 30;
    const accelY = (tip.velocityY - this.lastVelocityY) / dtSec;
    const decelY = -accelY;

    const inside = keyboardPos !== null && isInsideUnitSquare(keyboardPos);
    this.lastObservedMs = tip.timestampMs;
    this.lastCameraPos = tip.position;
    this.lastKeyboardPos = keyboardPos;
    this.lastInside = inside;
    this.lastDecelY = decelY;

    const score = this.computeContactConfidence(tip, decelY, inside);
    this.lastContactScore = score;

    const prevVy = this.lastVelocityY;
    this.lastVelocityY = tip.velocityY;

    if (tip.confidence < this.config.minConfidence) {
      return this.transitionToLost(tip.timestampMs);
    }

    const elapsedInState = tip.timestampMs - this.lastStateChangeMs;
    const inCooldown = tip.timestampMs - this.lastReleaseMs < this.config.retriggerCooldownMs;

    switch (this.state) {
      case 'LOST_TRACKING':
        this.transition('IDLE', tip.timestampMs);
        return null;

      case 'IDLE':
        this.peakApproachVelocityY = 0;
        if (
          !inCooldown &&
          inside &&
          tip.velocityY >= this.config.approachVelocityY &&
          Math.abs(tip.velocityX) < this.config.maxLateralSlideVelocity
        ) {
          this.peakApproachVelocityY = tip.velocityY;
          this.transition('APPROACHING', tip.timestampMs);
        }
        return null;

      case 'APPROACHING': {
        this.peakApproachVelocityY = Math.max(this.peakApproachVelocityY, tip.velocityY);
        if (!inside || tip.velocityY < this.config.releaseVelocityY * 0.5) {
          this.transition('IDLE', tip.timestampMs);
          return null;
        }

        const sharpStop =
          decelY >= this.config.impactDecelerationThreshold && tip.velocityY < prevVy * 0.65;
        const zeroCross =
          prevVy >= this.config.approachVelocityY * 0.6 &&
          tip.velocityY <= this.config.approachVelocityY * 0.25;

        if (sharpStop || zeroCross) {
          this.transition('CONTACT_CANDIDATE', tip.timestampMs);
          const unmistakableStrike =
            sharpStop && score >= Math.min(0.92, this.config.minContactScore + 0.16);
          if (unmistakableStrike && keyboardPos) {
            this.pressStartY = tip.position.y;
            const mappedVelocity = this.mapTapVelocity(this.peakApproachVelocityY);
            this.transition('PRESSED', tip.timestampMs);
            return {
              type: 'contactStart',
              fingerId: this.fingerId,
              keyboardPosition: keyboardPos,
              velocity: mappedVelocity,
              confidence: score,
              timestampMs: tip.timestampMs
            };
          }
        }
        return null;
      }

      case 'CONTACT_CANDIDATE':
        if (!inside || tip.velocityY < this.config.releaseVelocityY) {
          this.transition('IDLE', tip.timestampMs);
          return null;
        }
        if (
          elapsedInState >= this.config.confirmCandidateMs &&
          tip.velocityY <= this.config.approachVelocityY * 0.45 &&
          keyboardPos
        ) {
          this.pressStartY = tip.position.y;
          const mappedVelocity = this.mapTapVelocity(this.peakApproachVelocityY);
          this.transition('PRESSED', tip.timestampMs);
          return {
            type: 'contactStart',
            fingerId: this.fingerId,
            keyboardPosition: keyboardPos,
            velocity: mappedVelocity,
            confidence: Math.max(score, this.config.minContactScore),
            timestampMs: tip.timestampMs
          };
        }
        if (elapsedInState > 140) {
          this.transition('IDLE', tip.timestampMs);
        }
        return null;

      case 'PRESSED': {
        if (elapsedInState < this.config.minHoldMs) return null;
        const liftingFast = tip.velocityY <= this.config.releaseVelocityY;
        const liftedByPosition =
          this.pressStartY - tip.position.y >= this.config.releaseLiftDisplacement;
        const exitedArea = !inside;
        if (liftingFast || liftedByPosition || exitedArea) {
          this.transition('RELEASING', tip.timestampMs);
          this.lastReleaseMs = tip.timestampMs;
          return {
            type: 'contactEnd',
            fingerId: this.fingerId,
            timestampMs: tip.timestampMs,
            lostTracking: false
          };
        }
        return null;
      }

      case 'RELEASING':
        if (tip.velocityY >= -0.05 || elapsedInState > 45) {
          this.transition('IDLE', tip.timestampMs);
        }
        return null;
    }
  }

  checkTimeout(nowMs: number): ContactEvent | null {
    if (this.lastObservedMs === 0) return null;
    if (
      nowMs - this.lastObservedMs > this.config.lostTrackingTimeoutMs &&
      this.state !== 'LOST_TRACKING'
    ) {
      return this.transitionToLost(nowMs);
    }
    return null;
  }

  reset(): void {
    this.state = 'IDLE';
    this.lastStateChangeMs = 0;
    this.lastObservedMs = 0;
    this.lastVelocityY = 0;
    this.lastDecelY = 0;
    this.peakApproachVelocityY = 0;
    this.pressStartY = 0;
    this.lastReleaseMs = -10_000;
    this.lastCameraPos = { x: 0, y: 0 };
    this.lastKeyboardPos = null;
    this.lastContactScore = 0;
    this.lastInside = false;
  }

  private transitionToLost(timestampMs: number): ContactEvent | null {
    const wasPressed = this.state === 'PRESSED';
    this.transition('LOST_TRACKING', timestampMs);
    this.lastContactScore = 0;
    if (wasPressed) {
      this.lastReleaseMs = timestampMs;
      return {
        type: 'contactEnd',
        fingerId: this.fingerId,
        timestampMs,
        lostTracking: true
      };
    }
    return null;
  }

  private transition(newState: ContactState, timestampMs: number): void {
    if (this.state !== newState) {
      this.state = newState;
      this.lastStateChangeMs = timestampMs;
    }
  }

  private computeContactConfidence(
    tip: TrackedFingertip,
    decelY: number,
    inside: boolean
  ): number {
    if (!inside) return 0;
    const approachScore = clamp(
      this.peakApproachVelocityY / (this.config.approachVelocityY * 2.2),
      0,
      1
    );
    const decelScore = clamp(decelY / (this.config.impactDecelerationThreshold * 1.4), 0, 1);
    const depthScore = clamp(Math.max(0, tip.depthVelocity) / 0.8, 0, 1);
    const postureScore = clamp(1 - Math.abs(tip.extensionRatio - 0.78) * 2.2, 0.25, 1);
    const confScore = clamp(tip.confidence, 0, 1);

    return clamp(
      0.34 * decelScore +
        0.28 * approachScore +
        0.14 * depthScore +
        0.12 * postureScore +
        0.12 * confScore,
      0,
      1
    );
  }

  private mapTapVelocity(peakVy: number): number {
    const normalized = clamp(
      (peakVy - this.config.approachVelocityY * 0.6) / (this.config.approachVelocityY * 3.8),
      0,
      1
    );
    return 0.25 + normalized * 0.75;
  }
}

/**
 * Coordinates up to 10 simultaneous finger contact state machines (2 hands x 5 fingertips).
 */
export class ContactDetectionEngine {
  private config: ContactConfig;
  private readonly machines = new Map<string, FingerContactStateMachine>();

  constructor(config: ContactConfig = createContactConfig(1.0)) {
    this.config = config;
  }

  updateConfig(newConfig: ContactConfig): void {
    this.config = newConfig;
    for (const machine of this.machines.values()) {
      machine.updateConfig(newConfig);
    }
  }

  processFrame(
    fingertips: TrackedFingertip[],
    transformer: SurfaceTransformer,
    timestampMs: number
  ): { events: ContactEvent[]; statuses: FingerContactStatus[] } {
    const events: ContactEvent[] = [];
    const seen = new Set<string>();

    for (const tip of fingertips) {
      const key = tip.fingerId.stableKey;
      seen.add(key);
      let machine = this.machines.get(key);
      if (!machine) {
        machine = new FingerContactStateMachine(tip.fingerId, this.config);
        this.machines.set(key, machine);
      }
      const kbPos = transformer.cameraToKeyboard(tip.position);
      const ev = machine.process(tip, kbPos);
      if (ev) events.push(ev);
    }

    for (const [key, machine] of this.machines.entries()) {
      if (!seen.has(key)) {
        const timeoutEvent = machine.checkTimeout(timestampMs);
        if (timeoutEvent) events.push(timeoutEvent);
        if (
          timestampMs - machine.getLastObservedMs() > 2_000 &&
          machine.currentStatus().state === 'LOST_TRACKING'
        ) {
          this.machines.delete(key);
        }
      }
    }

    const statuses = Array.from(this.machines.values()).map((m) => m.currentStatus());
    return { events, statuses };
  }

  reset(): void {
    for (const machine of this.machines.values()) {
      machine.reset();
    }
    this.machines.clear();
  }
}
