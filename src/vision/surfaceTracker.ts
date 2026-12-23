import {
  SurfaceTransformer,
  cloneCalibration,
  getCorners,
  type SurfaceCalibration
} from '../core/homography';
import { clamp, type Point2D } from '../core/models';
import {
  type SurfaceFeaturePoint,
  type SurfaceReferenceSignature
} from '../core/surfaceProfile';

export type TrackingState =
  | 'UNTRACKED'
  | 'LOCKED'
  | 'COMPENSATED'
  | 'REACQUIRING'
  | 'LOST';

export interface SurfaceTrackingStatus {
  state: TrackingState;
  confidence: number; // 0..1
  inliers: number;
  totalFeatures: number;
  shiftMagnitude: number; // normalized frame shift distance
  meanLuminance: number; // 0..255
  lightingWarning: boolean;
  featurelessWarning: boolean;
  canTriggerNotes: boolean;
  message: string;
}

interface MatchedPoint {
  ref: Point2D;
  cur: Point2D;
  score: number;
}

const PROC_W = 160;
const PROC_H = 90;
const PATCH_RADIUS = 4; // 9x9 grayscale patches
const MAX_FEATURES = 20;
const MIN_INLIERS_LOCKED = 5;
const MIN_INLIERS_COMPENSATED = 4;
const MIN_NCC_SCORE = 0.68;
const MAX_SEARCH_RADIUS = 16; // in downsampled px (~10% of frame width)
const TRACK_INTERVAL_MS = 75; // ~13 Hz keeps mobile CPU light while compensating smoothly
const MAX_LOST_HOLD_FRAMES = 4;
const LOW_LIGHT_THRESHOLD = 42;
const HIGH_LIGHT_THRESHOLD = 232;

/**
 * Lightweight, dependency-free offline planar surface tracker.
 *
 * Extracts high-contrast grayscale corner patches from around the calibrated table
 * edges (avoiding the center where hands move), then tracks them across live camera
 * frames with Normalized Cross-Correlation (NCC) and RANSAC similarity estimation.
 *
 * Safety contract:
 * - When camera motion is small/moderate and inlier consensus is strong, the base
 *   calibration quad is smoothly warped so the piano stays anchored to the table.
 * - When confidence drops (occlusion, featureless surface, large camera jump),
 *   `canTriggerNotes` becomes false so held notes are released and no phantom notes fire.
 */
export class SurfaceTracker {
  private readonly offscreen: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly grayBuf = new Uint8Array(PROC_W * PROC_H);

  private baseCalibration: SurfaceCalibration;
  private effectiveCalibration: SurfaceCalibration;
  private effectiveTransformer: SurfaceTransformer;
  private reference: SurfaceReferenceSignature | null = null;

  private lastTrackMs = 0;
  private consecutiveWeakFrames = 0;
  private smoothedCorners: [Point2D, Point2D, Point2D, Point2D];

  private status: SurfaceTrackingStatus = {
    state: 'UNTRACKED',
    confidence: 1,
    inliers: 0,
    totalFeatures: 0,
    shiftMagnitude: 0,
    meanLuminance: 128,
    lightingWarning: false,
    featurelessWarning: false,
    canTriggerNotes: true,
    message: 'Ready'
  };

  constructor(initialCalibration: SurfaceCalibration) {
    this.offscreen = document.createElement('canvas');
    this.offscreen.width = PROC_W;
    this.offscreen.height = PROC_H;
    const ctx = this.offscreen.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Offscreen 2D context unavailable for surface tracking');
    this.ctx = ctx;

    this.baseCalibration = cloneCalibration(initialCalibration);
    this.effectiveCalibration = cloneCalibration(initialCalibration);
    this.effectiveTransformer = new SurfaceTransformer(this.effectiveCalibration);
    this.smoothedCorners = getCorners(initialCalibration).map((p) => ({ ...p })) as [
      Point2D,
      Point2D,
      Point2D,
      Point2D
    ];
  }

  setBaseCalibration(cal: SurfaceCalibration, clearReference = false): void {
    this.baseCalibration = cloneCalibration(cal);
    this.effectiveCalibration = cloneCalibration(cal);
    this.effectiveTransformer = new SurfaceTransformer(this.effectiveCalibration);
    this.smoothedCorners = getCorners(cal).map((p) => ({ ...p })) as [
      Point2D,
      Point2D,
      Point2D,
      Point2D
    ];
    this.consecutiveWeakFrames = 0;
    if (clearReference) {
      this.reference = null;
      this.status = {
        ...this.status,
        state: 'UNTRACKED',
        confidence: 1,
        inliers: 0,
        totalFeatures: 0,
        shiftMagnitude: 0,
        canTriggerNotes: true,
        message: 'Ready'
      };
    }
  }

