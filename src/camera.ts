import {
  FINGERS_FOR_HAND,
  FixedFingerMap,
  resolveHandSide,
  type FingerId,
  type HandSide
} from './core/fingerMapping';
import { clamp, midiToNoteLabel } from './core/models';
import { newTap, stepTap, type Tap } from './core/tap';

const VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const POSE_STORE = 'pianodz-kb-pose-v1';

interface KeyboardPose {
  /** Center X, Y in normalized [0..1] video coordinates. */
  cx: number;
  cy: number;
  /** Width and height in normalized [0..1] video coordinates. */
  width: number;
  height: number;
  /** Rotation angle in radians. */
  angle: number;
}

const DEFAULT_POSE: KeyboardPose = {
  cx: 0.5,
  cy: 0.72,
  width: 0.86,
  height: 0.28,
  angle: 0
};

interface FingerState extends Tap {
  id: FingerId;
  hand: HandSide;
  x: number;
  seen: number;
  midi: number | null;
  color: string;
}

interface PinchPoint {
  hand: HandSide;
  x: number;
  y: number;
  active: boolean;
}

interface GrabState {
  mode: 'none' | 'one-hand' | 'two-hand' | 'pointer';
  startCx: number;
  startCy: number;
  startW: number;
  startH: number;
  startAngle: number;
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
}

export interface CameraHooks {
  octave: () => number;
  fingerMap: FixedFingerMap;
  audioState: () => string;
  press: (source: string, midi: number) => void;
  release: (source: string) => void;
  onFingerState?: (id: FingerId, down: boolean, noteLabel: string) => void;
  onPlayed?: (noteLabel: string, fingerLabel: string, color: string) => void;
}

const HAND_CONNECTIONS: readonly [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
  [5, 9], [9, 13], [13, 17]
];

