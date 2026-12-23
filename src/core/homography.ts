import { type Point2D, isInsideUnitSquare } from './models';

/**
 * 3x3 projective homography matrix mapping between normalized camera coordinates [0..1]
 * and planar keyboard normalized coordinates [0..1].
 *
 * Uses closed-form 8x8 Direct Linear Transform (h33 = 1) via Gaussian elimination
 * with partial pivoting.
 */
export class HomographyMatrix {
  private readonly m: Float64Array;

  private constructor(m: Float64Array) {
    this.m = m;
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

export const DEFAULT_CALIBRATION: SurfaceCalibration = {
  topLeft: { x: 0.14, y: 0.44 },
  topRight: { x: 0.86, y: 0.44 },
  bottomRight: { x: 0.95, y: 0.86 },
  bottomLeft: { x: 0.05, y: 0.86 },
  offsetX: 0,
  offsetY: 0,
  scaleX: 1,
  scaleY: 1
};

export interface CalibrationQuality {
  isValid: boolean;
  isConvex: boolean;
  normalizedArea: number;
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
      message: 'Corners must form a non-overlapping quad ordered clockwise.'
    };
  }
  if (area < 0.04) {
    return {
      isValid: false,
      isConvex: true,
      normalizedArea: area,
      message: 'Playing area is too small. Spread the corners wider.'
    };
  }
  if (area > 0.92) {
    return {
      isValid: true,
      isConvex: true,
      normalizedArea: area,
      message: 'Good — leaving a small margin helps hand tracking at the edges.'
    };
  }
  return {
    isValid: true,
    isConvex: true,
    normalizedArea: area,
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
