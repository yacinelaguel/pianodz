import { type Point2D } from '../core/models';
import { SurfaceTransformer, getCorners } from '../core/homography';
import { PianoKeyboard, type PianoKey } from '../core/pianoKeyboard';
import { type ContactState, type FingerContactStatus } from '../core/contactDetection';
import { type DetectedHand } from '../core/fingertipTracker';

export const HAND_CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

export const CONTACT_STATE_COLORS: Record<ContactState, string> = {
  IDLE: '#94a3b8',
  APPROACHING: '#f59e0b',
  CONTACT_CANDIDATE: '#38bdf8',
  PRESSED: '#22c55e',
  RELEASING: '#a78bfa',
  LOST_TRACKING: '#ef4444'
};

export const CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'] as const;

export interface RenderOptions {
  transformer: SurfaceTransformer;
  keyboard: PianoKeyboard;
  activeNotes: ReadonlySet<number>;
  hands: readonly DetectedHand[];
  fingerStatuses: readonly FingerContactStatus[];
  isCalibrating: boolean;
  draggingCornerIndex: number | null;
  showLabels: boolean;
  showSkeleton: boolean;
  hasCamera: boolean;
}

export interface VideoViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Computes the rendered image rectangle when using object-fit: cover,
 * ensuring normalized camera landmarks align exactly over the visible video pixels.
 */
export function computeCoverRect(
  canvasWidth: number,
  canvasHeight: number,
  mediaWidth: number,
  mediaHeight: number
): VideoViewportRect {
  if (mediaWidth <= 0 || mediaHeight <= 0) {
    return { x: 0, y: 0, width: canvasWidth, height: canvasHeight };
  }
  const canvasRatio = canvasWidth / canvasHeight;
  const mediaRatio = mediaWidth / mediaHeight;
  if (mediaRatio > canvasRatio) {
    const height = canvasHeight;
    const width = height * mediaRatio;
    return { x: (canvasWidth - width) / 2, y: 0, width, height };
  }
  const width = canvasWidth;
  const height = width / mediaRatio;
  return { x: 0, y: (canvasHeight - height) / 2, width, height };
}

export function normToCanvas(p: Point2D, rect: VideoViewportRect): Point2D {
  return {
    x: rect.x + p.x * rect.width,
    y: rect.y + p.y * rect.height
  };
}

export function canvasToNorm(x: number, y: number, rect: VideoViewportRect): Point2D {
  return {
    x: (x - rect.x) / rect.width,
    y: (y - rect.y) / rect.height
  };
}

