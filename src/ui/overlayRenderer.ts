import {
  getFingerColor,
  getFingerShortLabel,
  type InteractionMode
} from '../core/interactionMode';
import { type Point2D } from '../core/models';
import { SurfaceTransformer, getCorners } from '../core/homography';
import { PianoKeyboard, type PianoKey } from '../core/pianoKeyboard';
import { type ContactState, type FingerContactStatus } from '../core/contactDetection';
import { type DetectedHand } from '../core/fingertipTracker';
import { type TrackingState } from '../vision/surfaceTracker';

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
  noteOwners: ReadonlyMap<number, readonly string[]>;
  interactionMode: InteractionMode;
  fixedFingerNotes: Record<string, number>;
  hands: readonly DetectedHand[];
  fingerStatuses: readonly FingerContactStatus[];
  ambiguousFingers: ReadonlySet<string>;
  fingerTargetMidi: ReadonlyMap<string, number>;
  isCalibrating: boolean;
  isLocked: boolean;
  trackingState: TrackingState;
  trackingConfidence: number;
  draggingCornerIndex: number | null;
  showLabels: boolean;
  showSkeleton: boolean;
  showDebugOverlay: boolean;
  hasCamera: boolean;
}

export interface VideoViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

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
      grad.addColorStop(0, '#070a10');
      grad.addColorStop(1, '#030508');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
    }

    // 1. Perspective-warped dedicated digital piano keys
    this.drawPerspectiveKeyboard(opts, rect);

    // 2. Fixed Finger Mode assigned key dots
    if (opts.interactionMode === 'FIXED_FINGER') {
      this.drawFixedFingerAssignments(opts, rect);
    }

    // 3. Guided Piano Mode / Debug View target highlights & finger-to-key tether lines
    if (opts.interactionMode === 'GUIDED_PIANO' || opts.showDebugOverlay) {
      this.drawFingerTethers(opts, rect);
    }

    // 4. Calibrated quad outline & handles
    this.drawCalibrationQuad(opts, rect);

    // 5. Hand skeleton & per-finger identity markers
    if (opts.showSkeleton && opts.hands.length > 0) {
      this.drawHandSkeletons(opts.hands, rect);
    }
    if (opts.fingerStatuses.length > 0) {
      this.drawFingerMarkers(opts, rect);
    }
  }

  private drawPerspectiveKeyboard(opts: RenderOptions, rect: VideoViewportRect): void {
    const {
      transformer,
      keyboard,
      activeNotes,
      noteOwners,
      interactionMode,
      showLabels,
      showDebugOverlay,
      hasCamera,
      trackingState
    } = opts;
    const ctx = this.ctx;
    const isDegraded = hasCamera && (trackingState === 'REACQUIRING' || trackingState === 'LOST');
    const whiteAlpha = isDegraded ? 0.56 : hasCamera ? 0.84 : 0.99;
    const blackAlpha = isDegraded ? 0.65 : hasCamera ? 0.93 : 1.0;

    // Build reverse target highlight lookup for Guided/Debug modes
    const targetedColor = new Map<number, string>();
    if (interactionMode === 'GUIDED_PIANO' || showDebugOverlay) {
      for (const [fingerKey, midi] of opts.fingerTargetMidi.entries()) {
        targetedColor.set(midi, getFingerColor(fingerKey));
      }
    }

    const railTL = transformer.keyboardToCamera({ x: 0, y: 0 });
    const railTR = transformer.keyboardToCamera({ x: 1, y: 0 });
    const railBR = transformer.keyboardToCamera({ x: 1, y: 0.032 });
    const railBL = transformer.keyboardToCamera({ x: 0, y: 0.032 });

    // White keys
    for (const key of keyboard.whiteKeys) {
      const isActive = activeNotes.has(key.midiNote);
      const owners = noteOwners.get(key.midiNote);
      const ownerColor =
        isActive && owners && owners.length > 0 ? getFingerColor(owners[0]) : null;
      const quad = this.projectKeyQuad(key, transformer, rect);
      if (!quad) continue;

      this.traceQuad(quad);
      if (isActive) {
        const g = ctx.createLinearGradient(quad[0].x, quad[0].y, quad[3].x, quad[3].y);
        if (ownerColor && (interactionMode === 'GUIDED_PIANO' || showDebugOverlay)) {
          g.addColorStop(0, ownerColor);
          g.addColorStop(1, 'rgba(14, 165, 233, 0.90)');
        } else {
          g.addColorStop(0, 'rgba(125, 211, 252, 0.96)');
          g.addColorStop(1, 'rgba(14, 165, 233, 0.92)');
        }
        ctx.fillStyle = g;
      } else {
        const g = ctx.createLinearGradient(quad[0].x, quad[0].y, quad[3].x, quad[3].y);
        g.addColorStop(0, `rgba(226, 232, 240, ${whiteAlpha})`);
        g.addColorStop(0.18, `rgba(248, 250, 252, ${whiteAlpha})`);
        g.addColorStop(0.88, `rgba(241, 245, 249, ${whiteAlpha})`);
        g.addColorStop(1, `rgba(203, 213, 225, ${whiteAlpha})`);
        ctx.fillStyle = g;
      }
      ctx.fill();

      const tColor = !isActive ? targetedColor.get(key.midiNote) : undefined;
      ctx.lineWidth = isActive ? 2.4 : tColor ? 2.2 : 1.1;
      ctx.strokeStyle = isActive ? '#e0f2fe' : tColor ?? 'rgba(15, 23, 42, 0.55)';
      ctx.stroke();

      if (showLabels) {
        const labelPos = transformer.keyboardToCamera({
          x: (key.left + key.right) * 0.5,
          y: 0.87
        });
        if (labelPos) {
          const p = normToCanvas(labelPos, rect);
          const fontSize = Math.max(
            10,
            Math.min(18, Math.round((rect.width / (keyboard.whiteKeys.length || 14)) * 0.3))
          );
          ctx.font = `${key.noteName === 'C' ? '700' : '600'} ${fontSize}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = isActive ? '#021520' : key.noteName === 'C' ? '#0284c7' : '#475569';
          ctx.fillText(key.noteName === 'C' ? key.label : key.noteName, p.x, p.y);
        }
      }

      if (isActive && owners && owners.length > 0 && (interactionMode !== 'SMART_PIANO' || showDebugOverlay)) {
        this.drawOwnerBadge(key, owners, transformer, rect, 0.72);
      }
    }

    // Black keys on top (strict z-order priority)
    for (const key of keyboard.blackKeys) {
      const isActive = activeNotes.has(key.midiNote);
      const owners = noteOwners.get(key.midiNote);
      const quad = this.projectKeyQuad(key, transformer, rect);
      if (!quad) continue;

      this.traceQuad(quad);
      if (isActive) {
        const g = ctx.createLinearGradient(quad[0].x, quad[0].y, quad[3].x, quad[3].y);
        g.addColorStop(0, 'rgba(74, 222, 128, 0.98)');
        g.addColorStop(1, 'rgba(22, 163, 74, 0.96)');
        ctx.fillStyle = g;
      } else {
        const g = ctx.createLinearGradient(quad[0].x, quad[0].y, quad[3].x, quad[3].y);
        g.addColorStop(0, `rgba(15, 23, 42, ${blackAlpha})`);
        g.addColorStop(0.75, `rgba(2, 6, 23, ${blackAlpha})`);
        g.addColorStop(1, `rgba(51, 65, 85, ${blackAlpha})`);
        ctx.fillStyle = g;
      }
      ctx.fill();

      const tColor = !isActive ? targetedColor.get(key.midiNote) : undefined;
      ctx.lineWidth = isActive ? 2.2 : tColor ? 2.0 : 1;
      ctx.strokeStyle = isActive ? '#dcfce7' : tColor ?? 'rgba(255, 255, 255, 0.18)';
      ctx.stroke();

      if (!isActive) {
        const b1 = transformer.keyboardToCamera({
          x: key.left + (key.right - key.left) * 0.15,
          y: key.bottom - 0.045
        });
        const b2 = transformer.keyboardToCamera({
          x: key.right - (key.right - key.left) * 0.15,
          y: key.bottom - 0.045
        });
        if (b1 && b2) {
          const p1 = normToCanvas(b1, rect);
          const p2 = normToCanvas(b2, rect);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
          ctx.stroke();
        }
      } else if (owners && owners.length > 0 && (interactionMode !== 'SMART_PIANO' || showDebugOverlay)) {
        this.drawOwnerBadge(key, owners, transformer, rect, 0.44);
      }
    }

    // Acoustic felt rail strip
    if (railTL && railTR && railBR && railBL) {
      this.traceQuad([railTL, railTR, railBR, railBL].map((p) => normToCanvas(p, rect)));
      ctx.fillStyle = isDegraded ? 'rgba(239, 68, 68, 0.65)' : 'rgba(153, 27, 27, 0.78)';
      ctx.fill();
    }
  }

  private drawOwnerBadge(
    key: PianoKey,
    owners: readonly string[],
    transformer: SurfaceTransformer,
    rect: VideoViewportRect,
    yNorm: number
  ): void {
    const pos = transformer.keyboardToCamera({ x: (key.left + key.right) * 0.5, y: yNorm });
    if (!pos) return;
    const p = normToCanvas(pos, rect);
    const label = owners.map((o) => getFingerShortLabel(o)).join('+');
    const ctx = this.ctx;
    ctx.save();
    ctx.font = '700 9px system-ui, -apple-system, sans-serif';
    const w = Math.max(18, label.length * 6 + 8);
    ctx.fillStyle = 'rgba(2, 6, 23, 0.88)';
    ctx.strokeStyle = getFingerColor(owners[0]);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(p.x - w / 2, p.y - 8, w, 16, 8);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(label, p.x, p.y + 0.5);
    ctx.restore();
  }

  private drawFixedFingerAssignments(opts: RenderOptions, rect: VideoViewportRect): void {
    const { keyboard, transformer, fixedFingerNotes } = opts;
    const ctx = this.ctx;
    const grouped = new Map<number, string[]>();
    for (const [fKey, midi] of Object.entries(fixedFingerNotes)) {
      const list = grouped.get(midi) ?? [];
      list.push(fKey);
      grouped.set(midi, list);
    }

    for (const [midi, fKeys] of grouped.entries()) {
      const key = keyboard.keyByMidi(midi);
      if (!key) continue;
      const yAnchor = key.color === 'BLACK' ? 0.25 : 0.64;
      fKeys.forEach((fKey, idx) => {
        const offsetY = idx * 0.085;
        const pos = transformer.keyboardToCamera({
          x: (key.left + key.right) * 0.5,
          y: Math.min(0.78, yAnchor + offsetY)
        });
        if (!pos) return;
        const p = normToCanvas(pos, rect);
        const color = getFingerColor(fKey);
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#020617';
        ctx.stroke();
        ctx.font = '700 8px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#020617';
        ctx.fillText(getFingerShortLabel(fKey), p.x, p.y + 0.5);
        ctx.restore();
      });
    }
  }

  private drawFingerTethers(opts: RenderOptions, rect: VideoViewportRect): void {
    const ctx = this.ctx;
    ctx.save();
    for (const status of opts.fingerStatuses) {
      if (status.state === 'LOST_TRACKING') continue;
      const targetMidi = opts.fingerTargetMidi.get(status.fingerId.stableKey);
      if (targetMidi === undefined) continue;
      const key = opts.keyboard.keyByMidi(targetMidi);
      if (!key) continue;
      const keyCenter = opts.transformer.keyboardToCamera({
        x: (key.left + key.right) * 0.5,
        y: key.color === 'BLACK' ? 0.35 : 0.68
      });
      if (!keyCenter) continue;

      const pa = normToCanvas(status.cameraPosition, rect);
      const pb = normToCanvas(keyCenter, rect);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.strokeStyle = getFingerColor(status.fingerId.stableKey);
      ctx.globalAlpha = status.state === 'PRESSED' ? 0.85 : 0.38;
      ctx.lineWidth = status.state === 'PRESSED' ? 2.5 : 1.5;
      ctx.setLineDash(status.state === 'PRESSED' ? [] : [4, 4]);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawCalibrationQuad(opts: RenderOptions, rect: VideoViewportRect): void {
    const corners = getCorners(opts.transformer.calibration).map((c) => normToCanvas(c, rect));
    const quality = opts.transformer.quality;
    const ctx = this.ctx;

    let strokeColor = 'rgba(56, 189, 248, 0.35)';
    if (opts.isCalibrating) {
      strokeColor = quality.isValid ? '#38bdf8' : '#ef4444';
    } else if (opts.hasCamera) {
      if (opts.trackingState === 'LOST') strokeColor = '#ef4444';
      else if (opts.trackingState === 'REACQUIRING') strokeColor = '#f59e0b';
      else if (opts.trackingState === 'COMPENSATED') strokeColor = 'rgba(34, 197, 94, 0.7)';
      else if (opts.isLocked) strokeColor = 'rgba(56, 189, 248, 0.42)';
    }

    ctx.save();
    this.traceQuad(corners);
    ctx.lineWidth = opts.isCalibrating ? 2.8 : opts.trackingState === 'LOST' ? 3 : 1.5;
    ctx.strokeStyle = strokeColor;
    if (opts.isCalibrating) ctx.setLineDash([8, 6]);
    ctx.stroke();
    ctx.restore();

    if (!opts.isCalibrating) return;

    corners.forEach((p, idx) => {
      const isDragging = opts.draggingCornerIndex === idx;
      const radius = isDragging ? 26 : 21;

      ctx.beginPath();
      ctx.arc(p.x, p.y, radius + 7, 0, Math.PI * 2);
      ctx.fillStyle = isDragging ? 'rgba(56, 189, 248, 0.32)' : 'rgba(15, 23, 42, 0.46)';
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
        ctx.fillStyle = 'rgba(248, 250, 252, 0.72)';
        ctx.fill();
      }

      const wrist = normToCanvas(pts[0], rect);
      const badgeLabel = hand.side === 'LEFT' ? 'L' : 'R';
      ctx.beginPath();
      ctx.arc(wrist.x, wrist.y, 10, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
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

  private drawFingerMarkers(opts: RenderOptions, rect: VideoViewportRect): void {
    const ctx = this.ctx;
    const useIdentityColors = opts.interactionMode !== 'SMART_PIANO' || opts.showDebugOverlay;
    for (const status of opts.fingerStatuses) {
      if (status.state === 'LOST_TRACKING') continue;
      const p = normToCanvas(status.cameraPosition, rect);
      const key = status.fingerId.stableKey;
      const isAmbiguous = opts.ambiguousFingers.has(key);
      const color = isAmbiguous
        ? '#f59e0b'
        : useIdentityColors
          ? getFingerColor(key)
          : CONTACT_STATE_COLORS[status.state];
      const isPressed = status.state === 'PRESSED';
      const r = isPressed ? 11 : status.state === 'CONTACT_CANDIDATE' ? 8.5 : 6.5;

      if (isPressed || isAmbiguous) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 20, 0, Math.PI * 2);
        ctx.fillStyle = isAmbiguous ? 'rgba(245, 158, 11, 0.25)' : 'rgba(34, 197, 94, 0.22)';
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();

      if (useIdentityColors) {
        ctx.font = '700 8px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#020617';
        ctx.fillText(getFingerShortLabel(key), p.x, p.y + 0.5);
      }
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