export function setupCamera(hooks: CameraHooks): {
  open: () => void;
  close: () => void;
  resetPose: () => void;
  setMoveMode: (on: boolean) => void;
} {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const view = $('camera');
  const canvas = $<HTMLCanvasElement>('cam-view');
  const hint = $('cam-hint');
  const ctx = canvas.getContext('2d')!;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;

  let detector: any = null;
  let stream: MediaStream | null = null;
  let session = 0;
  let pose: KeyboardPose = loadPose();
  let moveMode = false;
  let sensitivity = 2;
  let mirror = true;
  let state = 'off';
  let engine = '';
  let lastNote = '—';
  let grab: GrabState = emptyGrab();
  let suppressNotesUntil = 0;
  const fingers = new Map<FingerId, FingerState>();

  function emptyGrab(): GrabState {
    return {
      mode: 'none',
      startCx: pose.cx,
      startCy: pose.cy,
      startW: pose.width,
      startH: pose.height,
      startAngle: pose.angle,
      p1x: 0,
      p1y: 0,
      p2x: 0,
      p2y: 0
    };
  }

  function loadPose(): KeyboardPose {
    try {
      const saved = JSON.parse(localStorage.getItem(POSE_STORE) ?? 'null');
      if (
        saved &&
        typeof saved.cx === 'number' &&
        typeof saved.cy === 'number' &&
        typeof saved.width === 'number' &&
        typeof saved.height === 'number'
      ) {
        return {
          cx: clamp(saved.cx, 0.1, 0.9),
          cy: clamp(saved.cy, 0.12, 0.92),
          width: clamp(saved.width, 0.35, 0.98),
          height: clamp(saved.height, 0.12, 0.55),
          angle: typeof saved.angle === 'number' ? clamp(saved.angle, -0.8, 0.8) : 0
        };
      }
    } catch {
      // Ignore storage errors
    }
    return { ...DEFAULT_POSE };
  }

  function savePose(): void {
    try {
      localStorage.setItem(POSE_STORE, JSON.stringify(pose));
    } catch {
      // Ignore private browsing errors
    }
  }

  function resetPose(): void {
    pose = { ...DEFAULT_POSE };
    savePose();
  }

  function setMoveMode(on: boolean): void {
    moveMode = on;
    if (on) releaseAllFingers();
    else {
      if (grab.mode !== 'none') {
        grab = emptyGrab();
        savePose();
      }
    }
    showHint();
  }

  const showHint = () => {
    if (moveMode) {
      hint.textContent = 'Move mode: Pinch thumb + index (or drag) to move. Pinch both hands to resize & tilt.';
    } else {
      hint.textContent = 'Each finger plays its fixed note. Pinch the top handle (or tap Move) to reposition.';
    }
  };

  function releaseFinger(id: FingerId): void {
    const f = fingers.get(id);
    if (!f) return;
    if (f.midi !== null) {
      const label = midiToNoteLabel(f.midi);
      f.midi = null;
      hooks.release(id);
      hooks.onFingerState?.(id, false, label);
    }
  }

  function releaseAllFingers(): void {
    for (const id of [...fingers.keys()]) {
      releaseFinger(id);
    }
    fingers.clear();
  }

  async function open(): Promise<void> {
    const mine = ++session;
    view.hidden = false;
    hint.textContent = 'Starting camera…';
    try {
      state = 'requesting';
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera needs HTTPS or localhost');
      }
      const media = await navigator.mediaDevices
        .getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 } } })
        .catch((e) => {
          if (e.name === 'NotAllowedError') throw e;
          return navigator.mediaDevices.getUserMedia({ video: true });
        });
      if (mine !== session) return media.getTracks().forEach((t) => t.stop());

      // Auto-mirror only when using front/user camera so hands feel intuitive.
      const facing = media.getVideoTracks()[0]?.getSettings().facingMode;
      mirror = facing !== 'environment';

      stream = media;
      video.srcObject = media;
      await video.play();

      if (!detector) {
        hint.textContent = 'Loading hand tracking…';
        const vision = await import(/* @vite-ignore */ `${VISION}/vision_bundle.mjs`);
        const files = await vision.FilesetResolver.forVisionTasks(`${VISION}/wasm`);
        const create = (delegate: 'GPU' | 'CPU') =>
          vision.HandLandmarker.createFromOptions(files, {
            baseOptions: { modelAssetPath: MODEL, delegate },
            runningMode: 'VIDEO',
            numHands: 2
          });
        try {
          detector = await create('GPU');
          engine = 'GPU';
        } catch (e) {
          console.warn('GPU hand tracking failed, using CPU', e);
          detector = await create('CPU');
          engine = 'CPU';
        }
      }
      if (mine !== session) return;
      state = 'on';
      showHint();
      requestAnimationFrame(() => frame(mine, -1));
    } catch (error) {
      console.error(error);
      if (mine !== session) return;
      state = 'error';
      hint.textContent = `Could not start: ${error instanceof Error ? error.message : error}. Allow camera access and retry.`;
    }
  }

  function close(): void {
    session++;
    releaseAllFingers();
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    state = 'off';
  }

  /** Transform normalized video coordinates into local keyboard space [-0.5..0.5]. */
  function toLocalKB(nx: number, ny: number, w: number, h: number): [number, number] {
    const dx = (nx - pose.cx) * w;
    const dy = (ny - pose.cy) * h;
    const cos = Math.cos(-pose.angle);
    const sin = Math.sin(-pose.angle);
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    return [rx / (pose.width * w), ry / (pose.height * h)];
  }

  function isOnMoveHandle(nx: number, ny: number, w: number, h: number): boolean {
    const [lx, ly] = toLocalKB(nx, ny, w, h);
    return Math.abs(lx) < 0.22 && ly >= -0.82 && ly <= -0.25;
  }

  function mapX(normX: number): number {
    return mirror ? 1 - normX : normX;
  }

  function computeCurl(
    marks: { x: number; y: number }[],
    tipIdx: number,
    pipIdx: number,
    w: number,
    h: number
  ): number {
    const wrist = marks[0];
    const pip = marks[pipIdx];
    const tip = marks[tipIdx];
    const dPip = Math.hypot((pip.x - wrist.x) * w, (pip.y - wrist.y) * h) || 1;
    const dTip = Math.hypot((tip.x - wrist.x) * w, (tip.y - wrist.y) * h);
    // Extended finger ratio ~1.25–1.55, curled/tapped finger ~0.65–1.05
    const ratio = dTip / dPip;
    return clamp(1.45 - ratio, 0, 1.2);
  }

  function frame(mine: number, lastVideoTime: number): void {
    if (mine !== session) return;
    const time = video.currentTime;
    if (time !== lastVideoTime && video.videoWidth) {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      // Draw video (mirrored if front camera).
      ctx.save();
      if (mirror) {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, 0, 0, w, h);
      ctx.restore();

      // Subtle dark studio vignette so keys pop clearly.
      ctx.fillStyle = 'rgba(6, 10, 18, 0.22)';
      ctx.fillRect(0, 0, w, h);

      const now = performance.now();
      const hands = detector.detectForVideo(video, now);
      const pinches: PinchPoint[] = [];

      // Collect hands & pinch gestures first.
      const detectedHands: { side: HandSide; marks: { x: number; y: number }[]; size: number }[] = [];
      hands.landmarks.forEach((marks: { x: number; y: number }[], n: number) => {
        const rawSide = hands.handedness[n]?.[0]?.categoryName;
        // When mirrored, MediaPipe's handedness flips relative to viewer's left/right.
        const side = resolveHandSide(
          mirror ? (rawSide === 'Left' ? 'Right' : rawSide === 'Right' ? 'Left' : undefined) : rawSide,
          n
        );
        const size = Math.hypot((marks[9].x - marks[0].x) * w, (marks[9].y - marks[0].y) * h) || 1;
        detectedHands.push({ side, marks, size });

        const tx = mapX(marks[4].x);
        const ty = marks[4].y;
        const ix = mapX(marks[8].x);
        const iy = marks[8].y;
        const pinchDist = Math.hypot((tx - ix) * w, (ty - iy) * h);
        const mx = (tx + ix) / 2;
        const my = (ty + iy) / 2;
        const active = pinchDist < size * 0.36;
        pinches.push({ hand: side, x: mx, y: my, active });
      });

      // Handle hand-grabbing / moving / resizing the keyboard (skip if pointer drag active).
      if (grab.mode !== 'pointer') {
        const activePinches = pinches.filter((p) => p.active);
        const wantGrab =
          moveMode ||
          (activePinches.length === 1 && isOnMoveHandle(activePinches[0].x, activePinches[0].y, w, h)) ||
          activePinches.length === 2;

        if (activePinches.length === 2 && wantGrab) {
          const [a, b] = activePinches;
          if (grab.mode !== 'two-hand') {
            grab = {
              mode: 'two-hand',
              startCx: pose.cx,
              startCy: pose.cy,
              startW: pose.width,
              startH: pose.height,
              startAngle: pose.angle,
              p1x: a.x,
              p1y: a.y,
              p2x: b.x,
              p2y: b.y
            };
            releaseAllFingers();
          } else {
            const startDist = Math.hypot((grab.p2x - grab.p1x) * w, (grab.p2y - grab.p1y) * h) || 1;
            const curDist = Math.hypot((b.x - a.x) * w, (b.y - a.y) * h);
            const scale = clamp(curDist / startDist, 0.5, 2.2);
            const startAng = Math.atan2((grab.p2y - grab.p1y) * h, (grab.p2x - grab.p1x) * w);
            const curAng = Math.atan2((b.y - a.y) * h, (b.x - a.x) * w);
            const startMidX = (grab.p1x + grab.p2x) / 2;
            const startMidY = (grab.p1y + grab.p2y) / 2;
            const curMidX = (a.x + b.x) / 2;
            const curMidY = (a.y + b.y) / 2;

            pose.cx += (clamp(grab.startCx + (curMidX - startMidX), 0.1, 0.9) - pose.cx) * 0.45;
            pose.cy += (clamp(grab.startCy + (curMidY - startMidY), 0.12, 0.92) - pose.cy) * 0.45;
            pose.width += (clamp(grab.startW * scale, 0.35, 0.98) - pose.width) * 0.4;
            pose.height += (clamp(grab.startH * scale, 0.12, 0.55) - pose.height) * 0.4;
            let da = curAng - startAng;
            if (da > Math.PI) da -= Math.PI * 2;
            if (da < -Math.PI) da += Math.PI * 2;
            pose.angle += (clamp(grab.startAngle + da, -0.7, 0.7) - pose.angle) * 0.35;
          }
          suppressNotesUntil = now + 260;
        } else if (activePinches.length === 1 && (grab.mode === 'one-hand' || wantGrab)) {
          const p = activePinches[0];
          if (grab.mode !== 'one-hand') {
            grab = {
              mode: 'one-hand',
              startCx: pose.cx,
              startCy: pose.cy,
              startW: pose.width,
              startH: pose.height,
              startAngle: pose.angle,
              p1x: p.x,
              p1y: p.y,
              p2x: 0,
              p2y: 0
            };
            releaseAllFingers();
          } else {
            const targetCx = clamp(grab.startCx + (p.x - grab.p1x), 0.1, 0.9);
            const targetCy = clamp(grab.startCy + (p.y - grab.p1y), 0.12, 0.92);
            pose.cx += (targetCx - pose.cx) * 0.48;
            pose.cy += (targetCy - pose.cy) * 0.48;
          }
          suppressNotesUntil = now + 240;
        } else if (grab.mode === 'one-hand' || grab.mode === 'two-hand') {
          grab = emptyGrab();
          savePose();
          suppressNotesUntil = now + 220;
        }
      }

      const isMoving = moveMode || grab.mode !== 'none' || now < suppressNotesUntil;
      const activeIds = new Set<FingerId>();

      // Step fixed-finger note tracking when not actively moving the keyboard.
      const baseOctave = hooks.octave();
      if (!isMoving) {
        for (const { side, marks, size } of detectedHands) {
          for (const spec of FINGERS_FOR_HAND[side]) {
            const id = spec.id;
            const tx = mapX(marks[spec.tip].x) * w;
            const ty = marks[spec.tip].y * h;
            const mcpY = marks[spec.mcp].y * h;
            const curl = computeCurl(marks, spec.tip, spec.pip, w, h);

            let f = fingers.get(id);
            if (!f) {
              f = {
                ...newTap({ y: ty, mcpY, curl, hand: size, t: now }),
                id,
                hand: side,
                x: tx,
                seen: now,
                midi: null,
                color: spec.color
              };
              fingers.set(id, f);
            } else {
              f.x += (tx - f.x) * 0.55;
              f.seen = now;
              const event = stepTap(f, {
                y: ty,
                mcpY,
                curl,
                hand: size,
                t: now,
                sensitivity
              });
              if (event === 'release') {
                releaseFinger(id);
              } else if (event === 'press') {
                // FIXED FINGER MODE: each finger always owns and plays its single assigned note!
                const midi = hooks.fingerMap.getMidi(id, baseOctave);
                const label = midiToNoteLabel(midi);
                f.midi = midi;
                lastNote = label;
                hooks.press(id, midi);
                hooks.onFingerState?.(id, true, label);
                hooks.onPlayed?.(label, `${spec.hand === 'LEFT' ? 'L' : 'R'} ${spec.finger[0]}${spec.finger.slice(1).toLowerCase()}`, spec.color);
              }
            }

            if (f.midi !== null) activeIds.add(id);
          }
        }
      }

      // Release fingers that vanished for > 220ms.
      for (const [id, f] of [...fingers.entries()]) {
        if (now - f.seen > 220) {
          releaseFinger(id);
          fingers.delete(id);
        }
      }

      // Draw modern floating fixed-finger keyboard overlay.
      drawFloatingKeyboard(w, h, baseOctave, activeIds, grab.mode !== 'none' || moveMode);

      // Draw subtle hand skeletons & fingertip badges.
      for (const { side, marks } of detectedHands) {
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (const [a, b] of HAND_CONNECTIONS) {
          ctx.moveTo(mapX(marks[a].x) * w, marks[a].y * h);
          ctx.lineTo(mapX(marks[b].x) * w, marks[b].y * h);
        }
        ctx.stroke();

        for (const spec of FINGERS_FOR_HAND[side]) {
          const x = mapX(marks[spec.tip].x) * w;
          const y = marks[spec.tip].y * h;
          const active = activeIds.has(spec.id);
          ctx.beginPath();
          ctx.arc(x, y, active ? 16 : 8, 0, Math.PI * 2);
          ctx.fillStyle = active ? spec.color : 'rgba(15, 23, 42, 0.72)';
          ctx.fill();
          ctx.lineWidth = active ? 3 : 2;
          ctx.strokeStyle = spec.color;
          ctx.stroke();

          if (active) {
            ctx.fillStyle = '#030712';
            ctx.font = 'bold 12px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(hooks.fingerMap.getNoteLabel(spec.id, baseOctave), x, y);
          }
        }
      }

      // Draw pinch grab indicator rings when pinching.
      for (const p of pinches) {
        if (!p.active) continue;
        const px = p.x * w;
        const py = p.y * h;
        ctx.beginPath();
        ctx.arc(px, py, 22, 0, Math.PI * 2);
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
        ctx.fill();
      }

      const modeText = grab.mode !== 'none' ? 'MOVING' : moveMode ? 'MOVE READY' : 'PLAY';
      $('cam-debug').textContent =
        `${state.toUpperCase()} (${engine || '…'}) · ${modeText} · Hands: ${detectedHands.length} · Audio: ${hooks.audioState()} · Last: ${lastNote}`;
    }

    requestAnimationFrame(() => frame(mine, time));
  }

  function drawFloatingKeyboard(
    w: number,
    h: number,
    baseOctave: number,
    activeIds: Set<FingerId>,
    showMoveStyle: boolean
  ): void {
    const kw = pose.width * w;
    const kh = pose.height * h;
    const pad = Math.min(kw * 0.012, 8);
    const allSpecs = [...FINGERS_FOR_HAND.LEFT, ...FINGERS_FOR_HAND.RIGHT];
    const gap = Math.max(4, kw * 0.008);
    const handSplitGap = Math.max(12, kw * 0.025);
    const slotW = (kw - pad * 2 - gap * 8 - handSplitGap) / 10;
    const slotH = kh - pad * 2;

    ctx.save();
    ctx.translate(pose.cx * w, pose.cy * h);
    ctx.rotate(pose.angle);

    // Outer glass chassis.
    roundRect(ctx, -kw / 2, -kh / 2, kw, kh, 18);
    ctx.fillStyle = showMoveStyle ? 'rgba(15, 23, 42, 0.72)' : 'rgba(9, 13, 22, 0.56)';
    ctx.fill();
    ctx.lineWidth = showMoveStyle ? 2.5 : 1.5;
    ctx.strokeStyle = showMoveStyle ? 'rgba(56, 189, 248, 0.9)' : 'rgba(255, 255, 255, 0.22)';
    ctx.stroke();

    // Top grab handle pill (pinch here to move even during Play mode!).
    const hw = Math.min(130, kw * 0.26);
    const hh = 22;
    roundRect(ctx, -hw / 2, -kh / 2 - hh - 6, hw, hh, 11);
    ctx.fillStyle = showMoveStyle ? 'rgba(56, 189, 248, 0.9)' : 'rgba(15, 23, 42, 0.75)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = showMoveStyle ? '#03101a' : '#e2e8f0';
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(showMoveStyle ? 'DRAG / PINCH' : '⋮⋮ MOVE', 0, -kh / 2 - hh / 2 - 6);

    // 10 fixed finger pads (5 Left | 5 Right).
    allSpecs.forEach((spec, idx) => {
      const splitOffset = idx >= 5 ? handSplitGap : 0;
      const x = -kw / 2 + pad + idx * (slotW + gap) + splitOffset - (idx >= 5 ? gap : 0);
      const y = -kh / 2 + pad;
      const down = activeIds.has(spec.id);
      const note = hooks.fingerMap.getNoteLabel(spec.id, baseOctave);

      roundRect(ctx, x, y, slotW, slotH, 12);
      ctx.fillStyle = down ? spec.color : 'rgba(255, 255, 255, 0.10)';
      ctx.fill();

      // Colored bottom accent stripe when idle.
      if (!down) {
        roundRect(ctx, x + 6, y + slotH - 8, slotW - 12, 4, 2);
        ctx.fillStyle = spec.color;
        ctx.fill();
      }

      ctx.strokeStyle = down ? '#ffffff' : 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = down ? 2.5 : 1;
      roundRect(ctx, x, y, slotW, slotH, 12);
      ctx.stroke();

      // Note label
      ctx.fillStyle = down ? '#040914' : '#f8fafc';
      ctx.font = `700 ${clamp(slotW * 0.34, 13, 24)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(note, x + slotW / 2, y + slotH * 0.44);

      // Finger badge (L5..L1, R1..R5)
      ctx.fillStyle = down ? 'rgba(4, 9, 20, 0.72)' : spec.color;
      ctx.font = `600 ${clamp(slotW * 0.2, 10, 14)}px system-ui, sans-serif`;
      ctx.fillText(spec.shortLabel, x + slotW / 2, y + slotH * 0.74);
    });

    ctx.restore();
  }

  function roundRect(
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ): void {
    const rad = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.arcTo(x + w, y, x + w, y + h, rad);
    c.arcTo(x + w, y + h, x, y + h, rad);
    c.arcTo(x, y + h, x, y, rad);
    c.arcTo(x, y, x + w, y, rad);
    c.closePath();
  }

  function pointerNorm(e: PointerEvent): [number, number] | null {
    if (!canvas.width || !canvas.height) return null;
    const box = canvas.getBoundingClientRect();
    const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
    const ox = (box.width - canvas.width * scale) / 2;
    const oy = (box.height - canvas.height * scale) / 2;
    const x = (e.clientX - box.left - ox) / (canvas.width * scale);
    const y = (e.clientY - box.top - oy) / (canvas.height * scale);
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return [x, y];
  }

  canvas.addEventListener('pointerdown', (e) => {
    const pt = pointerNorm(e);
    if (!pt || !canvas.width) return;
    const onHandle = isOnMoveHandle(pt[0], pt[1], canvas.width, canvas.height);
    if (!moveMode && !onHandle) return;

    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    grab = {
      mode: 'pointer',
      startCx: pose.cx,
      startCy: pose.cy,
      startW: pose.width,
      startH: pose.height,
      startAngle: pose.angle,
      p1x: pt[0],
      p1y: pt[1],
      p2x: 0,
      p2y: 0
    };
    releaseAllFingers();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (grab.mode !== 'pointer') return;
    const pt = pointerNorm(e);
    if (!pt) return;
    pose.cx = clamp(grab.startCx + (pt[0] - grab.p1x), 0.1, 0.9);
    pose.cy = clamp(grab.startCy + (pt[1] - grab.p1y), 0.12, 0.92);
  });

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    canvas.addEventListener(type, () => {
      if (grab.mode === 'pointer') {
        grab = emptyGrab();
        savePose();
      }
    });
  }

  $<HTMLInputElement>('cam-sense').addEventListener('input', (e) => {
    sensitivity = Number((e.target as HTMLInputElement).value);
  });

  document.addEventListener('visibilitychange', () => {
    if (view.hidden) return;
    if (document.hidden) close();
    else void open();
  });

  return {
    open: () => void open(),
    close,
    resetPose,
    setMoveMode
  };
}
