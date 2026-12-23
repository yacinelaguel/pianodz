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

export type SensitivityPresetName = 'EASY_PLAY' | 'BALANCED' | 'PRECISE';

export interface SensitivityPresetParams {
  label: string;
  sensitivityMultiplier: number;
  releaseVelocityY: number;
  releaseLiftDisplacement: number;
  confirmCandidateMs: number;
  minHoldMs: number;
  retriggerCooldownMs: number;
  minContactScore: number;
}

export const SENSITIVITY_PRESETS: Record<SensitivityPresetName, SensitivityPresetParams> = {
  EASY_PLAY: {
    label: 'Easy Play',
    sensitivityMultiplier: 1.32,
    releaseVelocityY: -0.09,
    releaseLiftDisplacement: 0.01,
    confirmCandidateMs: 14,
    minHoldMs: 24,
    retriggerCooldownMs: 18,
    minContactScore: 0.42
  },
  BALANCED: {
    label: 'Balanced',
    sensitivityMultiplier: 1.0,
    releaseVelocityY: -0.13,
    releaseLiftDisplacement: 0.015,
    confirmCandidateMs: 18,
    minHoldMs: 32,
    retriggerCooldownMs: 28,
    minContactScore: 0.5
  },
  PRECISE: {
    label: 'Precise',
    sensitivityMultiplier: 0.8,
    releaseVelocityY: -0.17,
    releaseLiftDisplacement: 0.022,
    confirmCandidateMs: 28,
    minHoldMs: 45,
    retriggerCooldownMs: 48,
    minContactScore: 0.62
  }
};

export function createContactConfigFromPreset(presetName: SensitivityPresetName): ContactConfig {
  const preset = SENSITIVITY_PRESETS[presetName];
  const inv = 1.0 / preset.sensitivityMultiplier;
  return {
    approachVelocityY: 0.2 * inv,
    impactDecelerationThreshold: 2.3 * inv,
    minConfidence: 0.45,
    releaseVelocityY: preset.releaseVelocityY,
    releaseLiftDisplacement: preset.releaseLiftDisplacement,
    confirmCandidateMs: preset.confirmCandidateMs,
    minHoldMs: preset.minHoldMs,
    retriggerCooldownMs: preset.retriggerCooldownMs,
    lostTrackingTimeoutMs: 160,
    maxLateralSlideVelocity: 0.9,
    minContactScore: preset.minContactScore
  };
}

export function createContactConfig(sensitivity = 1.0): ContactConfig {
  const s = clamp(sensitivity, 0.5, 1.5);
  const inv = 1.0 / s;
  return {
    approachVelocityY: 0.2 * inv,
    impactDecelerationThreshold: 2.3 * inv,
    minConfidence: 0.45,
    releaseVelocityY: clamp(-0.13 * (1 / Math.sqrt(s)), -0.18, -0.08),
    releaseLiftDisplacement: clamp(0.015 * inv, 0.009, 0.024),
    confirmCandidateMs: Math.round(clamp(18 * inv, 12, 30)),
    minHoldMs: Math.round(clamp(32 * inv, 22, 48)),
    retriggerCooldownMs: Math.round(clamp(28 * inv, 16, 48)),
    lostTrackingTimeoutMs: 160,
    maxLateralSlideVelocity: 0.9,
    minContactScore: clamp(0.5 - (s - 1.0) * 0.14, 0.32, 0.7)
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
  retriggerCount: number;
  releaseReason: string;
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
 * Per-finger 6-state contact detection engine redesigned for natural repeated notes:
 *  - Tracks deepest resting contact Y (`pressBaselineY`) so small lifts release accurately.
 *  - Supports instant same-key retriggering (RELEASING -> APPROACHING on fresh downward stroke).
 *  - Prevents sustained resting fingers from emitting duplicate triggers.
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
  private pressBaselineY = 0;
  private lastReleaseMs = -10_000;
  private lastCameraPos: Point2D = { x: 0, y: 0 };
  private lastKeyboardPos: Point2D | null = null;
  private lastContactScore = 0;
  private lastInside = false;
  private retriggerCount = 0;
  private lastReleaseReason = '';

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
      lastStateChangeMs: this.lastStateChangeMs,
      retriggerCount: this.retriggerCount,
      releaseReason: this.lastReleaseReason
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
          decelY >= this.config.impactDecelerationThreshold && tip.velocityY < prevVy * 0.68;
        const zeroCross =
          prevVy >= this.config.approachVelocityY * 0.55 &&
          tip.velocityY <= this.config.approachVelocityY * 0.28;

        if (sharpStop || zeroCross) {
          this.transition('CONTACT_CANDIDATE', tip.timestampMs);
          const unmistakableStrike =
            sharpStop && score >= Math.min(0.9, this.config.minContactScore + 0.14);
          if (unmistakableStrike && keyboardPos) {
            return this.emitPress(tip, keyboardPos, score);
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
          return this.emitPress(tip, keyboardPos, Math.max(score, this.config.minContactScore));
        }
        if (elapsedInState > 140) {
          this.transition('IDLE', tip.timestampMs);
        }
        return null;

      case 'PRESSED': {
        if (tip.position.y > this.pressBaselineY) {
          this.pressBaselineY = tip.position.y;
        }
        if (elapsedInState < this.config.minHoldMs) return null;
        const liftingUp = tip.velocityY <= this.config.releaseVelocityY;
        const liftedByPosition =
          this.pressBaselineY - tip.position.y >= this.config.releaseLiftDisplacement;
        const exitedArea = !inside;
        if (liftingUp || liftedByPosition || exitedArea) {
          this.lastReleaseReason = exitedArea ? 'exit' : liftingUp ? 'vel_lift' : 'pos_lift';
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

      case 'RELEASING': {
        const startingNewStrike =
          inside &&
          tip.velocityY >= this.config.approachVelocityY * 0.85 &&
          Math.abs(tip.velocityX) < this.config.maxLateralSlideVelocity;
        if (startingNewStrike) {
          this.peakApproachVelocityY = tip.velocityY;
          this.retriggerCount++;
          this.transition('APPROACHING', tip.timestampMs);
          return null;
        }
        if (tip.velocityY >= -0.04 || elapsedInState > 36) {
          this.transition('IDLE', tip.timestampMs);
        }
        return null;
      }
    }
  }

  private emitPress(
    tip: TrackedFingertip,
    keyboardPos: Point2D,
    confidence: number
  ): ContactStartEvent {
    this.pressBaselineY = tip.position.y;
    const mappedVelocity = this.mapTapVelocity(this.peakApproachVelocityY);
    this.transition('PRESSED', tip.timestampMs);
    return {
      type: 'contactStart',
      fingerId: this.fingerId,
      keyboardPosition: keyboardPos,
      velocity: mappedVelocity,
      confidence,
      timestampMs: tip.timestampMs
    };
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
    this.pressBaselineY = 0;
    this.lastReleaseMs = -10_000;
    this.lastCameraPos = { x: 0, y: 0 };
    this.lastKeyboardPos = null;
    this.lastContactScore = 0;
    this.lastInside = false;
    this.retriggerCount = 0;
    this.lastReleaseReason = '';
  }

  private transitionToLost(timestampMs: number): ContactEvent | null {
    const wasPressed = this.state === 'PRESSED';
    this.lastReleaseReason = wasPressed ? 'lost' : '';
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
