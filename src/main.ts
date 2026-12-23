import './style.css';
import { setupCamera } from './camera';
import { PianoAudioEngine } from './core/audioEngine';
import { InstrumentVoice } from './core/models';
import { PianoKeyboard, type PianoKey } from './core/pianoKeyboard';

const SOUNDS = [
  { voice: InstrumentVoice.CONCERT_GRAND, name: 'Grand' },
  { voice: InstrumentVoice.BRIGHT_STUDIO, name: 'Bright' },
  { voice: InstrumentVoice.FELT_SOFT, name: 'Soft' }
];
const MIN_OCTAVE = 1;
const MAX_OCTAVE = 6;
// Computer keyboard: A row = white keys, W row = black keys, starting at C.
const TYPING_KEYS = ['KeyA', 'KeyW', 'KeyS', 'KeyE', 'KeyD', 'KeyF', 'KeyT', 'KeyG', 'KeyY', 'KeyH', 'KeyU', 'KeyJ', 'KeyK', 'KeyO', 'KeyL', 'KeyP', 'Semicolon'];

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const piano = byId('piano');
const audio = new PianoAudioEngine();

let startOctave = 4;
let soundIndex = 0;
/** Which note each finger, mouse or typing key is holding. */
const held = new Map<string, number>();

const octaveCount = () => (window.innerWidth > window.innerHeight ? 2 : 1);

function paint(midi: number): void {
  const down = [...held.values()].includes(midi);
  piano.querySelector(`[data-midi="${midi}"]`)?.classList.toggle('down', down);
}

function release(source: string): void {
  const midi = held.get(source);
  if (midi === undefined) return;
  held.delete(source);
  if (![...held.values()].includes(midi)) audio.noteOff(midi);
  paint(midi);
}

function press(source: string, midi: number): void {
  if (held.get(source) === midi) return;
  release(source);
  held.set(source, midi);
  audio.noteOn(midi, 0.8);
  paint(midi);
}

function releaseAll(): void {
  for (const source of [...held.keys()]) release(source);
}

function keyElement(key: PianoKey): HTMLElement {
  const el = document.createElement('div');
  el.className = `key ${key.color === 'WHITE' ? 'white' : 'black'}`;
  el.dataset.midi = String(key.midiNote);
  el.style.left = `${key.left * 100}%`;
  el.style.width = `${(key.right - key.left) * 100}%`;
  const label = document.createElement('span');
  label.textContent = key.noteName;
  el.append(label);
  return el;
}

function render(): void {
  releaseAll();
  const count = octaveCount();
  // Two octaves must not run past the highest octave.
  startOctave = Math.min(startOctave, MAX_OCTAVE - count + 1);
  const keyboard = new PianoKeyboard(startOctave, count);
  piano.replaceChildren(...keyboard.whiteKeys.map(keyElement), ...keyboard.blackKeys.map(keyElement));
  byId('range').textContent = `C${startOctave} – B${startOctave + count - 1}`;
  byId<HTMLButtonElement>('lower').disabled = startOctave <= MIN_OCTAVE;
  byId<HTMLButtonElement>('higher').disabled = startOctave + count - 1 >= MAX_OCTAVE;
}

function noteAt(x: number, y: number): number | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('.key');
  return el ? Number(el.dataset.midi) : null;
}

/** Follows a finger, so sliding across the keys plays each one. */
function follow(e: PointerEvent): void {
  const source = `pointer${e.pointerId}`;
  const midi = noteAt(e.clientX, e.clientY);
  if (midi === null) release(source);
  else press(source, midi);
}

const pointers = new Set<number>();
piano.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  pointers.add(e.pointerId);
  piano.setPointerCapture(e.pointerId);
  follow(e);
});
piano.addEventListener('pointermove', (e) => {
  if (pointers.has(e.pointerId)) follow(e);
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
  piano.addEventListener(type, (e) => {
    pointers.delete(e.pointerId);
    release(`pointer${e.pointerId}`);
  });
}
piano.addEventListener('contextmenu', (e) => e.preventDefault());
// Browsers only let sound start from a real gesture, and differ on which one counts.
for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'click', 'keydown']) {
  window.addEventListener(type, () => audio.unlock(), { capture: true, passive: true });
}

window.addEventListener('keydown', (e) => {
  const offset = TYPING_KEYS.indexOf(e.code);
  if (offset < 0 || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  const midi = (startOctave + 1) * 12 + offset;
  if (piano.querySelector(`[data-midi="${midi}"]`)) press(e.code, midi);
});
window.addEventListener('keyup', (e) => release(e.code));
window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    releaseAll();
    audio.allNotesOff();
  }
});

let wasCount = octaveCount();
window.addEventListener('resize', () => {
  if (octaveCount() === wasCount) return;
  wasCount = octaveCount();
  render();
});

byId('lower').addEventListener('click', () => {
  startOctave--;
  render();
});
byId('higher').addEventListener('click', () => {
  startOctave++;
  render();
});

const soundButton = byId('sound');
const showSound = () => (soundButton.textContent = `Sound: ${SOUNDS[soundIndex].name}`);
soundButton.addEventListener('click', () => {
  soundIndex = (soundIndex + 1) % SOUNDS.length;
  audio.setVoicePreset(SOUNDS[soundIndex].voice);
  showSound();
});

function toggle(id: string, apply: (on: boolean) => void): void {
  const button = byId(id);
  button.addEventListener('click', () => {
    const on = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(on));
    apply(on);
  });
}
toggle('sustain', (on) => audio.setSustainPedal(on));
toggle('names', (on) => piano.classList.toggle('no-names', !on));

showSound();
render();

const statusLine = byId('audio-status');
audio.onStatus = () => (statusLine.textContent = audio.status);
audio.onStatus();
byId('test').addEventListener('click', () => {
  for (const midi of [60, 64, 67]) {
    audio.noteOn(midi, 0.8);
    window.setTimeout(() => audio.noteOff(midi), 900);
  }
});

const camera = setupCamera({ octave: () => startOctave, audioState: () => audio.state, press, release });
const modeButton = byId('mode');
function showMode(useCamera: boolean): void {
  releaseAll();
  byId('start').hidden = true;
  byId('camera').hidden = !useCamera;
  piano.hidden = useCamera;
  modeButton.textContent = useCamera ? 'Keys' : 'Camera';
  if (useCamera) camera.open();
  else camera.close();
}
modeButton.addEventListener('click', () => showMode(Boolean(byId('camera').hidden)));
byId('go').addEventListener('click', () => {
  audio.unlock();
  showMode(true);
});
byId('go-keys').addEventListener('click', () => showMode(false));

if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    window.addEventListener('load', () => void navigator.serviceWorker.register('./sw.js').catch(() => {}));
  } else {
    // In development an old worker would keep serving old files.
    void navigator.serviceWorker.getRegistrations().then((all) => all.forEach((r) => void r.unregister()));
    if ('caches' in window) void caches.keys().then((keys) => keys.forEach((k) => void caches.delete(k)));
  }
}
