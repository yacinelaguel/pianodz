import './style.css';
import { PianoAudioEngine } from './core/audioEngine';
import {
  ContactDetectionEngine,
  SENSITIVITY_PRESETS,
  createContactConfig,
  createContactConfigFromPreset,
  type FingerContactStatus,
  type SensitivityPresetName
} from './core/contactDetection';
import { evaluateFramingGuidance } from './core/framingGuidance';
import {
  FingertipTracker,
  type DetectedHand,
  type HandPresenceState
} from './core/fingertipTracker';
import {
  DEFAULT_CALIBRATION,
  FULL_SURFACE_CALIBRATION,
  cloneCalibration,
  computeFullSurfaceCalibration,
  getCorners
} from './core/homography';
import {
  ALL_FINGER_KEYS,
  DEFAULT_FIXED_FINGER_NOTES,
  FINGER_DISPLAY_NAMES,
  INTERACTION_MODE_META,
  getFingerColor,
  getFingerShortLabel,
  type InteractionMode
} from './core/interactionMode';
import { InstrumentVoice, clamp, midiToNoteLabel, type Point2D } from './core/models';
import { PianoKeyboard } from './core/pianoKeyboard';
import { PianoMapper, detectFingerCollisions, type PianoNoteEvent } from './core/pianoMapper';
import {
  createSurfaceProfile,
  evaluateProfileCompatibility,
  type SurfaceProfile
} from './core/surfaceProfile';
import {
  deleteSurfaceProfile,
  loadRecordings,
  loadSettings,
  loadSurfaceProfiles,
  saveRecordings,
  saveSettings,
  upsertSurfaceProfile,
  type AppSettings,
  type PerformanceRecording,
  type RecordedNoteEvent
} from './storage/storage';
import {
  CONTACT_STATE_COLORS,
  OverlayRenderer,
  canvasToNorm,
  computeCoverRect,
  normToCanvas,
  type VideoViewportRect
} from './ui/overlayRenderer';
import { HandLandmarkerService } from './vision/handLandmarker';
import { SurfaceTracker } from './vision/surfaceTracker';

const STATE_SHORT: Record<FingerContactStatus['state'], string> = {
  IDLE: 'IDL',
  APPROACHING: 'APP',
  CONTACT_CANDIDATE: 'CND',
  PRESSED: 'PRS',
  RELEASING: 'REL',
  LOST_TRACKING: 'LST'
};

const PRESENCE_SHORT: Record<HandPresenceState, string> = {
  VISIBLE: 'VIS',
  TEMPORARILY_MISSING: 'MISS',
  OUT_OF_FRAME: 'OUT',
  REACQUIRING: 'REACQ'
};

const PRESENCE_COLORS: Record<HandPresenceState, string> = {
  VISIBLE: '#22c55e',
  TEMPORARILY_MISSING: '#f59e0b',
  OUT_OF_FRAME: '#64748b',
  REACQUIRING: '#38bdf8'
};

class TouchToneApp {
  private readonly video = document.getElementById('camera-video') as HTMLVideoElement;
  private readonly canvas = document.getElementById('overlay-canvas') as HTMLCanvasElement;
  private readonly welcomeOverlay = document.getElementById('welcome-overlay') as HTMLElement;
  private readonly welcomeStatus = document.getElementById('welcome-status') as HTMLElement;
  private readonly welcomeSurfacesSection = document.getElementById('welcome-surfaces-section') as HTMLElement;
  private readonly welcomeSurfacesList = document.getElementById('welcome-surfaces-list') as HTMLElement;
  private readonly btnResumeLast = document.getElementById('btn-resume-last') as HTMLButtonElement;
  private readonly rotateBanner = document.getElementById('rotate-banner') as HTMLElement;
  private readonly topHud = document.getElementById('top-hud') as HTMLElement;
  private readonly bottomHud = document.getElementById('bottom-hud') as HTMLElement;
  private readonly statusDot = document.getElementById('status-dot') as HTMLElement;
  private readonly statusLabel = document.getElementById('status-label') as HTMLElement;
  private readonly activeNotePill = document.getElementById('active-note-pill') as HTMLElement;
  private readonly calibrationBanner = document.getElementById('calibration-banner') as HTMLElement;
  private readonly calMessage = document.getElementById('cal-message') as HTMLElement;
  private readonly surfaceNameInput = document.getElementById('input-surface-name') as HTMLInputElement;
  private readonly recoveryBanner = document.getElementById('recovery-banner') as HTMLElement;
  private readonly recoveryMessage = document.getElementById('recovery-message') as HTMLElement;
  private readonly telemetryStrip = document.getElementById('telemetry-strip') as HTMLElement;
  private readonly metricFps = document.getElementById('metric-fps') as HTMLElement;
  private readonly metricInf = document.getElementById('metric-inf') as HTMLElement;
  private readonly metricLat = document.getElementById('metric-lat') as HTMLElement;
  private readonly metricVoices = document.getElementById('metric-voices') as HTMLElement;
  private readonly metricMode = document.getElementById('metric-mode') as HTMLElement;
  private readonly metricTrack = document.getElementById('metric-track') as HTMLElement;
  private readonly fingerStatesEl = document.getElementById('finger-states') as HTMLElement;
  private readonly fixedFingerContainer = document.getElementById('fixed-finger-assignments') as HTMLElement;
  private readonly settingsDrawer = document.getElementById('settings-drawer') as HTMLElement;
  private readonly drawerSurfacesList = document.getElementById('drawer-surfaces-list') as HTMLElement;
  private readonly recordingsList = document.getElementById('recordings-list') as HTMLElement;
  private readonly toastEl = document.getElementById('toast') as HTMLElement;

  private readonly renderer: OverlayRenderer;
  private readonly audio = new PianoAudioEngine();
  private readonly landmarker = new HandLandmarkerService();
  private readonly tracker = new FingertipTracker();
  private readonly contactEngine = new ContactDetectionEngine();
  private readonly mapper = new PianoMapper();
  private readonly surfaceTracker: SurfaceTracker;

  private settings: AppSettings;
  private profiles: SurfaceProfile[];
  private recordings: PerformanceRecording[];
  private activeSurfaceId: string | null = null;

  private stream: MediaStream | null = null;
  private facingMode: 'environment' | 'user' = 'environment';
  private hasCamera = false;
  private inStudio = false;
  private isCalibrating = false;
  private isPaused = false;
  private showTelemetry = false;
  private draggingCornerIndex: number | null = null;
  private lastViewportRect: VideoViewportRect = { x: 0, y: 0, width: 1, height: 1 };
  private lastCanvasWidth = 0;
  private lastCanvasHeight = 0;
  private wasNoteTriggerAllowed = true;