  loadReference(sig: SurfaceReferenceSignature | undefined): void {
    this.reference = sig ?? null;
    this.consecutiveWeakFrames = 0;
    if (!sig || sig.features.length < MIN_INLIERS_COMPENSATED) {
      this.status = {
        ...this.status,
        state: 'UNTRACKED',
        confidence: 1,
        inliers: 0,
        totalFeatures: sig?.features.length ?? 0,
        shiftMagnitude: 0,
        canTriggerNotes: true,
        message: sig ? 'Low surface texture — move gently or recalibrate' : 'Ready'
      };
    } else {
      this.status = {
        ...this.status,
        state: 'LOCKED',
        confidence: 0.9,
        inliers: sig.features.length,
        totalFeatures: sig.features.length,
        shiftMagnitude: 0,
        canTriggerNotes: true,
        message: 'Surface reference loaded'
      };
    }
  }

  getReferenceSignature(): SurfaceReferenceSignature | undefined {
    return this.reference ?? undefined;
  }

  getEffectiveTransformer(): SurfaceTransformer {
    return this.effectiveTransformer;
  }

  getStatus(): SurfaceTrackingStatus {
    return this.status;
  }

  resetOffset(): void {
    this.effectiveCalibration = cloneCalibration(this.baseCalibration);
    this.effectiveTransformer = new SurfaceTransformer(this.effectiveCalibration);
    this.smoothedCorners = getCorners(this.baseCalibration).map((p) => ({ ...p })) as [
      Point2D,
      Point2D,
      Point2D,
      Point2D
    ];
  }

  /**
   * Captures a compact offline reference signature from the current video frame.
   * Prefers textured edge/border regions around the calibrated table quad so hands
   * playing inside the keys do not pollute tracking.
   */
  captureReference(
    video: HTMLVideoElement,
    mirror: boolean,
    calibration: SurfaceCalibration
  ): SurfaceReferenceSignature | null {
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return null;
    }

    this.setBaseCalibration(calibration, false);
    const meanLum = this.sampleGrayscaleFrame(video, mirror);
    const baseTransformer = new SurfaceTransformer(calibration);

    // Score candidate corners on a sparse grid
    const candidates: SurfaceFeaturePoint[] = [];
    const step = 6;
    for (let y = PATCH_RADIUS + 2; y < PROC_H - PATCH_RADIUS - 2; y += step) {
      for (let x = PATCH_RADIUS + 2; x < PROC_W - PATCH_RADIUS - 2; x += step) {
        const normX = x / PROC_W;
        const normY = y / PROC_H;

        // Avoid the very center where hands spend most of their time;
        // prefer table perimeter / surrounding desk area.
        const kb = baseTransformer.cameraToKeyboard({ x: normX, y: normY });
        if (kb && kb.x > 0.16 && kb.x < 0.84 && kb.y > 0.18 && kb.y < 0.88) {
          continue;
        }

        const strength = this.computeCornerStrength(x, y);
        if (strength < 160) continue;

        candidates.push({
          x: normX,
          y: normY,
          patch: this.extractPatch(x, y),
          strength
        });
      }
    }

    // Sort strongest first and enforce spatial separation
    candidates.sort((a, b) => b.strength - a.strength);
    const selected: SurfaceFeaturePoint[] = [];
    const minDist = 0.085;
    for (const cand of candidates) {
      if (selected.length >= MAX_FEATURES) break;
      const tooClose = selected.some((s) => Math.hypot(s.x - cand.x, s.y - cand.y) < minDist);
      if (!tooClose) selected.push(cand);
    }

    const sig: SurfaceReferenceSignature = {
      frameWidth: PROC_W,
      frameHeight: PROC_H,
      patchRadius: PATCH_RADIUS,
      meanLuminance: Math.round(meanLum),
      features: selected,
      capturedAt: new Date().toISOString()
    };

    this.reference = sig;
    this.consecutiveWeakFrames = 0;

