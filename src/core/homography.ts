import { type Point2D, isInsideUnitSquare } from './models';

/**
 * Authoritative Coordinate-Space Pipeline for TouchToneWeb
 * --------------------------------------------------------------------------
 * 1. Camera sensor coordinates   -> raw <video> pixels [0..videoWidth, 0..videoHeight]
 * 2. Rotated/mirrored frame      -> normalized [0..1]x[0..1] after optional horizontal mirror
 * 3. Camera preview coordinates  -> CSS pixels via computeCoverRect() (object-fit: cover)
 * 4. Tracked surface coordinates -> base calibrated corners warped by live tracking homography H_track
 * 5. Calibrated keyboard coords  -> [0..1]x[0..1] after applying (offsetX, offsetY, scaleX, scaleY)
 * 6. Display coordinates         -> canvas CSS pixels via normToCanvas() / canvasToNorm()
 * 7. Fingertip coordinates       -> normalized frame landmarks mapped through the exact same SurfaceTransformer
 *
 * Single source of truth: SurfaceTransformer owns both forward (camera -> keyboard)
 * and inverse (keyboard -> camera) transforms for rendering, touch play, and fingertip play.
 */

export class HomographyMatrix {
  private readonly m: Float64Array;

  private constructor(m: Float64Array) {
    this.m = m;
  }

  static identity(): HomographyMatrix {
    return new HomographyMatrix(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
  }

  static fromArray(arr: readonly number[]): HomographyMatrix | null {
    if (arr.length !== 9) return null;
    if (arr.some((v) => !Number.isFinite(v))) return null;
    return new HomographyMatrix(new Float64Array(arr));
  }

  transform(point: Point2D): Point2D {
    const x = point.x;
    const y = point.y;
    const w = this.m[6] * x + this.m[7] * y + this.m[8];
    if (Math.abs(w) < 1e-12) return { x: -1, y: -1 };
    return {
      x: (this.m[0] * x + this.m[1] * y + this.m[2]) / w,
      y: (this.m[3] * x + this.m[4] * y + this.m[5]) / w
    };
  }

  multiply(other: HomographyMatrix): HomographyMatrix {
    const a = this.m;
    const b = other.m;
    const out = new Float64Array(9);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        out[r * 3 + c] =
          a[r * 3 + 0] * b[0 * 3 + c] +
          a[r * 3 + 1] * b[1 * 3 + c] +
          a[r * 3 + 2] * b[2 * 3 + c];
      }
    }
    const scale = Math.abs(out[8]) > 1e-12 ? out[8] : 1;
    for (let i = 0; i < 9; i++) out[i] /= scale;
    return new HomographyMatrix(out);
  }

  inverse(): HomographyMatrix | null {
    const m = this.m;
    const a = m[0], b = m[1], c = m[2];
    const d = m[3], e = m[4], f = m[5];
    const g = m[6], h = m[7], i = m[8];

    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const D = -(b * i - c * h);
    const E = a * i - c * g;
    const F = -(a * h - b * g);
    const G = b * f - c * e;
    const H = -(a * f - c * d);
    const I = a * e - b * d;

    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-12) return null;

    const invDet = 1 / det;
    const out = new Float64Array([
      A * invDet, D * invDet, G * invDet,
      B * invDet, E * invDet, H * invDet,
      C * invDet, F * invDet, I * invDet
    ]);
    return new HomographyMatrix(out);
  }

  toArray(): number[] {
    return Array.from(this.m);
  }

  static compute(source: readonly Point2D[], dest: readonly Point2D[]): HomographyMatrix | null {
    if (source.length !== 4 || dest.length !== 4) return null;

    const a: Float64Array[] = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = source[i];
      const { x: u, y: v } = dest[i];

      const r0 = new Float64Array(9);
      r0[0] = x;
      r0[1] = y;
      r0[2] = 1;
      r0[6] = -u * x;
      r0[7] = -u * y;
      r0[8] = u;
      a.push(r0);

      const r1 = new Float64Array(9);
      r1[3] = x;
      r1[4] = y;
      r1[5] = 1;
      r1[6] = -v * x;
      r1[7] = -v * y;
      r1[8] = v;
      a.push(r1);
    }

    const sol = solveGaussian8x8(a);
    if (!sol) return null;

    return new HomographyMatrix(
      new Float64Array([sol[0], sol[1], sol[2], sol[3], sol[4], sol[5], sol[6], sol[7], 1.0])
    );
  }
}

