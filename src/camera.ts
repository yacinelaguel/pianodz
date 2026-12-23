import { homography, isConvex, project, type Point } from './core/homography';
import { PianoKeyboard, type PianoKey } from './core/pianoKeyboard';

const VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const TIPS = [4, 8, 12, 16, 20];
const STORE = 'pianodz-surface';
const UNIT: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
const CORNERS = ['far left', 'far right', 'near right', 'near left'];

interface Finger {
  x: number;
  y: number;
  t: number;
  falling: boolean;
  /** Height at which the key was pressed; null while the finger is up. */
  pressY: number | null;
  seen: number;
}

export interface CameraHooks {
  octave: () => number;
  press: (source: string, midi: number) => void;
  release: (source: string) => void;
}

export function setupCamera(hooks: CameraHooks): { open: () => void } {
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
  const fingers = new Map<string, Finger>();

  function load(): Point[] {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) ?? '[]');
      return Array.isArray(saved) && saved.length === 4 ? saved : [];
    } catch {
      return [];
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
      ? `Tap the ${CORNERS[corners.length]} corner of your keyboard area`
      : 'Surface locked. Tap your fingers on the keys.';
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
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 } }
      });
      if (mine !== session) return media.getTracks().forEach((t) => t.stop());
      stream = media;
      video.srcObject = media;
      await video.play();
      if (!detector) {
        hint.textContent = 'Loading hand tracking…';
        const vision = await import(/* @vite-ignore */ `${VISION}/vision_bundle.mjs`);
        const files = await vision.FilesetResolver.forVisionTasks(`${VISION}/wasm`);
        detector = await vision.HandLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: MODEL, delegate: 'GPU' },
          runningMode: 'VIDEO',
          numHands: 2
        });
      }
      if (mine !== session) return;
      showHint();
      requestAnimationFrame(() => frame(mine, -1));
    } catch (error) {
      console.error(error);
      hint.textContent = 'Could not start. Allow the camera, check your internet, then close and reopen.';
    }
  }

  function close(): void {
    session++;
    releaseFingers();
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    view.hidden = true;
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
          const old = fingers.get(id);
          const f: Finger = old ?? { x, y, t: now, falling: false, pressY: null, seen: now };
          // Light smoothing against camera jitter.
          const nx = f.x + (x - f.x) * 0.6;
          const ny = f.y + (y - f.y) * 0.6;
          const speed = old ? (ny - f.y) / size / Math.max(0.001, (now - f.t) / 1000) : 0;
          Object.assign(f, { x: nx, y: ny, t: now, seen: now });
          fingers.set(id, f);

          if (f.pressY !== null) {
            // The note stays locked until the finger clearly lifts.
            if (f.pressY - ny > size * 0.12) {
              f.pressY = null;
              hooks.release(id);
            } else {
              f.pressY = Math.max(f.pressY, ny);
            }
          } else if (speed > 1.6 - sensitivity * 0.4) {
            f.falling = true;
          } else if (f.falling && speed < 0.25) {
            // Moving down and then stopping is a tap.
            f.falling = false;
            const key = toKeys && hit(keyboard, project(toKeys, [nx, ny]));
            if (key) {
              f.pressY = ny;
              hooks.press(id, key.midiNote);
            }
          }
          if (f.pressY !== null && toKeys) {
            const key = hit(keyboard, project(toKeys, [f.x, f.y]));
            if (key) down.add(key.midiNote);
          }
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
      ctx.fillStyle = '#facc15';
      for (const [x, y] of px) dot(x, y, 8);
      for (const f of fingers.values()) dot(f.x, f.y, 6);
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
  $('cam-close').addEventListener('click', close);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !view.hidden) close();
  });

  return { open: () => void open() };
}