    const featureless = selected.length < MIN_INLIERS_COMPENSATED;
    const lightingWarn = meanLum < LOW_LIGHT_THRESHOLD || meanLum > HIGH_LIGHT_THRESHOLD;
    this.status = {
      state: featureless ? 'UNTRACKED' : 'LOCKED',
      confidence: featureless ? 0.5 : 0.96,
      inliers: selected.length,
      totalFeatures: selected.length,
      shiftMagnitude: 0,
      meanLuminance: Math.round(meanLum),
      lightingWarning: lightingWarn,
      featurelessWarning: featureless,
      canTriggerNotes: true,
      message: lightingWarn
        ? 'Lighting insufficient — add even room light'
        : featureless
          ? 'Surface is low-texture — saved geometry only'
          : `Surface locked (${selected.length} features)`
    };

    return sig;
  }

  /**
   * Evaluates live camera motion relative to the saved reference signature.
   * Returns whether tracking state changed into a non-playable state so caller
   * can release held notes immediately.
   */
  update(video: HTMLVideoElement, mirror: boolean, nowMs: number): SurfaceTrackingStatus {
    if (!this.reference || this.reference.features.length < MIN_INLIERS_COMPENSATED) {
      return this.status;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return this.status;
    }
    if (nowMs - this.lastTrackMs < TRACK_INTERVAL_MS) {
      return this.status;
    }
    this.lastTrackMs = nowMs;

    const meanLum = this.sampleGrayscaleFrame(video, mirror);
    const lightingWarning = meanLum < LOW_LIGHT_THRESHOLD || meanLum > HIGH_LIGHT_THRESHOLD;
    const features = this.reference.features;
    const matches: MatchedPoint[] = [];

    for (const f of features) {
      const refPx = Math.round(f.x * PROC_W);
      const refPy = Math.round(f.y * PROC_H);
      const match = this.findBestPatchMatch(f.patch, refPx, refPy, MAX_SEARCH_RADIUS);
      if (match && match.score >= MIN_NCC_SCORE) {
        matches.push({
          ref: { x: f.x, y: f.y },
          cur: { x: match.x / PROC_W, y: match.y / PROC_H },
          score: match.score
        });
      }
    }

    const fit = estimateRobustSimilarity(matches);
    if (!fit || fit.inliers < MIN_INLIERS_COMPENSATED) {
      this.consecutiveWeakFrames++;
      if (this.consecutiveWeakFrames <= MAX_LOST_HOLD_FRAMES) {
        this.status = {
          state: 'REACQUIRING',
          confidence: clamp(matches.length / Math.max(1, features.length) * 0.6, 0, 0.55),
          inliers: fit?.inliers ?? 0,
          totalFeatures: features.length,
          shiftMagnitude: this.status.shiftMagnitude,
          meanLuminance: Math.round(meanLum),
          lightingWarning,
          featurelessWarning: false,
          canTriggerNotes: false,
          message: lightingWarning
            ? 'Lighting too dim — notes paused'
            : 'Reacquiring surface — hold still'
        };
      } else {
        this.status = {
          state: 'LOST',
          confidence: 0,
          inliers: fit?.inliers ?? 0,
          totalFeatures: features.length,
          shiftMagnitude: this.status.shiftMagnitude,
          meanLuminance: Math.round(meanLum),
          lightingWarning,
          featurelessWarning: false,
          canTriggerNotes: false,
          message: 'Surface moved too far — reposition or recalibrate'
        };
      }
      return this.status;
    }

    // Reject extreme scale or rotation jumps that indicate false matches
    if (fit.scale < 0.72 || fit.scale > 1.38 || Math.abs(fit.angleRad) > 0.42) {
      this.consecutiveWeakFrames++;
      this.status = {
        state: 'LOST',
        confidence: 0.1,
        inliers: fit.inliers,
        totalFeatures: features.length,
        shiftMagnitude: fit.shiftMagnitude,
        meanLuminance: Math.round(meanLum),
        lightingWarning,
        featurelessWarning: false,
        canTriggerNotes: false,
        message: 'Camera angle changed significantly — recalibrate'
      };
      return this.status;
    }

    this.consecutiveWeakFrames = 0;

    // Warp base calibration corners by the robust similarity transform
    const baseCorners = getCorners(this.baseCalibration);
    const alpha = fit.shiftMagnitude < 0.004 ? 0.18 : 0.36; // Gentle smoothing when steady, faster when moving
    const nextCorners = baseCorners.map((c, idx) => {
      const warped = applySimilarity(c, fit);
      const prev = this.smoothedCorners[idx];
      const sx = prev.x + (warped.x - prev.x) * alpha;
      const sy = prev.y + (warped.y - prev.y) * alpha;
      return { x: clamp(sx, -0.05, 1.05), y: clamp(sy, -0.05, 1.05) };
    }) as [Point2D, Point2D, Point2D, Point2D];

    const candidateCal: SurfaceCalibration = {
      topLeft: nextCorners[0],
      topRight: nextCorners[1],
      bottomRight: nextCorners[2],
      bottomLeft: nextCorners[3],
      offsetX: this.baseCalibration.offsetX,
      offsetY: this.baseCalibration.offsetY,
      scaleX: this.baseCalibration.scaleX,
      scaleY: this.baseCalibration.scaleY
    };

    const candidateTransformer = new SurfaceTransformer(candidateCal);
    if (!candidateTransformer.quality.isValid) {
      this.status = {
        state: 'LOST',
        confidence: 0,
        inliers: fit.inliers,
        totalFeatures: features.length,
        shiftMagnitude: fit.shiftMagnitude,
        meanLuminance: Math.round(meanLum),
        lightingWarning,
        featurelessWarning: false,
        canTriggerNotes: false,
        message: 'Invalid tracked geometry — recalibrate'
      };
      return this.status;
    }

    this.smoothedCorners = nextCorners;
    this.effectiveCalibration = candidateCal;
    this.effectiveTransformer = candidateTransformer;

    const inlierRatio = fit.inliers / Math.max(1, features.length);
    const confidence = clamp(inlierRatio * 0.65 + fit.avgScore * 0.35, 0, 1);
    const compensated = fit.shiftMagnitude > 0.008 || Math.abs(fit.angleRad) > 0.02;
    const isStrong = fit.inliers >= MIN_INLIERS_LOCKED && confidence >= 0.48;

    this.status = {
      state: isStrong ? (compensated ? 'COMPENSATED' : 'LOCKED') : 'REACQUIRING',
      confidence,
      inliers: fit.inliers,
      totalFeatures: features.length,
      shiftMagnitude: fit.shiftMagnitude,
      meanLuminance: Math.round(meanLum),
      lightingWarning,
      featurelessWarning: false,
      canTriggerNotes: isStrong,
      message: isStrong
        ? compensated
          ? 'Camera shift compensated'
          : 'Surface locked'
        : 'Low tracking confidence — hold phone steady'
    };

    return this.status;
  }

  private sampleGrayscaleFrame(video: HTMLVideoElement, mirror: boolean): number {
    const ctx = this.ctx;
    ctx.save();
    if (mirror) {
      ctx.translate(PROC_W, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, PROC_W, PROC_H);
    ctx.restore();

    const data = ctx.getImageData(0, 0, PROC_W, PROC_H).data;
    let sum = 0;
    for (let i = 0, p = 0; i < this.grayBuf.length; i++, p += 4) {
      const lum = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
      this.grayBuf[i] = lum;
      sum += lum;
    }
    return sum / this.grayBuf.length;
  }

  private computeCornerStrength(cx: number, cy: number): number {
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const gx = this.grayBuf[y * PROC_W + (x + 1)] - this.grayBuf[y * PROC_W + (x - 1)];
        const gy = this.grayBuf[(y + 1) * PROC_W + x] - this.grayBuf[(y - 1) * PROC_W + x];
        sxx += gx * gx;
        syy += gy * gy;
        sxy += gx * gy;
      }
    }
    // Harris-inspired minimum eigenvalue approximation
    const trace = sxx + syy;
    const det = sxx * syy - sxy * sxy;
    const disc = Math.sqrt(Math.max(0, trace * trace - 4 * det));
    return (trace - disc) * 0.5;
  }

  private extractPatch(cx: number, cy: number): number[] {
    const out: number[] = [];
    for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy++) {
      for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx++) {
        out.push(this.grayBuf[(cy + dy) * PROC_W + (cx + dx)]);
      }
    }
    return out;
  }

  private findBestPatchMatch(
    refPatch: readonly number[],
    refX: number,
    refY: number,
    radius: number
  ): { x: number; y: number; score: number } | null {
    const len = refPatch.length;
    let refMean = 0;
    for (let i = 0; i < len; i++) refMean += refPatch[i];
    refMean /= len;

    let refVar = 0;
    for (let i = 0; i < len; i++) {
      const d = refPatch[i] - refMean;
      refVar += d * d;
    }
    if (refVar < 80) return null;

    const minX = Math.max(PATCH_RADIUS, refX - radius);
    const maxX = Math.min(PROC_W - PATCH_RADIUS - 1, refX + radius);
    const minY = Math.max(PATCH_RADIUS, refY - radius);
    const maxY = Math.min(PROC_H - PATCH_RADIUS - 1, refY + radius);

    // Coarse-to-fine: step 2 search first, then refine ±1
    let bestScore = -1;
    let bestX = refX;
    let bestY = refY;

    const evalAt = (cx: number, cy: number): number => {
      let curMean = 0;
      for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy++) {
        const row = (cy + dy) * PROC_W;
        for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx++) {
          curMean += this.grayBuf[row + cx + dx];
        }
      }
      curMean /= len;

      let num = 0;
      let curVar = 0;
      let idx = 0;
      for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy++) {
        const row = (cy + dy) * PROC_W;
        for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx++) {
          const cd = this.grayBuf[row + cx + dx] - curMean;
          const rd = refPatch[idx++] - refMean;
          num += rd * cd;
          curVar += cd * cd;
        }
      }
      const denom = Math.sqrt(refVar * curVar);
      return denom > 1e-6 ? num / denom : -1;
    };

    for (let y = minY; y <= maxY; y += 2) {
      for (let x = minX; x <= maxX; x += 2) {
        const s = evalAt(x, y);
        if (s > bestScore) {
          bestScore = s;
          bestX = x;
          bestY = y;
        }
      }
    }

    const rMinX = Math.max(PATCH_RADIUS, bestX - 2);
    const rMaxX = Math.min(PROC_W - PATCH_RADIUS - 1, bestX + 2);
    const rMinY = Math.max(PATCH_RADIUS, bestY - 2);
    const rMaxY = Math.min(PROC_H - PATCH_RADIUS - 1, bestY + 2);
    for (let y = rMinY; y <= rMaxY; y++) {
      for (let x = rMinX; x <= rMaxX; x++) {
        const s = evalAt(x, y);
        if (s > bestScore) {
          bestScore = s;
          bestX = x;
          bestY = y;
        }
      }
    }

    return bestScore >= MIN_NCC_SCORE ? { x: bestX, y: bestY, score: bestScore } : null;
  }
}

