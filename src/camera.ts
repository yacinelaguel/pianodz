import { homography, isConvex, project, type Point } from './core/homography';
import { midiToNoteLabel } from './core/models';
import { newTap, stepTap, type Tap } from './core/tap';
import { PianoKeyboard, type PianoKey } from './core/pianoKeyboard';

const VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const TIPS = [4, 8, 12, 16, 20];
const STORE = 'pianodz-surface';
const UNIT: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
// Shown until you lock your own surface: a wide keyboard low in the picture.
const DEFAULT: Point[] = [[0.05, 0.55], [0.95, 0.55], [0.98, 0.9], [0.02, 0.9]];
const CORNERS = ['far left', 'far right', 'near right', 'near left'];

interface Finger extends Tap {
  x: number;
  seen: number;
  /** The key this finger is holding. */
  midi: number | null;
}

export interface CameraHooks {
  octave: () => number;
  audioState: () => string;
  press: (source: string, midi: number) => void;
  release: (source: string) => void;
}

export function setupCamera(hooks: CameraHooks): { open: () => void; close: () => void } {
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
  let corners: Point[] = load(); // fractions of the video frame
  let blackKeys = false;
  let sensitivity = 2;
  let state = 'off';
  let engine = '';
  let last = 'none';
  let flash = 0;
  const fingers = new Map<string, Finger>();

  function load(): Point[] {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) ?? '[]');
      return Array.isArray(saved) && saved.length === 4 ? saved : [...DEFAULT];
    } catch {
      return [...DEFAULT];
    }
  }

  function save(): void {
    try {
      localStorage.setItem(STORE, JSON.stringify(corners));
    } catch {
      /* private browsing: the lock just is not remembered */
    }
  }

  const showHint = () => {
    hint.textContent = corners.length < 4
      ? `Tap ${corners.length + 1}/4: ${CORNERS[corners.length]} corner`
      : 'Tap a finger down on a key. To fit your table, press Relock surface.';
  };

  function releaseFingers(): void {
    for (const id of fingers.keys()) hooks.release(id);
    fingers.clear();
  }

  async function open(): Promise<void> {
    const mine = ++session;
    view.hidden = false;
    hint.textContent = 'Starting camera…';
    try {
      state = 'requesting';
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera needs HTTPS or localhost');
      const media = await navigator.mediaDevices
        .getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 } } })
        .catch((e) => {
          if (e.name === 'NotAllowedError') throw e;
          return navigator.mediaDevices.getUserMedia({ video: true });
        });
      if (mine !== session) return media.getTracks().forEach((t) => t.stop());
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
      hint.textContent = `Could not start: ${error instanceof Error ? error.message : error}. Allow the camera, check internet, then tap Keys and Camera again.`;
    }
  }

  function close(): void {
    session++;
    releaseFingers();
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    state = 'off';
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
      ctx.drawImage(video, 0, 0);
      const now = performance.now();
      const hands = detector.detectForVideo(video, now);
      const px = corners.map(([x, y]): Point => [x * w, y * h]);
      const toKeys = px.length === 4 ? homography(px, UNIT) : null;
      const toImage = px.length === 4 ? homography(UNIT, px) : null;
      const keyboard = new PianoKeyboard(hooks.octave(), 1);
      const down = new Set<number>();

      hands.landmarks.forEach((marks: { x: number; y: number }[], n: number) => {
        const side = hands.handedness[n]?.[0]?.categoryName ?? n;
        // Wrist to middle knuckle: makes thresholds independent of camera distance.
        const size = Math.hypot((marks[9].x - marks[0].x) * w, (marks[9].y - marks[0].y) * h) || 1;
        for (const tip of TIPS) {
          const id = `cam-${side}-${tip}`;
          const x = marks[tip].x * w;
          const y = marks[tip].y * h;
          const f: Finger = fingers.get(id) ?? { ...newTap(y, now), x, seen: now, midi: null };
          // Light smoothing against camera jitter.
          f.x += (x - f.x) * 0.6;
          f.seen = now;
          fingers.set(id, f);
          const event = stepTap(f, y, now, size, sensitivity);
          if (event === 'release') {
            f.midi = null;
            hooks.release(id);
          } else if (event === 'press') {
            const key = toKeys && hit(keyboard, project(toKeys, [f.x, f.y]));
            if (key) {
              // The note stays locked until the finger lifts.
              f.midi = key.midiNote;
              hooks.press(id, key.midiNote);
              last = midiToNoteLabel(key.midiNote);
              $('cam-played').textContent = `Played: ${last}`;
              flash = now;
            }
          }
          if (f.midi !== null) down.add(f.midi);
        }
      });

      for (const [id, f] of fingers) {
        if (now - f.seen > 200) {
          hooks.release(id);
          fingers.delete(id);
        }
      }

      if (toImage) {
        for (const key of keyboard.whiteKeys) draw(toImage, key, down.has(key.midiNote));
        if (blackKeys) for (const key of keyboard.blackKeys) draw(toImage, key, down.has(key.midiNote));
      }
      ctx.strokeStyle = ctx.fillStyle = '#facc15';
      ctx.lineWidth = 3;
      ctx.beginPath();
      px.forEach((p) => ctx.lineTo(...p));
      if (px.length === 4) ctx.closePath();
      ctx.stroke();
      ctx.font = 'bold 24px system-ui';
      px.forEach(([x, y], i) => {
        dot(x, y, 9);
        ctx.fillText(String(i + 1), x + 16, y - 10);
      });
      for (const f of fingers.values()) {
        ctx.fillStyle = f.midi === null ? '#facc15' : '#22c55e';
        dot(f.x, f.y, f.midi === null ? 6 : 14);
      }
      if (now - flash > 900) $('cam-played').textContent = '';
      $('cam-debug').textContent = `Camera: ${state} (${engine}) · Hands: ${hands.landmarks.length} · Audio: ${hooks.audioState()} · Last: ${last}`;
    }
    requestAnimationFrame(() => frame(mine, time));
  }

  function hit(keyboard: PianoKeyboard, [u, v]: Point): PianoKey | null {
    // With black keys hidden, look below them so only white keys answer.
    return keyboard.hitTest(u, blackKeys || v < 0 || v > 1 ? v : 0.61 + v * 0.39);
  }

  function dot(x: number, y: number, r: number): void {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  function draw(h: number[], key: PianoKey, down: boolean): void {
    const bottom = key.color === 'WHITE' ? 1 : key.bottom;
    const shape: Point[] = [[key.left, 0], [key.right, 0], [key.right, bottom], [key.left, bottom]];
    ctx.beginPath();
    shape.forEach((p) => ctx.lineTo(...project(h, p)));
    ctx.closePath();
    ctx.fillStyle = down ? 'rgba(56,189,248,.75)' : key.color === 'WHITE' ? 'rgba(255,255,255,.28)' : 'rgba(0,0,0,.65)';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
    if (key.color === 'WHITE') {
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 22px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText(key.noteName, ...project(h, [(key.left + key.right) / 2, 0.88]));
    }
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (corners.length >= 4 || !canvas.width) return;
    // The picture is letterboxed inside the canvas element.
    const box = canvas.getBoundingClientRect();
    const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
    const x = (e.clientX - box.left - (box.width - canvas.width * scale) / 2) / (canvas.width * scale);
    const y = (e.clientY - box.top - (box.height - canvas.height * scale) / 2) / (canvas.height * scale);
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    corners.push([x, y]);
    if (corners.length === 4) {
      if (!isConvex(corners)) {
        corners = [];
        hint.textContent = 'Those corners cross. Start again with the far left corner.';
        return;
      }
      save();
    }
    showHint();
  });

  $('cam-relock').addEventListener('click', () => {
    releaseFingers();
    corners = [];
    save();
    showHint();
  });
  $('cam-black').addEventListener('click', (e) => {
    blackKeys = !blackKeys;
    (e.currentTarget as HTMLElement).setAttribute('aria-pressed', String(blackKeys));
  });
  $<HTMLInputElement>('cam-sense').addEventListener('input', (e) => {
    sensitivity = Number((e.target as HTMLInputElement).value);
  });
  document.addEventListener('visibilitychange', () => {
    if (view.hidden) return;
    if (document.hidden) close();
    else void open();
  });

  return { open: () => void open(), close };
}