export class OverlayRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private cssWidth = 0;
  private cssHeight = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
  }

  resize(): { width: number; height: number } {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (width !== this.cssWidth || height !== this.cssHeight) {
      this.cssWidth = width;
      this.cssHeight = height;
      this.canvas.width = Math.max(1, Math.round(width * dpr));
      this.canvas.height = Math.max(1, Math.round(height * dpr));
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width, height };
  }

  render(opts: RenderOptions, rect: VideoViewportRect): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);

    if (!opts.hasCamera) {
      const grad = ctx.createLinearGradient(0, 0, 0, this.cssHeight);
      grad.addColorStop(0, '#0f172a');
      grad.addColorStop(1, '#05070b');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
    }

    // 1. Perspective-warped piano keys
    this.drawPerspectiveKeyboard(opts, rect);

    // 2. Calibrated quad outline & handles (always subtle border in play mode, bright handles in calibrate mode)
    this.drawCalibrationQuad(opts, rect);

    // 3. Hand skeleton & 6-state fingertip markers
    if (opts.showSkeleton && opts.hands.length > 0) {
      this.drawHandSkeletons(opts.hands, rect);
    }
    if (opts.fingerStatuses.length > 0) {
      this.drawFingerMarkers(opts.fingerStatuses, rect);
    }
  }

  private drawPerspectiveKeyboard(opts: RenderOptions, rect: VideoViewportRect): void {
    const { transformer, keyboard, activeNotes, showLabels, hasCamera } = opts;
    const whiteAlpha = hasCamera ? 0.80 : 0.96;
    const blackAlpha = hasCamera ? 0.90 : 0.98;

    // White keys first
    for (const key of keyboard.whiteKeys) {
      const isActive = activeNotes.has(key.midiNote);
      const quad = this.projectKeyQuad(key, transformer, rect);
      if (!quad) continue;

      this.traceQuad(quad);
      if (isActive) {
        this.ctx.fillStyle = 'rgba(56, 189, 248, 0.92)';
      } else {
        this.ctx.fillStyle = `rgba(248, 250, 252, ${whiteAlpha})`;
      }
      this.ctx.fill();

      this.ctx.lineWidth = isActive ? 2.2 : 1.1;
      this.ctx.strokeStyle = isActive ? '#e0f2fe' : 'rgba(15, 23, 42, 0.45)';
      this.ctx.stroke();

      if (showLabels) {
        const labelPos = transformer.keyboardToCamera({
          x: (key.left + key.right) * 0.5,
          y: 0.86
        });
        if (labelPos) {
          const p = normToCanvas(labelPos, rect);
          this.ctx.font = `600 ${Math.max(10, Math.round(rect.width * 0.015))}px system-ui, -apple-system, sans-serif`;
          this.ctx.textAlign = 'center';
          this.ctx.textBaseline = 'middle';
          this.ctx.fillStyle = isActive ? '#051923' : key.noteName === 'C' ? '#0284c7' : '#334155';
          this.ctx.fillText(key.noteName === 'C' ? key.label : key.noteName, p.x, p.y);
        }
      }
    }

    // Black keys on top (z-order priority)
    for (const key of keyboard.blackKeys) {
      const isActive = activeNotes.has(key.midiNote);
      const quad = this.projectKeyQuad(key, transformer, rect);
      if (!quad) continue;

      this.traceQuad(quad);
      if (isActive) {
        this.ctx.fillStyle = 'rgba(34, 197, 94, 0.96)';
      } else {
        this.ctx.fillStyle = `rgba(15, 23, 42, ${blackAlpha})`;
      }
      this.ctx.fill();

      this.ctx.lineWidth = isActive ? 2 : 1;
      this.ctx.strokeStyle = isActive ? '#dcfce7' : 'rgba(255, 255, 255, 0.16)';
      this.ctx.stroke();
    }
  }

  private drawCalibrationQuad(opts: RenderOptions, rect: VideoViewportRect): void {
    const corners = getCorners(opts.transformer.calibration).map((c) => normToCanvas(c, rect));
    const quality = opts.transformer.quality;
    const ctx = this.ctx;

    ctx.save();
    this.traceQuad(corners);
    ctx.lineWidth = opts.isCalibrating ? 2.8 : 1.5;
    ctx.strokeStyle = opts.isCalibrating
      ? quality.isValid
        ? '#38bdf8'
        : '#ef4444'
      : 'rgba(56, 189, 248, 0.45)';
    if (opts.isCalibrating) ctx.setLineDash([8, 6]);
    ctx.stroke();
    ctx.restore();

    if (!opts.isCalibrating) return;

    // Subtle shaded guide outside active surface
    corners.forEach((p, idx) => {
      const isDragging = opts.draggingCornerIndex === idx;
      const radius = isDragging ? 24 : 19;

      ctx.beginPath();
      ctx.arc(p.x, p.y, radius + 6, 0, Math.PI * 2);
      ctx.fillStyle = isDragging ? 'rgba(56, 189, 248, 0.28)' : 'rgba(15, 23, 42, 0.42)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = quality.isValid ? '#0ea5e9' : '#ef4444';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      ctx.font = '700 12px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(CORNER_LABELS[idx], p.x, p.y);
    });
  }

  private drawHandSkeletons(hands: readonly DetectedHand[], rect: VideoViewportRect): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';

    for (const hand of hands) {
      const pts = hand.imageLandmarks;
      if (pts.length < 21) continue;
      for (const [a, b] of HAND_CONNECTIONS) {
        const pa = normToCanvas(pts[a], rect);
        const pb = normToCanvas(pts[b], rect);
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
        ctx.stroke();
      }
      for (let i = 0; i < pts.length; i++) {
        const p = normToCanvas(pts[i], rect);
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(248, 250, 252, 0.7)';
        ctx.fill();
      }

      // Draw crisp L / R hand badge near wrist landmark 0
      const wrist = normToCanvas(pts[0], rect);
      const badgeLabel = hand.side === 'LEFT' ? 'L' : 'R';
      ctx.beginPath();
      ctx.arc(wrist.x, wrist.y, 10, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = hand.side === 'LEFT' ? '#38bdf8' : '#22c55e';
      ctx.stroke();
      ctx.font = '700 10px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(badgeLabel, wrist.x, wrist.y + 0.5);
    }
    ctx.restore();
  }

  private drawFingerMarkers(
    statuses: readonly FingerContactStatus[],
    rect: VideoViewportRect
  ): void {
    const ctx = this.ctx;
    for (const status of statuses) {
      if (status.state === 'LOST_TRACKING') continue;
      const p = normToCanvas(status.cameraPosition, rect);
      const color = CONTACT_STATE_COLORS[status.state];
      const isPressed = status.state === 'PRESSED';
      const r = isPressed ? 11 : status.state === 'CONTACT_CANDIDATE' ? 8.5 : 6;

      if (isPressed) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 20, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(34, 197, 94, 0.25)';
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();
    }
  }

  private projectKeyQuad(
    key: PianoKey,
    transformer: SurfaceTransformer,
    rect: VideoViewportRect
  ): Point2D[] | null {
    const tl = transformer.keyboardToCamera({ x: key.left, y: key.top });
    const tr = transformer.keyboardToCamera({ x: key.right, y: key.top });
    const br = transformer.keyboardToCamera({ x: key.right, y: key.bottom });
    const bl = transformer.keyboardToCamera({ x: key.left, y: key.bottom });
    if (!tl || !tr || !br || !bl) return null;
    return [tl, tr, br, bl].map((p) => normToCanvas(p, rect));
  }

  private traceQuad(pts: readonly Point2D[]): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
  }
}
