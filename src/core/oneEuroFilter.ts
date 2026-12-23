/**
 * Low-latency adaptive low-pass filter (One-Euro Filter: Casiez, Roussel, Vogel — CHI 2012).
 * Pattern referenced from MIT-licensed Mr-vero/inKey (OneEuroFilter.kt).
 *
 * Smooths fingertip jitter while hovering slowly (low cutoff near minCutoff) and
 * minimizes lag during rapid piano strikes (cutoff increases proportionally with beta * |dx/dt|).
 */
export class OneEuroFilter {
  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;

  private prevX = 0;
  private prevDx = 0;
  private initialized = false;

  constructor(minCutoff = 1.6, beta = 0.08, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  filter(value: number, dtSec: number): number {
    if (!this.initialized || dtSec <= 1e-6) {
      this.prevX = value;
      this.prevDx = 0;
      this.initialized = true;
      return value;
    }

    const dx = (value - this.prevX) / dtSec;
    const aD = smoothingFactor(dtSec, this.dCutoff);
    const edx = exponentialSmoothing(aD, dx, this.prevDx);

    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    const a = smoothingFactor(dtSec, cutoff);
    const filtered = exponentialSmoothing(a, value, this.prevX);

    this.prevX = filtered;
    this.prevDx = edx;
    return filtered;
  }

  reset(initialValue?: number): void {
    if (initialValue !== undefined) {
      this.prevX = initialValue;
      this.prevDx = 0;
      this.initialized = true;
    } else {
      this.prevX = 0;
      this.prevDx = 0;
      this.initialized = false;
    }
  }
}

function smoothingFactor(dtSec: number, cutoffHz: number): number {
  const r = 2 * Math.PI * cutoffHz * dtSec;
  return r / (r + 1);
}

function exponentialSmoothing(alpha: number, current: number, previous: number): number {
  return alpha * current + (1 - alpha) * previous;
}
