import './style.css';
import { setupCamera } from './camera';
import { PianoAudioEngine } from './core/audioEngine';
import { FINGERS_FOR_HAND, FixedFingerMap, type FingerId } from './core/fingerMapping';
import { InstrumentVoice } from './core/models';
import { PianoKeyboard, type PianoKey } from './core/pianoKeyboard';

const SOUNDS = [
  { voice: InstrumentVoice.CONCERT_GRAND, name: 'Grand' },
  { voice: InstrumentVoice.BRIGHT_STUDIO, name: 'Bright' },
  { voice: InstrumentVoice.FELT_SOFT, name: 'Soft' }
];
const MIN_OCTAVE = 1;
const MAX_OCTAVE = 5;
// Computer keyboard: A row = white keys, W row = black keys, starting at C.
const TYPING_KEYS = [
  'KeyA', 'KeyW', 'KeyS', 'KeyE', 'KeyD', 'KeyF', 'KeyT', 'KeyG',
  'KeyY', 'KeyH', 'KeyU', 'KeyJ', 'KeyK', 'KeyO', 'KeyL', 'KeyP', 'Semicolon'
];

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const piano = byId('piano');
const fingerDock = byId('finger-dock');
const toast = byId('note-toast');
const audio = new PianoAudioEngine();
const fingerMap = new FixedFingerMap();

let startOctave = 4;
let soundIndex = 0;
let toastTimer = 0;
let moveMode = false;

/** Sticky independent ownership map: source/finger id -> active MIDI note. */
const held = new Map<string, number>();

const octaveCount = () => (window.innerWidth > window.innerHeight ? 2 : 1);

function paintKey(midi: number): void {
  const down = [...held.values()].includes(midi);
  piano.querySelector(`[data-midi="${midi}"]`)?.classList.toggle('down', down);
}

function showToast(note: string, label: string, color: string): void {
  toast.textContent = `${note} · ${label}`;
  toast.style.setProperty('--toast-color', color);
  toast.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), 750);
}

function release(source: string): void {
  const midi = held.get(source);
  if (midi === undefined) return;
  held.delete(source);
  if (![...held.values()].includes(midi)) audio.noteOff(midi);
  paintKey(midi);
}

function press(source: string, midi: number): void {
  if (held.get(source) === midi) return;
  release(source);
  held.set(source, midi);
  audio.noteOn(midi, 0.82);
  paintKey(midi);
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

function renderFingerDock(): void {
  const renderGroup = (label: string, hand: 'LEFT' | 'RIGHT') => {
    const group = document.createElement('div');
    group.className = 'hand-group';
    const title = document.createElement('span');
    title.className = 'hand-label';
    title.textContent = label;
    group.append(title);

    for (const spec of FINGERS_FOR_HAND[hand]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'finger-chip';
      btn.dataset.finger = spec.id;
      btn.style.setProperty('--fc', spec.color);

      const note = document.createElement('strong');
      note.textContent = fingerMap.getNoteLabel(spec.id, startOctave);
      const tag = document.createElement('small');
      tag.textContent = spec.shortLabel;
      btn.append(note, tag);

      btn.title = 'Tap to play & cycle note for this finger';
      btn.addEventListener('click', () => {
        fingerMap.cycleNote(spec.id);
        const midi = fingerMap.getMidi(spec.id, startOctave);
        const noteName = fingerMap.getNoteLabel(spec.id, startOctave);
        note.textContent = noteName;
        audio.noteOn(midi, 0.85);
        window.setTimeout(() => audio.noteOff(midi), 420);
        showToast(noteName, `${spec.shortLabel} updated`, spec.color);
      });

      group.append(btn);
    }
    return group;
  };

  fingerDock.replaceChildren(
    renderGroup('LEFT', 'LEFT'),
    renderGroup('RIGHT', 'RIGHT')
  );
}

function setFingerChipActive(id: FingerId, down: boolean): void {
  fingerDock.querySelector(`[data-finger="${id}"]`)?.classList.toggle('active', down);
}

function render(): void {
  releaseAll();
  const count = octaveCount();
  startOctave = Math.min(startOctave, MAX_OCTAVE);
  const keyboard = new PianoKeyboard(startOctave, count);
  piano.replaceChildren(
    ...keyboard.whiteKeys.map(keyElement),
    ...keyboard.blackKeys.map(keyElement)
  );
  byId('range').textContent = `C${startOctave}–C${startOctave + 1}`;
  byId<HTMLButtonElement>('lower').disabled = startOctave <= MIN_OCTAVE;
  byId<HTMLButtonElement>('higher').disabled = startOctave >= MAX_OCTAVE;
  renderFingerDock();
}

function noteAt(x: number, y: number): number | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('.key');
  return el ? Number(el.dataset.midi) : null;
}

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

// Unlock Web Audio across all possible user gesture events.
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
const showSound = () => (soundButton.textContent = SOUNDS[soundIndex].name);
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

const statusDot = byId('audio-dot');
const statusLabel = byId('audio-status');
audio.onStatus = () => {
  statusLabel.textContent = audio.state === 'running' ? 'Ready' : audio.state;
  statusDot.className = `status-dot ${audio.state === 'running' ? 'ok' : audio.state === 'error' ? 'err' : 'wait'}`;
};
audio.onStatus();

byId('test').addEventListener('click', () => {
  const chord = [60, 64, 67];
  for (const midi of chord) {
    audio.noteOn(midi, 0.8);
    window.setTimeout(() => audio.noteOff(midi), 750);
  }
  showToast('C4 · E4 · G4', 'Audio Test', '#38bdf8');
});

const camera = setupCamera({
  octave: () => startOctave,
  fingerMap,
  audioState: () => audio.state,
  press,
  release,
  onFingerState: (id, down) => setFingerChipActive(id, down),
  onPlayed: (note, fingerLabel, color) => showToast(note, fingerLabel, color)
});

const moveBtn = byId('cam-move');
moveBtn.addEventListener('click', () => {
  moveMode = !moveMode;
  moveBtn.setAttribute('aria-pressed', String(moveMode));
  moveBtn.textContent = moveMode ? 'Lock' : 'Move';
  camera.setMoveMode(moveMode);
});
byId('cam-reset').addEventListener('click', () => {
  camera.resetPose();
  showToast('Centered', 'Keyboard', '#f59e0b');
});

const modeButton = byId('mode');
function showMode(useCamera: boolean): void {
  releaseAll();
  byId('start').hidden = true;
  byId('camera').hidden = !useCamera;
  piano.hidden = useCamera;
  fingerDock.hidden = !useCamera;
  modeButton.textContent = useCamera ? 'Keys' : 'Camera';
  if (useCamera) camera.open();
  else camera.close();
}

modeButton.addEventListener('click', () => showMode(Boolean(byId('camera').hidden)));
byId('go').addEventListener('click', () => {
  audio.unlock();
  showMode(true);
});
byId('go-keys').addEventListener('click', () => {
  audio.unlock();
  showMode(false);
});

showSound();
render();

if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    window.addEventListener('load', () => void navigator.serviceWorker.register('./sw.js').catch(() => {}));
  } else {
    void navigator.serviceWorker.getRegistrations().then((all) => all.forEach((r) => void r.unregister()));
    if ('caches' in window) void caches.keys().then((keys) => keys.forEach((k) => void caches.delete(k)));
  }
}
