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
  SurfaceTransformer,
  getCorners
} from './core/homography';
import { InstrumentVoice, clamp, midiToNoteLabel, type Point2D } from './core/models';
import { PianoKeyboard } from './core/pianoKeyboard';
import { PianoMapper, type PianoNoteEvent } from './core/pianoMapper';
import {
  loadRecordings,
  loadSettings,
  saveRecordings,
  saveSettings,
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
  private readonly topHud = document.getElementById('top-hud') as HTMLElement;
  private readonly bottomHud = document.getElementById('bottom-hud') as HTMLElement;
  private readonly statusDot = document.getElementById('status-dot') as HTMLElement;
  private readonly statusLabel = document.getElementById('status-label') as HTMLElement;
  private readonly activeNotePill = document.getElementById('active-note-pill') as HTMLElement;
  private readonly calibrationBanner = document.getElementById('calibration-banner') as HTMLElement;
  private readonly calMessage = document.getElementById('cal-message') as HTMLElement;
  private readonly telemetryStrip = document.getElementById('telemetry-strip') as HTMLElement;
  private readonly metricFps = document.getElementById('metric-fps') as HTMLElement;
  private readonly metricInf = document.getElementById('metric-inf') as HTMLElement;
  private readonly metricLat = document.getElementById('metric-lat') as HTMLElement;
  private readonly metricVoices = document.getElementById('metric-voices') as HTMLElement;
  private readonly fingerStatesEl = document.getElementById('finger-states') as HTMLElement;
  private readonly settingsDrawer = document.getElementById('settings-drawer') as HTMLElement;
  private readonly recordingsList = document.getElementById('recordings-list') as HTMLElement;
  private readonly toastEl = document.getElementById('toast') as HTMLElement;

  private readonly renderer: OverlayRenderer;
  private readonly audio = new PianoAudioEngine();
  private readonly landmarker = new HandLandmarkerService();
  private readonly tracker = new FingertipTracker();
  private readonly contactEngine = new ContactDetectionEngine();
  private readonly mapper = new PianoMapper();

  private settings: AppSettings;
  private transformer: SurfaceTransformer;
  private recordings: PerformanceRecording[];

  private stream: MediaStream | null = null;
  private facingMode: 'environment' | 'user' = 'environment';
  private hasCamera = false;
  private isCalibrating = false;
  private showTelemetry = false;
  private draggingCornerIndex: number | null = null;
  private lastViewportRect: VideoViewportRect = { x: 0, y: 0, width: 1, height: 1 };

  private latestHands: DetectedHand[] = [];
  private latestStatuses: FingerContactStatus[] = [];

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
    this.recordings = loadRecordings();
    this.transformer = new SurfaceTransformer(this.settings.calibration);

    this.applySettingsToEngines();
    this.syncSettingsUI();
    this.renderRecordingsList();
    this.bindEvents();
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
    this.transformer = new SurfaceTransformer(this.settings.calibration);
    this.contactEngine.updateConfig(
      createContactConfigFromPreset(this.settings.sensitivityPreset)
    );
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

    document.querySelectorAll('.voice-chips .chip').forEach((btn) => {
      const v = Number((btn as HTMLElement).dataset.voice);
      btn.classList.toggle('active', v === this.settings.voice);
    });

    document.querySelectorAll('.preset-chips .chip').forEach((btn) => {
      const p = (btn as HTMLElement).dataset.preset as SensitivityPresetName | undefined;
      btn.classList.toggle('active', p === this.settings.sensitivityPreset);
    });
  }

  private persistSettings(): void {
    saveSettings(this.settings);
  }

  private bindEvents(): void {
    document.getElementById('btn-start-camera')?.addEventListener('click', () => {
      void this.startCameraExperience();
    });

    document.getElementById('btn-touch-only')?.addEventListener('click', () => {
      this.audio.unlock();
      this.hasCamera = false;
      this.enterStudioUI('Touch Mode');
      this.setStatus('live', 'Touch Mode');
      this.showToast('Tap or slide directly on the keys to play.');
    });

    const btnCal = document.getElementById('btn-mode-calibrate')!;
    btnCal.addEventListener('click', () => this.toggleCalibration());
    document.getElementById('btn-cal-done')?.addEventListener('click', () => {
      if (this.isCalibrating) this.toggleCalibration();
    });
    document.getElementById('btn-cal-reset')?.addEventListener('click', () => {
      this.settings.calibration = { ...DEFAULT_CALIBRATION };
      this.transformer = new SurfaceTransformer(this.settings.calibration);
      this.syncSettingsUI();
      this.updateCalibrationBanner();
      this.persistSettings();
      this.showToast('Corners reset to default trapezoid.');
    });

    document.getElementById('btn-flip-camera')?.addEventListener('click', () => {
      void this.flipCamera();
    });

    document.getElementById('btn-record')?.addEventListener('click', () => {
      this.toggleRecording();
    });

    document.getElementById('btn-settings')?.addEventListener('click', () => {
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
        const val = Number((e.target as HTMLInputElement).value);
        this.settings.calibration[key] = val;
        this.transformer = new SurfaceTransformer(this.settings.calibration);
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

    // Stop stuck notes when tab backgrounds
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.dispatchNoteEvents(this.mapper.releaseAll(performance.now()));
        this.audio.allNotesOff();
      }
    });
  }

  private async startCameraExperience(): Promise<void> {
    this.audio.unlock();
    this.welcomeStatus.textContent = 'Requesting camera permission…';

    try {
      await this.startCameraStream(this.facingMode);
      this.hasCamera = true;
      this.enterStudioUI('Loading AI…');
      this.setStatus('loading', 'Loading AI…');

      await this.landmarker.init((msg) => {
        this.setStatus('loading', msg.replace('…', ''));
      });

      this.setStatus('live', `Tracking (${this.landmarker.getDelegate()})`);
      this.showToast('Camera & HandLandmarker ready! Tap Calibrate to align corners.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start camera.';
      this.welcomeStatus.textContent = `${msg} You can still use Touch-Only Mode.`;
      this.setStatus('error', 'Camera Error');
    }
  }

  private async startCameraStream(facing: 'environment' | 'user'): Promise<void> {
    this.stopCameraStream();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera requires HTTPS or localhost on iPhone Safari.');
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

    // Auto-mirror front camera for natural feel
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
      this.setStatus('live', `Tracking (${this.landmarker.getDelegate()})`);
    } catch {
      this.setStatus('error', 'Flip Failed');
      this.showToast('Could not switch camera.');
    }
  }

  private enterStudioUI(initialLabel: string): void {
    this.welcomeOverlay.classList.add('hidden');
    this.topHud.classList.remove('hidden');
    this.bottomHud.classList.remove('hidden');
    this.statusLabel.textContent = initialLabel;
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
    } else {
      this.persistSettings();
      this.showToast(this.transformer.quality.message);
    }
  }

  private updateCalibrationBanner(): void {
    const q = this.transformer.quality;
    this.calMessage.textContent = q.message;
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
      const corners = getCorners(this.settings.calibration).map((c) =>
        normToCanvas(c, this.lastViewportRect)
      );
      let bestIdx = -1;
      let bestDist = 42;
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

    // Direct touch / mouse piano play
    const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
    const kbPos = this.transformer.cameraToKeyboard(norm);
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

    if (this.isCalibrating && this.draggingCornerIndex !== null) {
      const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
      const clamped: Point2D = {
        x: clamp(norm.x, 0.01, 0.99),
        y: clamp(norm.y, 0.05, 0.98)
      };
      const cal = this.settings.calibration;
      if (this.draggingCornerIndex === 0) cal.topLeft = clamped;
      else if (this.draggingCornerIndex === 1) cal.topRight = clamped;
      else if (this.draggingCornerIndex === 2) cal.bottomRight = clamped;
      else if (this.draggingCornerIndex === 3) cal.bottomLeft = clamped;

      this.transformer = new SurfaceTransformer(cal);
      this.updateCalibrationBanner();
      return;
    }

    if (!this.isCalibrating && (e.buttons > 0 || e.pointerType === 'touch')) {
      const norm = canvasToNorm(pt.x, pt.y, this.lastViewportRect);
      const kbPos = this.transformer.cameraToKeyboard(norm);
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
        this.showToast(`Saved "${rec.name}" (${rec.events.filter((e) => e.type === 'noteOn').length} notes).`);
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
      this.lastViewportRect = this.hasCamera
        ? computeCoverRect(width, height, this.video.videoWidth, this.video.videoHeight)
        : { x: 0, y: 0, width, height };

      // Run MediaPipe + FingertipTracker + 6-State Contact Detection + PianoMapper
      if (this.hasCamera && this.landmarker.isReady() && !this.isCalibrating) {
        const frame = this.landmarker.detectFrame(this.video, nowMs, this.settings.mirrorCamera);
        if (frame) {
          this.lastInferenceMs = frame.inferenceTimeMs;
          this.latestHands = frame.hands;

          const tPipe = performance.now();
          const tips = this.tracker.update(frame);
          const { events, statuses } = this.contactEngine.processFrame(
            tips,
            this.transformer,
            nowMs
          );
          this.latestStatuses = statuses;

          const noteEvents: PianoNoteEvent[] = [];
          for (const ev of events) {
            if (ev.type === 'contactStart') {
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
          const handPoints = frame.hands.flatMap((h) => [
            h.imageLandmarks[0],
            h.imageLandmarks[8],
            h.imageLandmarks[12],
            h.imageLandmarks[16],
            h.imageLandmarks[20]
          ]).filter((p): p is NonNullable<typeof p> => Boolean(p));
          const avgConf =
            frame.hands.length > 0
              ? frame.hands.reduce((acc, h) => acc + h.confidence, 0) / frame.hands.length
              : 0;
          const guidance = evaluateFramingGuidance(
            this.transformer.quality,
            handPoints,
            frame.hands.length,
            avgConf
          );
          if (guidance.isOptimal) {
            this.setStatus('live', `Ready · ${this.settings.octaveCount} oct`);
          } else if (guidance.status === 'CALIBRATION_INVALID') {
            this.setStatus('error', guidance.message);
          } else {
            this.setStatus('loading', guidance.message);
          }
        }
      }

      // Render overlay canvas
      this.renderer.render(
        {
          transformer: this.transformer,
          keyboard: this.mapper.getKeyboard(),
          activeNotes: this.mapper.getActiveMidiNotes(),
          hands: this.latestHands,
          fingerStatuses: this.latestStatuses,
          isCalibrating: this.isCalibrating,
          draggingCornerIndex: this.draggingCornerIndex,
          showLabels: this.settings.showLabels,
          showSkeleton: this.settings.showSkeleton,
          hasCamera: this.hasCamera
        },
        this.lastViewportRect
      );

      // Update FPS & telemetry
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
    this.metricFps.textContent = String(Math.round(this.currentFps));
    this.metricInf.textContent = this.lastInferenceMs.toFixed(1);
    this.metricLat.textContent = (this.lastInferenceMs + this.lastPipelineMs).toFixed(1);
    this.metricVoices.textContent = String(this.audio.getActiveVoiceCount());

    const leftPresence = this.tracker.getHandPresence('LEFT');
    const rightPresence = this.tracker.getHandPresence('RIGHT');
    const presenceBadges = [
      `<span class="finger-badge" style="background:${PRESENCE_COLORS[leftPresence]}">L:${PRESENCE_SHORT[leftPresence]}</span>`,
      `<span class="finger-badge" style="background:${PRESENCE_COLORS[rightPresence]}">R:${PRESENCE_SHORT[rightPresence]}</span>`
    ];

    const fingerBadges = this.latestStatuses.map((s) => {
      const bg = CONTACT_STATE_COLORS[s.state];
      const side = s.fingerId.handSide === 'LEFT' ? 'L' : 'R';
      const finger = s.fingerId.fingerType[0];
      const rt = s.retriggerCount > 0 ? `×${s.retriggerCount}` : '';
      return `<span class="finger-badge" style="background:${bg}">${side}${finger}:${STATE_SHORT[s.state]}${rt}</span>`;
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