  private latestHands: DetectedHand[] = [];
  private latestStatuses: FingerContactStatus[] = [];
  private latestAmbiguousFingers = new Set<string>();
  private latestTargetMidi = new Map<string, number>();

  private isRecording = false;
  private recordingStartMs = 0;
  private recordedEvents: RecordedNoteEvent[] = [];
  private playbackTimers: number[] = [];

  private rafId = 0;
  private fpsFrames = 0;
  private fpsLastTime = performance.now();
  private currentFps = 0;
  private lastInferenceMs = 0;
  private lastPipelineMs = 0;
  private toastTimer = 0;

  constructor() {
    this.renderer = new OverlayRenderer(this.canvas);
    this.settings = loadSettings();
    this.profiles = loadSurfaceProfiles();
    this.recordings = loadRecordings();
    this.surfaceTracker = new SurfaceTracker(this.settings.calibration);

    this.applySettingsToEngines();
    this.syncSettingsUI();
    this.renderFixedFingerEditor();
    this.renderSurfacesUI();
    this.renderRecordingsList();
    this.bindEvents();
    this.updateOrientationHint();
    this.registerServiceWorker();
    this.startLoop();
  }

  private registerServiceWorker(): void {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {
          // Non-fatal in dev mode
        });
      });
    }
  }

  private applySettingsToEngines(): void {
    this.surfaceTracker.setBaseCalibration(this.settings.calibration, false);
    this.contactEngine.updateConfig(
      createContactConfigFromPreset(this.settings.sensitivityPreset)
    );
    this.mapper.setFixedFingerNotes(this.settings.fixedFingerNotes);
    this.dispatchNoteEvents(this.mapper.setInteractionMode(this.settings.interactionMode, performance.now()));
    const newKb = new PianoKeyboard(this.settings.startOctave, this.settings.octaveCount);
    this.dispatchNoteEvents(this.mapper.updateKeyboard(newKb, performance.now()));
    this.audio.setVoicePreset(this.settings.voice);
    this.audio.setMasterVolume(this.settings.volume);
    this.audio.setReverbMix(this.settings.reverb);
    this.video.classList.toggle('mirrored', this.settings.mirrorCamera);
    this.updateCalibrationBanner();
  }

  private syncSettingsUI(): void {
    const sens = document.getElementById('input-sensitivity') as HTMLInputElement;
    const sensVal = document.getElementById('val-sensitivity') as HTMLElement;
    sens.value = String(this.settings.sensitivity);
    sensVal.textContent = `${this.settings.sensitivity.toFixed(2)}×`;

    (document.getElementById('select-start-octave') as HTMLSelectElement).value = String(
      this.settings.startOctave
    );
    (document.getElementById('select-octave-count') as HTMLSelectElement).value = String(
      this.settings.octaveCount
    );
    (document.getElementById('toggle-labels') as HTMLInputElement).checked =
      this.settings.showLabels;
    (document.getElementById('toggle-skeleton') as HTMLInputElement).checked =
      this.settings.showSkeleton;
    (document.getElementById('toggle-mirror') as HTMLInputElement).checked =
      this.settings.mirrorCamera;
    (document.getElementById('toggle-lock') as HTMLInputElement).checked =
      this.settings.keyboardLocked;
    (document.getElementById('toggle-fullscreen') as HTMLInputElement).checked =
      this.settings.fullscreenPreferred;

    document.getElementById('btn-lock')?.setAttribute('aria-pressed', String(this.settings.keyboardLocked));
    const lockBtnLabel = document.querySelector('#btn-lock .btn-label');
    if (lockBtnLabel) lockBtnLabel.textContent = this.settings.keyboardLocked ? 'Locked' : 'Lock';

    const vol = document.getElementById('input-volume') as HTMLInputElement;
    vol.value = String(this.settings.volume);
    (document.getElementById('val-volume') as HTMLElement).textContent = `${Math.round(
      this.settings.volume * 100
    )}%`;

    const rev = document.getElementById('input-reverb') as HTMLInputElement;
    rev.value = String(this.settings.reverb);
    (document.getElementById('val-reverb') as HTMLElement).textContent = `${Math.round(
      this.settings.reverb * 100
    )}%`;

    (document.getElementById('input-scale-x') as HTMLInputElement).value = String(
      this.settings.calibration.scaleX
    );
    (document.getElementById('input-scale-y') as HTMLInputElement).value = String(
      this.settings.calibration.scaleY
    );
    (document.getElementById('input-offset-x') as HTMLInputElement).value = String(
      this.settings.calibration.offsetX
    );
    (document.getElementById('input-offset-y') as HTMLInputElement).value = String(
      this.settings.calibration.offsetY
    );

    document.querySelectorAll('.mode-chips .chip').forEach((btn) => {
      const m = (btn as HTMLElement).dataset.mode as InteractionMode | undefined;
      btn.classList.toggle('active', m === this.settings.interactionMode);
    });

    document.querySelectorAll('.voice-chips .chip').forEach((btn) => {
      const v = Number((btn as HTMLElement).dataset.voice);
      btn.classList.toggle('active', v === this.settings.voice);
    });

    document.querySelectorAll('.preset-chips .chip').forEach((btn) => {
      const p = (btn as HTMLElement).dataset.preset as SensitivityPresetName | undefined;
      btn.classList.toggle('active', p === this.settings.sensitivityPreset);
    });
  }

  private renderFixedFingerEditor(): void {
    if (!this.fixedFingerContainer) return;
    this.fixedFingerContainer.innerHTML = '';
    for (const fKey of ALL_FINGER_KEYS) {
      const row = document.createElement('div');
      row.className = 'fixed-finger-row';

      const label = document.createElement('span');
      label.className = 'fixed-finger-label';
      const dot = document.createElement('span');
      dot.className = 'finger-color-dot';
      dot.style.background = getFingerColor(fKey);
      const text = document.createElement('span');
      text.textContent = FINGER_DISPLAY_NAMES[fKey];
      label.append(dot, text);

      const select = document.createElement('select');
      select.setAttribute('aria-label', `${FINGER_DISPLAY_NAMES[fKey]} note`);
      for (let midi = 36; midi <= 84; midi++) {
        const opt = document.createElement('option');
        opt.value = String(midi);
        opt.textContent = midiToNoteLabel(midi);
        if (this.settings.fixedFingerNotes[fKey] === midi) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        const nextMidi = Number(select.value);
        this.settings.fixedFingerNotes[fKey] = nextMidi;
        this.mapper.setFixedFingerNote(fKey, nextMidi);
        this.persistSettings();
      });

      row.append(label, select);
      this.fixedFingerContainer.appendChild(row);
    }
  }

  private renderSurfacesUI(): void {
    // Welcome quick resume chips
    if (this.profiles.length > 0) {
      this.welcomeSurfacesSection.classList.remove('hidden');
      this.welcomeSurfacesList.innerHTML = '';
      for (const p of this.profiles.slice(0, 6)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'surface-chip-btn';
        chip.textContent = `${p.name} · ${p.octaveCount} oct`;
        chip.addEventListener('click', () => {
          void this.resumeSavedSurface(p, true);
        });
        this.welcomeSurfacesList.appendChild(chip);
      }

      const last =
        this.profiles.find((p) => p.id === this.settings.lastSurfaceId) ?? this.profiles[0];
      if (last) {
        this.btnResumeLast.classList.remove('hidden');
        this.btnResumeLast.textContent = `Resume "${last.name}"`;
      } else {
        this.btnResumeLast.classList.add('hidden');
      }
    } else {
      this.welcomeSurfacesSection.classList.add('hidden');
      this.btnResumeLast.classList.add('hidden');
    }

    // Drawer Smart Surface Memory list
    if (this.profiles.length === 0) {
      this.drawerSurfacesList.innerHTML =
        '<p class="empty-msg">No saved surfaces yet. Open Calibrate and tap Save.</p>';
      return;
    }

    this.drawerSurfacesList.innerHTML = '';
    for (const p of this.profiles) {
      const item = document.createElement('div');
      item.className = 'recording-item';
      const tracked = p.referenceSignature && p.referenceSignature.features.length >= 4;
      const meta = document.createElement('div');
      meta.className = 'recording-meta';
      const title = document.createElement('strong');
      title.textContent = `${p.name}${p.id === this.activeSurfaceId ? ' (Active)' : ''}`;
      const sub = document.createElement('span');
      sub.textContent = `${p.octaveCount} oct · ${tracked ? 'Tracked' : 'Static'} · Q:${Math.round(
        p.qualityScore * 100
      )}%`;
      meta.append(title, sub);

      const actions = document.createElement('div');
      actions.className = 'item-actions';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'btn btn-small btn-primary';
      loadBtn.textContent = 'Load';
      loadBtn.addEventListener('click', () => {
        this.loadProfileIntoSession(p);
        this.settingsDrawer.classList.add('hidden');
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-small btn-danger';
      delBtn.textContent = 'Del';
      delBtn.addEventListener('click', () => {
        this.profiles = deleteSurfaceProfile(p.id);
        if (this.activeSurfaceId === p.id) this.activeSurfaceId = null;
        if (this.settings.lastSurfaceId === p.id) {
          this.settings.lastSurfaceId = this.profiles[0]?.id ?? null;
          this.persistSettings();
        }
        this.renderSurfacesUI();
        this.showToast(`Removed "${p.name}".`);
      });

      actions.append(loadBtn, delBtn);
      item.append(meta, actions);
      this.drawerSurfacesList.appendChild(item);
    }
  }

  private persistSettings(): void {
    saveSettings(this.settings);
  }

  private bindEvents(): void {
    this.btnResumeLast.addEventListener('click', () => {
      const target =
        this.profiles.find((p) => p.id === this.settings.lastSurfaceId) ?? this.profiles[0];
      if (target) void this.resumeSavedSurface(target, true);
    });

    document.getElementById('btn-start-camera')?.addEventListener('click', () => {
      void this.startCameraExperience();
    });

    document.getElementById('btn-touch-only')?.addEventListener('click', () => {
      this.enterTouchOnlyMode();
    });

    document.getElementById('btn-exit')?.addEventListener('click', () => {
      this.exitToHome();
    });

    const btnPause = document.getElementById('btn-pause')!;
    btnPause.addEventListener('click', () => {
      this.isPaused = !this.isPaused;
      btnPause.setAttribute('aria-pressed', String(this.isPaused));
      const label = btnPause.querySelector('.btn-label');
      if (label) label.textContent = this.isPaused ? 'Resume' : 'Pause';
      if (this.isPaused) {
        this.dispatchNoteEvents(this.mapper.releaseAll(performance.now()));
        this.audio.allNotesOff();
        this.setStatus('loading', 'Paused');
      } else {
        this.setStatus('live', 'Ready');
      }
    });

    const btnLock = document.getElementById('btn-lock')!;
    btnLock.addEventListener('click', () => {
      this.setKeyboardLocked(!this.settings.keyboardLocked);
    });

    const btnFullscreen = document.getElementById('btn-fullscreen')!;
    btnFullscreen.addEventListener('click', () => {
      void this.toggleFullscreen();
    });

    const btnCal = document.getElementById('btn-mode-calibrate')!;
    btnCal.addEventListener('click', () => this.toggleCalibration());

    document.getElementById('btn-cal-done')?.addEventListener('click', () => {
      if (this.isCalibrating) this.toggleCalibration();
    });

    document.getElementById('btn-cal-full')?.addEventListener('click', () => {
      if (this.settings.keyboardLocked) {
        this.showToast('Unlock keyboard position first.');
        return;
      }
      this.applyAdaptiveFullSurface();
      this.updateCalibrationBanner();
      this.persistSettings();
      this.showToast('Expanded piano to fill the usable screen.');
    });

    document.getElementById('btn-cal-reset')?.addEventListener('click', () => {
      if (this.settings.keyboardLocked) {
        this.showToast('Unlock keyboard position first.');
        return;
      }
      this.settings.calibration = cloneCalibration(
        this.hasCamera ? DEFAULT_CALIBRATION : FULL_SURFACE_CALIBRATION
      );
      this.surfaceTracker.setBaseCalibration(this.settings.calibration, true);
      this.syncSettingsUI();
      this.updateCalibrationBanner();
      this.persistSettings();
      this.showToast('Corners reset to default full-surface layout.');
    });

    document.getElementById('btn-cal-save')?.addEventListener('click', () => {
      this.saveCurrentSurfaceProfile();
    });

    document.getElementById('btn-recovery-reacquire')?.addEventListener('click', () => {
      if (this.hasCamera) {
        const sig = this.surfaceTracker.captureReference(
          this.video,
          this.settings.mirrorCamera,
          this.settings.calibration
        );
        if (sig) {
          this.recoveryBanner.classList.add('hidden');
          this.showToast('Surface re-locked at current camera position.');
        }
      }
    });

    document.getElementById('btn-recovery-recal')?.addEventListener('click', () => {
      this.recoveryBanner.classList.add('hidden');
      this.setKeyboardLocked(false);
      if (!this.isCalibrating) this.toggleCalibration();
    });

    document.getElementById('btn-flip-camera')?.addEventListener('click', () => {
      void this.flipCamera();
    });

    document.getElementById('btn-record')?.addEventListener('click', () => {
      this.toggleRecording();
    });

    document.getElementById('btn-settings')?.addEventListener('click', () => {
      this.renderSurfacesUI();
      this.settingsDrawer.classList.remove('hidden');
    });
    document.getElementById('btn-close-settings')?.addEventListener('click', () => {
      this.settingsDrawer.classList.add('hidden');
    });

    const btnSustain = document.getElementById('btn-sustain')!;
    btnSustain.addEventListener('click', () => {
      const next = btnSustain.getAttribute('aria-pressed') !== 'true';
      btnSustain.setAttribute('aria-pressed', String(next));
      this.audio.setSustainPedal(next);
    });

    document.querySelectorAll('.mode-chips .chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = (btn as HTMLElement).dataset.mode as InteractionMode | undefined;
        if (!m || !(m in INTERACTION_MODE_META)) return;
        this.settings.interactionMode = m;
        this.dispatchNoteEvents(this.mapper.setInteractionMode(m, performance.now()));
        this.syncSettingsUI();
        this.persistSettings();
        this.showToast(`${INTERACTION_MODE_META[m].label}: ${INTERACTION_MODE_META[m].description}`);
      });
    });

    document.getElementById('btn-reset-fixed-notes')?.addEventListener('click', () => {
      this.settings.fixedFingerNotes = { ...DEFAULT_FIXED_FINGER_NOTES };
      this.mapper.setFixedFingerNotes(this.settings.fixedFingerNotes);
      this.renderFixedFingerEditor();
      this.persistSettings();
      this.showToast('Fixed Finger assignments reset to default C4-G4 / C5-G5.');
    });

    const btnDebug = document.getElementById('btn-telemetry-toggle')!;
    btnDebug.addEventListener('click', () => {
      this.showTelemetry = !this.showTelemetry;
      btnDebug.setAttribute('aria-pressed', String(this.showTelemetry));
      this.telemetryStrip.classList.toggle('hidden', !this.showTelemetry);
    });

    document.querySelectorAll('.voice-chips .chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = Number((btn as HTMLElement).dataset.voice) as InstrumentVoice;
        this.settings.voice = v;
        this.audio.unlock();
        this.audio.setVoicePreset(v);
        document.querySelectorAll('.voice-chips .chip').forEach((el) => {
          el.classList.toggle('active', el === btn);
        });
        this.persistSettings();
      });
    });

    document.querySelectorAll('.preset-chips .chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = (btn as HTMLElement).dataset.preset as SensitivityPresetName | undefined;
        if (!preset || !(preset in SENSITIVITY_PRESETS)) return;
        this.settings.sensitivityPreset = preset;
        this.settings.sensitivity = SENSITIVITY_PRESETS[preset].sensitivityMultiplier;
        this.contactEngine.updateConfig(createContactConfigFromPreset(preset));
        this.syncSettingsUI();
        this.persistSettings();
        this.showToast(`Feel set to ${SENSITIVITY_PRESETS[preset].label}.`);
      });
    });

    // Settings drawer inputs
    document.getElementById('input-sensitivity')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.sensitivity = val;
      document.getElementById('val-sensitivity')!.textContent = `${val.toFixed(2)}×`;
      this.contactEngine.updateConfig(createContactConfig(val));
      this.persistSettings();
    });

    document.getElementById('select-start-octave')?.addEventListener('change', (e) => {
      this.settings.startOctave = Number((e.target as HTMLSelectElement).value);
      this.applySettingsToEngines();
      this.persistSettings();
    });

    document.getElementById('select-octave-count')?.addEventListener('change', (e) => {
      this.settings.octaveCount = Number((e.target as HTMLSelectElement).value);
      if (!this.hasCamera && this.inStudio) {
        this.applyAdaptiveFullSurface();
      }
      this.applySettingsToEngines();
      this.persistSettings();
    });

    document.getElementById('toggle-labels')?.addEventListener('change', (e) => {
      this.settings.showLabels = (e.target as HTMLInputElement).checked;
      this.persistSettings();
    });

    document.getElementById('toggle-skeleton')?.addEventListener('change', (e) => {
      this.settings.showSkeleton = (e.target as HTMLInputElement).checked;
      this.persistSettings();
    });

    document.getElementById('toggle-mirror')?.addEventListener('change', (e) => {
      this.settings.mirrorCamera = (e.target as HTMLInputElement).checked;
      this.video.classList.toggle('mirrored', this.settings.mirrorCamera);
      this.persistSettings();
    });

    document.getElementById('toggle-lock')?.addEventListener('change', (e) => {
      this.setKeyboardLocked((e.target as HTMLInputElement).checked);
    });

    document.getElementById('toggle-fullscreen')?.addEventListener('change', (e) => {
      this.settings.fullscreenPreferred = (e.target as HTMLInputElement).checked;
      this.persistSettings();
    });

    document.getElementById('input-volume')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.volume = val;
      document.getElementById('val-volume')!.textContent = `${Math.round(val * 100)}%`;
      this.audio.setMasterVolume(val);
      this.persistSettings();
    });

    document.getElementById('input-reverb')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.reverb = val;
      document.getElementById('val-reverb')!.textContent = `${Math.round(val * 100)}%`;
      this.audio.setReverbMix(val);
      this.persistSettings();
    });

    const bindCalSlider = (id: string, key: 'scaleX' | 'scaleY' | 'offsetX' | 'offsetY') => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        if (this.settings.keyboardLocked) return;
        const val = Number((e.target as HTMLInputElement).value);
        this.settings.calibration[key] = val;
        this.surfaceTracker.setBaseCalibration(this.settings.calibration, false);
        this.persistSettings();
      });
    };
    bindCalSlider('input-scale-x', 'scaleX');
    bindCalSlider('input-scale-y', 'scaleY');
    bindCalSlider('input-offset-x', 'offsetX');
    bindCalSlider('input-offset-y', 'offsetY');

    document.getElementById('btn-clear-recordings')?.addEventListener('click', () => {
      this.recordings = [];
      saveRecordings(this.recordings);
      this.renderRecordingsList();
    });

    // Pointer interactions for 4-corner dragging & direct touch piano playing
    this.canvas.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    this.canvas.addEventListener('pointermove', (e) => this.handlePointerMove(e));
    this.canvas.addEventListener('pointerup', (e) => this.handlePointerUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this.handlePointerUp(e));

    // Resize & orientation handling
    window.addEventListener('resize', () => {
      this.updateOrientationHint();
      if (!this.hasCamera && this.inStudio) {
        this.applyAdaptiveFullSurface();
      }
    });
    window.addEventListener('orientationchange', () => {
      window.setTimeout(() => {
        this.updateOrientationHint();
        if (!this.hasCamera && this.inStudio) {
          this.applyAdaptiveFullSurface();
        }
      }, 120);
    });

    document.addEventListener('fullscreenchange', () => {
      const isFs = Boolean(document.fullscreenElement);
      document.getElementById('btn-fullscreen')?.setAttribute('aria-pressed', String(isFs));
    });

    // Stop stuck notes when tab backgrounds
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.dispatchNoteEvents(this.mapper.releaseAll(performance.now()));
        this.audio.allNotesOff();
      }
    });
  }

  private setKeyboardLocked(locked: boolean): void {
    this.settings.keyboardLocked = locked;
    this.persistSettings();
    this.syncSettingsUI();
    this.showToast(locked ? 'Keyboard position locked.' : 'Keyboard unlocked for adjustment.');
  }

  private updateOrientationHint(): void {
    const isPortrait = window.innerHeight > window.innerWidth;
    this.rotateBanner.classList.toggle('hidden', !(this.inStudio && isPortrait));
  }

  private async tryEnterFullscreenLandscape(): Promise<void> {
    if (!this.settings.fullscreenPreferred) return;
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // iOS Safari / restricted contexts ignore silently
    }
    try {
      const orientation = screen.orientation as ScreenOrientation & {
        lock?: (mode: string) => Promise<void>;
      };
      if (orientation?.lock) {
        await orientation.lock('landscape');
      }
    } catch {
      // Not supported on desktop or iOS Safari
    }
  }

  private async toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
        await this.tryEnterFullscreenLandscape();
      }
    } catch {
      this.showToast('Use Add to Home Screen for fullscreen on Safari.');
    }
  }

  private applyAdaptiveFullSurface(): void {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.settings.calibration = computeFullSurfaceCalibration(
      w,
      h,
      this.settings.octaveCount,
      46,
      46,
      6
    );
    this.surfaceTracker.setBaseCalibration(this.settings.calibration, true);
    this.syncSettingsUI();
  }

  private enterTouchOnlyMode(): void {
    this.audio.unlock();
    this.hasCamera = false;
    this.isPaused = false;
    this.stopCameraStream();
    this.enterStudioUI('Full-Screen Piano');
    this.applyAdaptiveFullSurface();
    this.setStatus('live', 'Touch Piano');
    this.recoveryBanner.classList.add('hidden');
    if (this.settings.fullscreenPreferred) {
      void this.tryEnterFullscreenLandscape();
    }
    this.showToast('Tap or slide directly across the full-screen keys.');
  }

  private exitToHome(): void {
    this.dispatchNoteEvents(this.mapper.releaseAll(performance.now()));
    this.audio.allNotesOff();
    this.stopCameraStream();
    this.hasCamera = false;
    this.inStudio = false;
    this.isCalibrating = false;
    this.isPaused = false;
    this.welcomeOverlay.classList.remove('hidden');
    this.topHud.classList.add('hidden');
    this.bottomHud.classList.add('hidden');
    this.calibrationBanner.classList.add('hidden');
    this.recoveryBanner.classList.add('hidden');
    this.telemetryStrip.classList.add('hidden');
    this.settingsDrawer.classList.add('hidden');
    this.rotateBanner.classList.add('hidden');
    this.renderSurfacesUI();
  }

  private async resumeSavedSurface(profile: SurfaceProfile, withCamera: boolean): Promise<void> {
    this.loadProfileIntoSession(profile);
    if (withCamera) {
      await this.startCameraExperience(profile);
    }
  }

  private loadProfileIntoSession(profile: SurfaceProfile): void {
    const aspect =
      this.hasCamera && this.video.videoHeight > 0
        ? this.video.videoWidth / this.video.videoHeight
        : window.innerWidth / Math.max(1, window.innerHeight);

    const compat = evaluateProfileCompatibility(profile, aspect);
    this.activeSurfaceId = profile.id;
    this.settings.lastSurfaceId = profile.id;
    this.settings.calibration = cloneCalibration(profile.calibration);
    this.settings.startOctave = profile.startOctave;
    this.settings.octaveCount = profile.octaveCount;
    this.settings.sensitivityPreset = profile.sensitivityPreset;
    this.settings.sensitivity = profile.sensitivity;
    this.settings.keyboardLocked = profile.isLocked;

    this.surfaceTracker.setBaseCalibration(profile.calibration, false);
    this.surfaceTracker.loadReference(profile.referenceSignature);

    profile.lastUsedAt = new Date().toISOString();
    this.profiles = upsertSurfaceProfile(profile);

    this.applySettingsToEngines();
    this.syncSettingsUI();
    this.persistSettings();
    this.renderSurfacesUI();

    if (!compat.compatible) {
      this.recoveryMessage.textContent = compat.reason;
      this.recoveryBanner.classList.remove('hidden');
      this.showToast(compat.reason);
    } else {
      this.recoveryBanner.classList.add('hidden');
      this.showToast(`Loaded "${profile.name}".`);
    }
  }

  private saveCurrentSurfaceProfile(): void {
    const quality = this.surfaceTracker.getEffectiveTransformer().quality;
    if (!quality.isValid) {
      this.showToast(quality.message);
      return;
    }

    const name =
      this.surfaceNameInput.value.trim() ||
      this.profiles.find((p) => p.id === this.activeSurfaceId)?.name ||
      `Table ${this.profiles.length + 1}`;

    const refSig = this.hasCamera
      ? this.surfaceTracker.captureReference(
          this.video,
          this.settings.mirrorCamera,
          this.settings.calibration
        ) ?? undefined
      : undefined;

    const aspect =
      this.hasCamera && this.video.videoHeight > 0
        ? this.video.videoWidth / this.video.videoHeight
        : window.innerWidth / Math.max(1, window.innerHeight);

    const existing = this.profiles.find((p) => p.name.toLowerCase() === name.toLowerCase());
    const profile = createSurfaceProfile({
      id: existing?.id,
      name,
      calibration: this.settings.calibration,
      startOctave: this.settings.startOctave,
      octaveCount: this.settings.octaveCount,
      sensitivityPreset: this.settings.sensitivityPreset,
      sensitivity: this.settings.sensitivity,
      aspectRatio: aspect,
      isLocked: true,
      referenceSignature: refSig
    });

    this.profiles = upsertSurfaceProfile(profile);
    this.activeSurfaceId = profile.id;
    this.settings.lastSurfaceId = profile.id;
    this.settings.keyboardLocked = true;
    this.persistSettings();
    this.syncSettingsUI();
    this.renderSurfacesUI();

    const refNote =
      refSig && refSig.features.length >= 4
        ? ` (${refSig.features.length} tracking features)`
        : '';
    this.showToast(`Saved "${profile.name}" locally${refNote}.`);
  }

  private async startCameraExperience(resumeProfile?: SurfaceProfile): Promise<void> {
    this.audio.unlock();
    this.welcomeStatus.textContent = 'Requesting camera permission…';

    try {
      await this.startCameraStream(this.facingMode);
      this.hasCamera = true;
      this.isPaused = false;
      this.enterStudioUI('Loading AI…');
      this.setStatus('loading', 'Loading AI…');
      if (this.settings.fullscreenPreferred) {
        void this.tryEnterFullscreenLandscape();
      }

      if (resumeProfile) {
        this.loadProfileIntoSession(resumeProfile);
      }

      await this.landmarker.init((msg) => {
        this.setStatus('loading', msg.replace('…', ''));
      });

      this.setStatus('live', `Ready · ${this.settings.octaveCount} oct`);
      this.showToast(
        resumeProfile
          ? `Resumed "${resumeProfile.name}". Point camera at your table.`
          : 'Camera ready! Tap Calibrate to fit & save your table.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start camera.';
      this.welcomeStatus.textContent = `${msg} You can still use Full-Screen Touch Piano.`;
      this.setStatus('error', 'Camera Error');
    }
  }

  private async startCameraStream(facing: 'environment' | 'user'): Promise<void> {
    this.stopCameraStream();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera requires HTTPS or localhost.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facing },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60, min: 24 }
      },
      audio: false
    });

    this.stream = stream;
    this.video.srcObject = stream;
    this.video.muted = true;
    this.video.playsInline = true;
    await this.video.play();

    this.settings.mirrorCamera = facing === 'user';
    this.video.classList.toggle('mirrored', this.settings.mirrorCamera);
    (document.getElementById('toggle-mirror') as HTMLInputElement).checked =
      this.settings.mirrorCamera;
  }

  private stopCameraStream(): void {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  private async flipCamera(): Promise<void> {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    if (!this.hasCamera) {
      await this.startCameraExperience();
      return;
    }
    try {
      this.setStatus('loading', 'Switching…');
      await this.startCameraStream(this.facingMode);
      this.tracker.reset();
      this.contactEngine.reset();
      this.surfaceTracker.resetOffset();
      this.setStatus('live', `Ready · ${this.settings.octaveCount} oct`);
    } catch {
      this.setStatus('error', 'Flip Failed');
      this.showToast('Could not switch camera.');
    }
  }

  private enterStudioUI(initialLabel: string): void {
    this.inStudio = true;
    this.welcomeOverlay.classList.add('hidden');
    this.topHud.classList.remove('hidden');
    this.bottomHud.classList.remove('hidden');
    this.statusLabel.textContent = initialLabel;
    this.updateOrientationHint();
  }

  private setStatus(state: 'live' | 'loading' | 'error', text: string): void {
    this.statusDot.className = `status-dot ${state}`;
    this.statusLabel.textContent = text;
  }

  private toggleCalibration(): void {
    this.isCalibrating = !this.isCalibrating;
    const btn = document.getElementById('btn-mode-calibrate')!;
    btn.setAttribute('aria-pressed', String(this.isCalibrating));
    this.calibrationBanner.classList.toggle('hidden', !this.isCalibrating);
    this.updateCalibrationBanner();

    if (this.isCalibrating) {
      this.dispatchNoteEvents(this.mapper.releaseAll(performance.now()));
      const currentName = this.profiles.find((p) => p.id === this.activeSurfaceId)?.name ?? '';
      if (currentName && !this.surfaceNameInput.value) {
        this.surfaceNameInput.value = currentName;
      }
      if (this.settings.keyboardLocked) {
        this.showToast('Tap Lock to unlock corner dragging.');
      }
    } else {
      this.surfaceTracker.setBaseCalibration(this.settings.calibration, false);
      if (this.hasCamera && this.activeSurfaceId) {
        this.surfaceTracker.captureReference(
          this.video,
          this.settings.mirrorCamera,
          this.settings.calibration
        );
      }
      this.persistSettings();
      this.showToast(this.surfaceTracker.getEffectiveTransformer().quality.message);
    }
  }

  private updateCalibrationBanner(): void {
    const q = this.surfaceTracker.getEffectiveTransformer().quality;
    this.calMessage.textContent = this.settings.keyboardLocked
      ? `${q.message} (Locked — unlock to drag)`
      : q.message;
    this.calMessage.style.color = q.isValid ? '#cbd5e1' : '#fca5a5';
  }

  private handlePointerDown(e: PointerEvent): void {
    this.audio.unlock();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Some iOS Safari versions throw InvalidStateError on stale pointer IDs
    }
    const pt = this.pointerToCanvas(e);

    if (this.isCalibrating) {
      if (this.settings.keyboardLocked) {
        this.showToast('Keyboard position is locked.');
        return;
      }
      const corners = getCorners(this.settings.calibration).map((c) =>
        normToCanvas(c, this.lastViewportRect)
      );
      let bestIdx = -1;
      let bestDist = 48;
      corners.forEach((c, idx) => {
        const d = Math.hypot(c.x - pt.x, c.y - pt.y);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) {
        this.draggingCornerIndex = bestIdx;
      }
      return;
    }

    if (this.isPaused) return;

    // Direct touch / mouse piano play through the single authoritative SurfaceTransformer
    const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
    const kbPos = this.surfaceTracker.getEffectiveTransformer().cameraToKeyboard(norm);
    if (!kbPos) return;
    const velocity = clamp(0.45 + (e.pressure > 0 ? e.pressure * 0.5 : 0.35), 0.25, 1.0);
    const events = this.mapper.onPressed(
      `ptr_${e.pointerId}`,
      kbPos.x,
      kbPos.y,
      velocity,
      performance.now()
    );
    this.dispatchNoteEvents(events);
  }

  private handlePointerMove(e: PointerEvent): void {
    const pt = this.pointerToCanvas(e);

    if (this.isCalibrating && this.draggingCornerIndex !== null && !this.settings.keyboardLocked) {
      const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
      const clamped: Point2D = {
        x: clamp(norm.x, 0.005, 0.995),
        y: clamp(norm.y, 0.04, 0.99)
      };
      const cal = this.settings.calibration;
      if (this.draggingCornerIndex === 0) cal.topLeft = clamped;
      else if (this.draggingCornerIndex === 1) cal.topRight = clamped;
      else if (this.draggingCornerIndex === 2) cal.bottomRight = clamped;
      else if (this.draggingCornerIndex === 3) cal.bottomLeft = clamped;

      this.surfaceTracker.setBaseCalibration(cal, false);
      this.updateCalibrationBanner();
      return;
    }

    if (!this.isCalibrating && !this.isPaused && (e.buttons > 0 || e.pointerType === 'touch')) {
      const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
      const kbPos = this.surfaceTracker.getEffectiveTransformer().cameraToKeyboard(norm);
      if (!kbPos) return;
      const events = this.mapper.onSlide(
        `ptr_${e.pointerId}`,
        kbPos.x,
        kbPos.y,
        0.72,
        performance.now()
      );
      this.dispatchNoteEvents(events);
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (this.draggingCornerIndex !== null) {
      this.draggingCornerIndex = null;
      this.persistSettings();
      return;
    }
    const events = this.mapper.onReleased(`ptr_${e.pointerId}`, performance.now());
    this.dispatchNoteEvents(events);
  }

  private pointerToCanvas(e: PointerEvent): Point2D {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private dispatchNoteEvents(events: readonly PianoNoteEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'noteOn') {
        this.audio.noteOn(ev.midiNote, ev.velocity);
        this.activeNotePill.textContent = midiToNoteLabel(ev.midiNote);
        if (this.isRecording) {
          this.recordedEvents.push({
            type: 'noteOn',
            midiNote: ev.midiNote,
            velocity: ev.velocity,
            offsetMs: Math.round(ev.timestampMs - this.recordingStartMs)
          });
        }
      } else {
        this.audio.noteOff(ev.midiNote);
        if (this.isRecording) {
          this.recordedEvents.push({
            type: 'noteOff',
            midiNote: ev.midiNote,
            velocity: 0,
            offsetMs: Math.round(ev.timestampMs - this.recordingStartMs)
          });
        }
      }
    }

    const active = this.mapper.getActiveMidiNotes();
    if (active.size === 0) {
      this.activeNotePill.textContent = '—';
    }
  }

  private toggleRecording(): void {
    const btn = document.getElementById('btn-record')!;
    if (!this.isRecording) {
      this.isRecording = true;
      this.recordingStartMs = performance.now();
      this.recordedEvents = [];
      btn.setAttribute('aria-pressed', 'true');
      this.showToast('Recording started…');
    } else {
      this.isRecording = false;
      btn.setAttribute('aria-pressed', 'false');
      if (this.recordedEvents.length > 0) {
        const durationMs = this.recordedEvents[this.recordedEvents.length - 1].offsetMs + 400;
        const rec: PerformanceRecording = {
          id: `rec_${Date.now()}`,
          name: `Take ${this.recordings.length + 1}`,
          createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          durationMs,
          events: this.recordedEvents
        };
        this.recordings.unshift(rec);
        saveRecordings(this.recordings);
        this.renderRecordingsList();
        this.showToast(
          `Saved "${rec.name}" (${rec.events.filter((e) => e.type === 'noteOn').length} notes).`
        );
      } else {
        this.showToast('No notes recorded.');
      }
    }
  }

  private renderRecordingsList(): void {
    if (this.recordings.length === 0) {
      this.recordingsList.innerHTML =
        '<p class="empty-msg">No recordings yet. Tap Rec to capture a melody.</p>';
      return;
    }

    this.recordingsList.innerHTML = '';
    for (const rec of this.recordings) {
      const noteCount = rec.events.filter((e) => e.type === 'noteOn').length;
      const item = document.createElement('div');
      item.className = 'recording-item';
      item.innerHTML = `
        <div class="recording-meta">
          <strong>${rec.name}</strong>
          <span>${noteCount} notes · ${(rec.durationMs / 1000).toFixed(1)}s · ${rec.createdAt}</span>
        </div>
        <button class="btn btn-small btn-primary">Play</button>
      `;
      item.querySelector('button')?.addEventListener('click', () => this.playRecording(rec));
      this.recordingsList.appendChild(item);
    }
  }

  private playRecording(rec: PerformanceRecording): void {
    this.audio.unlock();
    this.playbackTimers.forEach((t) => window.clearTimeout(t));
    this.playbackTimers = [];
    this.showToast(`Playing "${rec.name}"…`);
    for (const ev of rec.events) {
      const timer = window.setTimeout(() => {
        if (ev.type === 'noteOn') {
          this.audio.noteOn(ev.midiNote, ev.velocity);
          this.activeNotePill.textContent = midiToNoteLabel(ev.midiNote);
        } else {
          this.audio.noteOff(ev.midiNote);
        }
      }, ev.offsetMs);
      this.playbackTimers.push(timer);
    }
  }

  private startLoop(): void {
    const tick = (nowMs: number) => {
      const { width, height } = this.renderer.resize();
      if (!this.hasCamera && this.inStudio && (width !== this.lastCanvasWidth || height !== this.lastCanvasHeight)) {
        this.lastCanvasWidth = width;
        this.lastCanvasHeight = height;
        this.applyAdaptiveFullSurface();
      } else {
        this.lastCanvasWidth = width;
        this.lastCanvasHeight = height;
      }

      this.lastViewportRect = this.hasCamera
        ? computeCoverRect(width, height, this.video.videoWidth, this.video.videoHeight)
        : { x: 0, y: 0, width, height };

      // 1. Planar surface tracking (camera movement compensation)
      if (this.hasCamera && !this.isCalibrating && !this.isPaused) {
        const trackStatus = this.surfaceTracker.update(this.video, this.settings.mirrorCamera, nowMs);

        if (!trackStatus.canTriggerNotes) {
          if (this.wasNoteTriggerAllowed) {
            this.dispatchNoteEvents(this.mapper.releaseAll(nowMs));
            this.audio.allNotesOff();
            this.wasNoteTriggerAllowed = false;
          }
          this.recoveryMessage.textContent = trackStatus.message;
          this.recoveryBanner.classList.remove('hidden');
          this.setStatus(trackStatus.state === 'LOST' ? 'error' : 'loading', trackStatus.message);
        } else {
          if (!this.wasNoteTriggerAllowed) {
            this.wasNoteTriggerAllowed = true;
            this.recoveryBanner.classList.add('hidden');
          }
        }
      }

      const activeTransformer = this.surfaceTracker.getEffectiveTransformer();
      const trackStatus = this.surfaceTracker.getStatus();

      // 2. Run MediaPipe + FingertipTracker + 6-State Contact Detection + PianoMapper
      if (
        this.hasCamera &&
        this.landmarker.isReady() &&
        !this.isCalibrating &&
        !this.isPaused &&
        trackStatus.canTriggerNotes
      ) {
        const frame = this.landmarker.detectFrame(this.video, nowMs, this.settings.mirrorCamera);
        if (frame) {
          this.lastInferenceMs = frame.inferenceTimeMs;
          this.latestHands = frame.hands;

          const tPipe = performance.now();
          const tips = this.tracker.update(frame);
          this.latestAmbiguousFingers = detectFingerCollisions(
            tips.map((tip) => ({
              sourceKey: tip.fingerId.stableKey,
              position: tip.position,
              confidence: tip.confidence
            }))
          );

          const { events, statuses } = this.contactEngine.processFrame(
            tips,
            activeTransformer,
            nowMs
          );
          this.latestStatuses = statuses;

          this.latestTargetMidi.clear();
          for (const st of statuses) {
            if (st.state === 'LOST_TRACKING') continue;
            const held = this.mapper.activeNoteForFinger(st.fingerId.stableKey);
            if (held !== null) {
              this.latestTargetMidi.set(st.fingerId.stableKey, held);
            } else if (st.keyboardPosition) {
              const target = this.mapper.resolveTargetMidi(
                st.fingerId.stableKey,
                st.keyboardPosition.x,
                st.keyboardPosition.y
              );
              if (target !== null) this.latestTargetMidi.set(st.fingerId.stableKey, target);
            }
          }

          const noteEvents: PianoNoteEvent[] = [];
          for (const ev of events) {
            if (ev.type === 'contactStart') {
              if (this.latestAmbiguousFingers.has(ev.fingerId.stableKey)) {
                continue;
              }
              noteEvents.push(
                ...this.mapper.onPressed(
                  ev.fingerId.stableKey,
                  ev.keyboardPosition.x,
                  ev.keyboardPosition.y,
                  ev.velocity,
                  ev.timestampMs,
                  ev.fingerId
                )
              );
            } else {
              noteEvents.push(
                ...this.mapper.onReleased(ev.fingerId.stableKey, ev.timestampMs, ev.fingerId)
              );
            }
          }
          this.dispatchNoteEvents(noteEvents);
          this.lastPipelineMs = performance.now() - tPipe;

          // Discreet Stand-and-Play framing guidance
          const handPoints = frame.hands
            .flatMap((h) => [
              h.imageLandmarks[0],
              h.imageLandmarks[8],
              h.imageLandmarks[12],
              h.imageLandmarks[16],
              h.imageLandmarks[20]
            ])
            .filter((p): p is NonNullable<typeof p> => Boolean(p));
          const avgConf =
            frame.hands.length > 0
              ? frame.hands.reduce((acc, h) => acc + h.confidence, 0) / frame.hands.length
              : 0;
          const guidance = evaluateFramingGuidance(
            activeTransformer.quality,
            handPoints,
            frame.hands.length,
            avgConf
          );
          if (trackStatus.state === 'COMPENSATED') {
            this.setStatus('live', 'Shifted · Compensated');
          } else if (guidance.isOptimal) {
            this.setStatus('live', `Ready · ${this.settings.octaveCount} oct`);
          } else if (guidance.status === 'CALIBRATION_INVALID') {
            this.setStatus('error', guidance.message);
          } else {
            this.setStatus('loading', guidance.message);
          }
        }
      }

      // 3. Render overlay canvas using the exact same authoritative transformer
      this.renderer.render(
        {
          transformer: activeTransformer,
          keyboard: this.mapper.getKeyboard(),
          activeNotes: this.mapper.getActiveMidiNotes(),
          noteOwners: this.mapper.getNoteOwnerMap(),
          interactionMode: this.settings.interactionMode,
          fixedFingerNotes: this.settings.fixedFingerNotes,
          hands: this.latestHands,
          fingerStatuses: this.latestStatuses,
          ambiguousFingers: this.latestAmbiguousFingers,
          fingerTargetMidi: this.latestTargetMidi,
          isCalibrating: this.isCalibrating,
          isLocked: this.settings.keyboardLocked,
          trackingState: trackStatus.state,
          trackingConfidence: trackStatus.confidence,
          draggingCornerIndex: this.draggingCornerIndex,
          showLabels: this.settings.showLabels,
          showSkeleton: this.settings.showSkeleton,
          showDebugOverlay: this.showTelemetry,
          hasCamera: this.hasCamera
        },
        this.lastViewportRect
      );

      // 4. Update FPS & telemetry
      this.fpsFrames++;
      if (nowMs - this.fpsLastTime >= 400) {
        this.currentFps = (this.fpsFrames * 1000) / (nowMs - this.fpsLastTime);
        this.fpsFrames = 0;
        this.fpsLastTime = nowMs;
        if (this.showTelemetry) this.renderTelemetry();
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private renderTelemetry(): void {
    const t = this.surfaceTracker.getStatus();
    this.metricFps.textContent = String(Math.round(this.currentFps));
    this.metricInf.textContent = this.lastInferenceMs.toFixed(1);
    this.metricLat.textContent = (this.lastInferenceMs + this.lastPipelineMs).toFixed(1);
    this.metricVoices.textContent = String(this.audio.getActiveVoiceCount());
    this.metricMode.textContent = this.settings.interactionMode;
    this.metricTrack.textContent = `${t.state} ${Math.round(t.confidence * 100)}% (${t.inliers}/${t.totalFeatures})`;

    const leftPresence = this.tracker.getHandPresence('LEFT');
    const rightPresence = this.tracker.getHandPresence('RIGHT');
    const presenceBadges = [
      `<span class="finger-badge" style="background:${PRESENCE_COLORS[leftPresence]}">L:${PRESENCE_SHORT[leftPresence]}</span>`,
      `<span class="finger-badge" style="background:${PRESENCE_COLORS[rightPresence]}">R:${PRESENCE_SHORT[rightPresence]}</span>`
    ];

    const fingerBadges = this.latestStatuses.map((s) => {
      const fKey = s.fingerId.stableKey;
      const isAmbiguous = this.latestAmbiguousFingers.has(fKey);
      const owned = this.mapper.activeNoteForFinger(fKey);
      const target = this.latestTargetMidi.get(fKey);
      const noteText =
        owned !== null
          ? `→${midiToNoteLabel(owned)}*`
          : target !== undefined
            ? `→${midiToNoteLabel(target)}`
            : '';
      const conf = `${Math.round(s.contactConfidence * 100)}%`;
      const bg = isAmbiguous ? '#f59e0b' : owned !== null ? getFingerColor(fKey) : CONTACT_STATE_COLORS[s.state];
      const amb = isAmbiguous ? ' ambiguous' : '';
      const ambTag = isAmbiguous ? '!' : '';
      return `<span class="finger-badge${amb}" style="background:${bg}">${getFingerShortLabel(fKey)}:${STATE_SHORT[s.state]} ${conf}${noteText}${ambTag}</span>`;
    });

    this.fingerStatesEl.innerHTML = [...presenceBadges, ...fingerBadges].join('');
  }

  private showToast(message: string): void {
    window.clearTimeout(this.toastTimer);
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('hidden');
    }, 2800);
  }

  destroy(): void {
    cancelAnimationFrame(this.rafId);
    this.stopCameraStream();
    this.landmarker.close();
  }
}

new TouchToneApp();