function solveGaussian8x8(matrix: Float64Array[]): Float64Array | null {
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(matrix[col][col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(matrix[row][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-10) return null;

    if (pivotRow !== col) {
      const tmp = matrix[col];
      matrix[col] = matrix[pivotRow];
      matrix[pivotRow] = tmp;
    }

    const pivot = matrix[col][col];
    for (let j = col; j <= n; j++) {
      matrix[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row !== col) {
        const factor = matrix[row][col];
        for (let j = col; j <= n; j++) {
          matrix[row][j] -= factor * matrix[col][j];
        }
      }
    }
  }

  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = matrix[i][n];
  return out;
}

export interface SurfaceCalibration {
  topLeft: Point2D;
  topRight: Point2D;
  bottomRight: Point2D;
  bottomLeft: Point2D;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
}

/**
 * Full-surface camera calibration default: maximizes usable playing area
 * across landscape frames while keeping a small edge margin for hand tracking.
 */
export const DEFAULT_CALIBRATION: SurfaceCalibration = {
  topLeft: { x: 0.05, y: 0.28 },
  topRight: { x: 0.95, y: 0.28 },
  bottomRight: { x: 0.99, y: 0.94 },
  bottomLeft: { x: 0.01, y: 0.94 },
  offsetX: 0,
  offsetY: 0,
  scaleX: 1,
  scaleY: 1
};

/**
 * Full-screen dedicated digital piano layout for Touch-Only Mode.
 * Preserves accurate key proportions across aspect ratios without distortion.
 */
export const FULL_SURFACE_CALIBRATION: SurfaceCalibration = {
  topLeft: { x: 0.01, y: 0.14 },
  topRight: { x: 0.99, y: 0.14 },
  bottomRight: { x: 0.99, y: 0.97 },
  bottomLeft: { x: 0.01, y: 0.97 },
  offsetX: 0,
  offsetY: 0,
  scaleX: 1,
  scaleY: 1
};

/**
 * Computes an adaptive full-surface rectangle that keeps piano keys large,
 * fills nearly the entire usable viewport, and avoids unnatural stretching.
 */
export function computeFullSurfaceCalibration(
  viewportWidth: number,
  viewportHeight: number,
  octaveCount: number,
  topMarginPx = 56,
  bottomMarginPx = 56,
  sideMarginPx = 8
): SurfaceCalibration {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    return { ...FULL_SURFACE_CALIBRATION };
  }

  const usableW = Math.max(100, viewportWidth - sideMarginPx * 2);
  const usableH = Math.max(120, viewportHeight - topMarginPx - bottomMarginPx);
  const totalWhiteKeys = Math.max(7, octaveCount * 7);

  // Real piano white key aspect ratio (height / width) is ~5.5:1;
  // for comfortable screen play we allow a natural range of 2.6:1 to 5.4:1.
  const maxKeyH = (usableW / totalWhiteKeys) * 5.2;
  const minKeyH = (usableW / totalWhiteKeys) * 2.2;

  let kbW = usableW;
  let kbH = usableH;

  if (kbH > maxKeyH) {
    kbH = Math.max(minKeyH, maxKeyH);
  }

  // Keep width full unless keys would be extremely narrow/tall
  const left = (sideMarginPx + (usableW - kbW) / 2) / viewportWidth;
  const right = (sideMarginPx + (usableW + kbW) / 2) / viewportWidth;
  const top = (topMarginPx + (usableH - kbH) / 2) / viewportHeight;
  const bottom = (topMarginPx + (usableH + kbH) / 2) / viewportHeight;

  return {
    topLeft: { x: Math.max(0.005, left), y: Math.max(0.05, top) },
    topRight: { x: Math.min(0.995, right), y: Math.max(0.05, top) },
    bottomRight: { x: Math.min(0.995, right), y: Math.min(0.99, bottom) },
    bottomLeft: { x: Math.max(0.005, left), y: Math.min(0.99, bottom) },
    offsetX: 0,
    offsetY: 0,
    scaleX: 1,
    scaleY: 1
  };
}

export interface CalibrationQuality {
  isValid: boolean;
  isConvex: boolean;
  normalizedArea: number;
  score: number; // 0..1 overall confidence
  message: string;
}

const UNIT_RECT: readonly Point2D[] = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 }
];