interface SimilarityFit {
  a: number; // scale * cos(theta)
  b: number; // scale * sin(theta)
  tx: number;
  ty: number;
  scale: number;
  angleRad: number;
  inliers: number;
  avgScore: number;
  shiftMagnitude: number;
}

function applySimilarity(p: Point2D, fit: SimilarityFit): Point2D {
  return {
    x: fit.a * p.x - fit.b * p.y + fit.tx,
    y: fit.b * p.x + fit.a * p.y + fit.ty
  };
}

/**
 * Deterministic RANSAC-style 2-point similarity estimator with inlier consensus.
 * 2-point similarity handles camera pan (translation), tilt/zoom (scale), and
 * roll (rotation) robustly with far fewer outliers than unconstrained 4-point DLT.
 */
function estimateRobustSimilarity(matches: readonly MatchedPoint[]): SimilarityFit | null {
  if (matches.length < MIN_INLIERS_COMPENSATED) return null;

  const inlierThresh = 0.028;
  let best: SimilarityFit | null = null;

  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      const m1 = matches[i];
      const m2 = matches[j];
      const drx = m2.ref.x - m1.ref.x;
      const dry = m2.ref.y - m1.ref.y;
      const refDistSq = drx * drx + dry * dry;
      if (refDistSq < 0.01) continue;

      const dcx = m2.cur.x - m1.cur.x;
      const dcy = m2.cur.y - m1.cur.y;

      const a = (dcx * drx + dcy * dry) / refDistSq;
      const b = (dcy * drx - dcx * dry) / refDistSq;
      const tx = m1.cur.x - (a * m1.ref.x - b * m1.ref.y);
      const ty = m1.cur.y - (b * m1.ref.x + a * m1.ref.y);
      const scale = Math.hypot(a, b);
      if (scale < 0.6 || scale > 1.6) continue;

      const temp: SimilarityFit = {
        a,
        b,
        tx,
        ty,
        scale,
        angleRad: Math.atan2(b, a),
        inliers: 0,
        avgScore: 0,
        shiftMagnitude: Math.hypot(tx, ty)
      };

      let inliers = 0;
      let scoreSum = 0;
      for (const m of matches) {
        const pred = applySimilarity(m.ref, temp);
        const err = Math.hypot(pred.x - m.cur.x, pred.y - m.cur.y);
        if (err <= inlierThresh) {
          inliers++;
          scoreSum += m.score;
        }
      }

      if (
        !best ||
        inliers > best.inliers ||
        (inliers === best.inliers && scoreSum > best.avgScore * best.inliers)
      ) {
        best = {
          ...temp,
          inliers,
          avgScore: inliers > 0 ? scoreSum / inliers : 0
        };
      }
    }
  }

  return best;
}