export function getCorners(cal: SurfaceCalibration): [Point2D, Point2D, Point2D, Point2D] {
  return [cal.topLeft, cal.topRight, cal.bottomRight, cal.bottomLeft];
}

export function cloneCalibration(cal: SurfaceCalibration): SurfaceCalibration {
  return {
    topLeft: { ...cal.topLeft },
    topRight: { ...cal.topRight },
    bottomRight: { ...cal.bottomRight },
    bottomLeft: { ...cal.bottomLeft },
    offsetX: cal.offsetX,
    offsetY: cal.offsetY,
    scaleX: cal.scaleX,
    scaleY: cal.scaleY
  };
}

export class SurfaceTransformer {
  readonly calibration: SurfaceCalibration;
  readonly quality: CalibrationQuality;
  private readonly cameraToSurface: HomographyMatrix | null;
  private readonly surfaceToCamera: HomographyMatrix | null;

  constructor(calibration: SurfaceCalibration) {
    this.calibration = calibration;
    const corners = getCorners(calibration);
    this.cameraToSurface = HomographyMatrix.compute(corners, UNIT_RECT);
    this.surfaceToCamera = HomographyMatrix.compute(UNIT_RECT, corners);
    this.quality = evaluateCalibrationQuality(calibration);
  }

  getCameraToSurfaceMatrix(): number[] | null {
    return this.cameraToSurface ? this.cameraToSurface.toArray() : null;
  }

  cameraToKeyboard(cameraPoint: Point2D): Point2D | null {
    if (!this.cameraToSurface) return null;
    const surface = this.cameraToSurface.transform(cameraPoint);
    const sx = Math.max(0.25, this.calibration.scaleX);
    const sy = Math.max(0.25, this.calibration.scaleY);
    return {
      x: (surface.x - this.calibration.offsetX) / sx,
      y: (surface.y - this.calibration.offsetY) / sy
    };
  }

  keyboardToCamera(keyboardPoint: Point2D): Point2D | null {
    if (!this.surfaceToCamera) return null;
    const surfaceX = this.calibration.offsetX + keyboardPoint.x * this.calibration.scaleX;
    const surfaceY = this.calibration.offsetY + keyboardPoint.y * this.calibration.scaleY;
    return this.surfaceToCamera.transform({ x: surfaceX, y: surfaceY });
  }

  isInsideKeyboard(cameraPoint: Point2D): boolean {
    const kb = this.cameraToKeyboard(cameraPoint);
    return kb !== null && isInsideUnitSquare(kb);
  }
}

export function evaluateCalibrationQuality(cal: SurfaceCalibration): CalibrationQuality {
  const pts = getCorners(cal);
  const area = Math.abs(polygonSignedArea(pts));
  const convex = isConvexQuad(pts);

  if (!convex) {
    return {
      isValid: false,
      isConvex: false,
      normalizedArea: area,
      score: 0,
      message: 'Corners must form a non-overlapping quad ordered clockwise.'
    };
  }
  if (area < 0.04) {
    return {
      isValid: false,
      isConvex: true,
      normalizedArea: area,
      score: 0.15,
      message: 'Playing area is too small. Spread the corners wider.'
    };
  }
  if (area < 0.12) {
    return {
      isValid: true,
      isConvex: true,
      normalizedArea: area,
      score: 0.6,
      message: 'Usable area is small — move phone slightly closer for bigger keys.'
    };
  }
  if (area > 0.94) {
    return {
      isValid: true,
      isConvex: true,
      normalizedArea: area,
      score: 0.85,
      message: 'Full surface active — great for playing.'
    };
  }
  return {
    isValid: true,
    isConvex: true,
    normalizedArea: area,
    score: Math.min(1, 0.72 + Math.min(0.28, area * 0.35)),
    message: 'Surface calibration looks great.'
  };
}

function polygonSignedArea(pts: readonly Point2D[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    sum += p1.x * p2.y - p2.x * p1.y;
  }
  return sum * 0.5;
}

function isConvexQuad(pts: readonly Point2D[]): boolean {
  if (pts.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) > 1e-6) {
      const currentSign = cross > 0 ? 1 : -1;
      if (sign === 0) {
        sign = currentSign;
      } else if (sign !== currentSign) {
        return false;
      }
    }
  }
  return sign !== 0;
}
