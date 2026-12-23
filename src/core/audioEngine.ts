import { InstrumentVoice, clamp, midiToFrequency } from './models';

interface ActiveVoice {
  midiNote: number;
  gainNode: GainNode;
  stopAt: number;
  released: boolean;
  startTime: number;
  cleanupTimer: number;
}

interface VoicePresetParams {
  harmonics: readonly number[];
  decaySecBase: number;
  filterMult: number;
  attackMs: number;
  releaseSec: number;
  detuneCents: number;
  hammerNoiseGain: number;
}

const VOICE_PRESETS: Record<InstrumentVoice, VoicePresetParams> = {
  [InstrumentVoice.CONCERT_GRAND]: {
    harmonics: [1.0, 0.52, 0.28, 0.14, 0.08, 0.04],
    decaySecBase: 2.6,
    filterMult: 7.5,
    attackMs: 4.5,
    releaseSec: 0.28,
    detuneCents: 1.6,
    hammerNoiseGain: 0.085
  },
  [InstrumentVoice.BRIGHT_STUDIO]: {
    harmonics: [1.0, 0.68, 0.42, 0.24, 0.14, 0.08],
    decaySecBase: 2.1,
    filterMult: 11.5,
    attackMs: 2.5,
    releaseSec: 0.22,
    detuneCents: 2.4,
    hammerNoiseGain: 0.12
  },
  [InstrumentVoice.FELT_SOFT]: {
    harmonics: [1.0, 0.34, 0.14, 0.06, 0.02],
    decaySecBase: 2.9,
    filterMult: 3.8,
    attackMs: 11.0,
    releaseSec: 0.42,
    detuneCents: 0.9,
    hammerNoiseGain: 0.03
  }
};

/**
 * Polyphonic Web Audio API Piano Synthesizer with:
 *  - Multi-harmonic additive synthesis + subtle string detune (piano unison chorus)
 *  - Filtered hammer-strike noise transient scaled by tap velocity
 *  - Key-tracked lowpass damping & natural pitch-dependent decay
 *  - Generated concert-hall convolution reverb
 *  - Soft-knee dynamics compressor to prevent clipping on big chords
 *  - iPhone Safari AudioContext unlock support
 */
export class PianoAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private hammerBuffer: AudioBuffer | null = null;

  private readonly activeVoices: ActiveVoice[] = [];
  private readonly sustainedNotes = new Set<number>();
  private readonly maxVoices = 24;

  private voicePreset: InstrumentVoice = InstrumentVoice.CONCERT_GRAND;
  private masterVolume = 0.85;
  private reverbMix = 0.24;
  private sustainPedal = false;

  private output: AudioNode | null = null;
  private meter: AnalyserNode | null = null;
  private simple = false;
  private checked = false;
  private error = '';
  private readonly pending = new Set<number>();
  /** Called whenever the audio state may have changed. */
  onStatus: () => void = () => {};

  get state(): string {
    return this.ctx?.state ?? 'not started';
  }

  get status(): string {
    if (this.error) return `Audio: Error: ${this.error}`;
    if (this.ctx?.state !== 'running') return 'Audio: Locked — tap to enable';
    return this.simple ? 'Audio: Ready (simple tone)' : 'Audio: Ready';
  }

  private resume(ctx: AudioContext): Promise<void> {
    return ctx.resume().then(
      () => this.onStatus(),
      (e) => {
        this.error = String(e);
        this.onStatus();
      }
    );
  }

  unlock(): AudioContext {
    if (!this.ctx) {
      // iPhone: play even with the silent switch on.
      const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
      if (session) session.type = 'playback';
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });

      this.ctx.onstatechange = () => this.onStatus();
      this.meter = this.ctx.createAnalyser();
      this.meter.connect(this.ctx.destination);
      this.output = this.meter;
      try {
      const compressor = this.ctx.createDynamicsCompressor();
      compressor.threshold.value = -10;
      compressor.knee.value = 18;
      compressor.ratio.value = 6;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.12;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      this.dryGain = this.ctx.createGain();
      this.wetGain = this.ctx.createGain();
      this.convolver = this.ctx.createConvolver();
      this.convolver.buffer = this.createHallImpulse(this.ctx, 1.9, 2.6);
      this.hammerBuffer = this.createHammerNoiseBuffer(this.ctx);

      this.dryGain.connect(this.masterGain);
      this.wetGain.connect(this.convolver);
      this.convolver.connect(this.masterGain);
      this.masterGain.connect(compressor);
      compressor.connect(this.meter);

      this.applyReverbMix();
      } catch (e) {
        console.error('Piano synth failed, using simple tone', e);
        this.simple = true;
      }
    }

    // Covers 'suspended' and iOS 'interrupted'.
    if (this.ctx.state !== 'running') {
      const tick = this.ctx.createBufferSource();
      tick.buffer = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      tick.connect(this.ctx.destination);
      tick.start();
      void this.resume(this.ctx);
    }
    return this.ctx;
  }

  setVoicePreset(preset: InstrumentVoice): void {
    this.voicePreset = preset;
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = clamp(volume, 0, 1);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.015);
    }
  }

  setReverbMix(mix: number): void {
    this.reverbMix = clamp(mix, 0, 0.65);
    this.applyReverbMix();
  }

  setSustainPedal(down: boolean): void {
    this.sustainPedal = down;
    if (!down) {
      for (const midi of this.sustainedNotes) {
        this.releaseVoiceImmediate(midi);
      }
      this.sustainedNotes.clear();
    }
  }

  getActiveVoiceCount(): number {
    return this.activeVoices.length;
  }

  noteOn(midiNote: number, velocity = 0.75): void {
    try {
      const ctx = this.unlock();
      if (ctx.state === 'running') return this.sound(ctx, midiNote, velocity);
      // Never schedule into a frozen clock: wait until it runs.
      this.pending.add(midiNote);
      void this.resume(ctx).then(() => {
        if (ctx.state !== 'running') return;
        this.sound(ctx, midiNote, velocity);
        if (!this.pending.delete(midiNote)) this.releaseVoiceImmediate(midiNote);
      });
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.onStatus();
    }
  }

  private sound(ctx: AudioContext, midiNote: number, velocity: number): void {
    if (!this.simple) {
      try {
        this.synth(ctx, midiNote, velocity);
        this.checkOutput(midiNote);
        return;
      } catch (e) {
        console.error('Piano synth failed, using simple tone', e);
        this.simple = true;
        this.onStatus();
      }
    }
    this.beep(ctx, midiNote);
  }

  /** Plain oscillator straight to the speakers. */
  private beep(ctx: AudioContext, midiNote: number): void {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = midiToFrequency(midiNote);
    gain.gain.setValueAtTime(0.25, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.9);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.9);
  }

  /** Once: if the first piano note produces no signal, switch to the simple tone. */
  private checkOutput(midiNote: number): void {
    if (this.checked || !this.meter || !this.output) return;
    this.checked = true;
    window.setTimeout(() => {
      const data = new Float32Array(this.meter!.fftSize);
      this.meter!.getFloatTimeDomainData(data);
      if (this.ctx?.state === 'running' && data.every((v) => Math.abs(v) < 1e-5)) {
        this.simple = true;
        this.beep(this.ctx, midiNote);
        this.onStatus();
      }
    }, 120);
  }

  private synth(ctx: AudioContext, midiNote: number, velocity: number): void {
    const now = ctx.currentTime;
    const vel = clamp(velocity, 0.15, 1.0);
    const params = VOICE_PRESETS[this.voicePreset];
    const freq = midiToFrequency(midiNote);

    // Gracefully release an already-ringing voice on the same pitch to avoid clicks
    this.sustainedNotes.delete(midiNote);
    for (const v of this.activeVoices) {
      if (v.midiNote === midiNote && !v.released) {
        this.fadeOutVoice(v, now, 0.04);
      }
    }

    // Voice stealing if polyphony limit reached
    while (this.activeVoices.length >= this.maxVoices) {
      const idx = this.activeVoices.findIndex((v) => v.released);
      const victim = this.activeVoices.splice(idx >= 0 ? idx : 0, 1)[0];
      window.clearTimeout(victim.cleanupTimer);
      try {
        victim.gainNode.gain.cancelScheduledValues(now);
        victim.gainNode.gain.setTargetAtTime(0.0001, now, 0.01);
        victim.gainNode.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    }

    // Higher notes decay faster naturally, lower notes ring longer
    const pitchNorm = clamp((midiNote - 24) / 72, 0, 1);
    const decaySec = params.decaySecBase * (1.28 - pitchNorm * 0.72);
    const peakGain = 0.28 * Math.pow(vel, 1.35);

    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(0.0001, now);
    voiceGain.gain.linearRampToValueAtTime(peakGain, now + params.attackMs / 1000);
    voiceGain.gain.exponentialRampToValueAtTime(Math.max(0.0004, peakGain * 0.16), now + decaySec * 0.6);
    voiceGain.gain.exponentialRampToValueAtTime(0.0001, now + decaySec * 1.45);

    // Dynamic velocity-sensitive lowpass filter (brighter when struck hard)
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    const startCutoff = clamp(freq * params.filterMult * (0.55 + vel * 0.95), 400, 14000);
    const sustainCutoff = clamp(freq * 2.4, 280, 4200);
    filter.frequency.setValueAtTime(startCutoff, now);
    filter.frequency.exponentialRampToValueAtTime(sustainCutoff, now + decaySec * 0.45);
    filter.Q.value = 0.65;

    // Harmonic oscillators + subtle unison detune
    const oscillators: OscillatorNode[] = [];
    const maxStop = now + decaySec * 1.55;

    params.harmonics.forEach((amp, i) => {
      const partial = i + 1;
      const partialFreq = freq * partial * (1 + 0.00012 * (partial * partial - 1));
      if (partialFreq > ctx.sampleRate * 0.45) return;

      const osc = ctx.createOscillator();
      osc.type = i === 0 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(partialFreq, now);
      if (i === 0 && params.detuneCents > 0) {
        osc.detune.setValueAtTime(params.detuneCents * (midiNote % 2 === 0 ? 1 : -1), now);
      }

      const pGain = ctx.createGain();
      // Slightly faster decay for higher harmonics
      pGain.gain.setValueAtTime(amp * (i === 0 ? 1 : 0.72 + vel * 0.28), now);
      pGain.gain.exponentialRampToValueAtTime(0.0001, now + decaySec / Math.pow(partial, 0.52));

      osc.connect(pGain);
      pGain.connect(filter);
      osc.start(now);
      osc.stop(maxStop);
      oscillators.push(osc);
    });

    // Subtle unison second fundamental for authentic acoustic warmth
    const unisonOsc = ctx.createOscillator();
    unisonOsc.type = 'sine';
    unisonOsc.frequency.setValueAtTime(freq, now);
    unisonOsc.detune.setValueAtTime(-params.detuneCents, now);
    const unisonGain = ctx.createGain();
    unisonGain.gain.value = 0.34;
    unisonOsc.connect(unisonGain);
    unisonGain.connect(filter);
    unisonOsc.start(now);
    unisonOsc.stop(maxStop);

    // Hammer strike transient burst
    if (this.hammerBuffer && params.hammerNoiseGain > 0) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.hammerBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = clamp(freq * 4.2, 600, 5200);
      bp.Q.value = 1.6;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(params.hammerNoiseGain * vel * vel, now);
      nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);
      noise.connect(bp);
      bp.connect(nGain);
      nGain.connect(filter);
      noise.start(now);
      noise.stop(now + 0.04);
    }

    filter.connect(voiceGain);
    if (this.dryGain && this.wetGain) {
      voiceGain.connect(this.dryGain);
      voiceGain.connect(this.wetGain);
    }

    const voice: ActiveVoice = {
      midiNote,
      gainNode: voiceGain,
      stopAt: maxStop,
      released: false,
      startTime: now,
      cleanupTimer: 0
    };
    voice.cleanupTimer = window.setTimeout(() => {
      this.removeVoice(voice);
    }, (decaySec * 1.6 + 0.1) * 1000);

    this.activeVoices.push(voice);
  }

  noteOff(midiNote: number): void {
    this.pending.delete(midiNote);
    if (this.sustainPedal) {
      this.sustainedNotes.add(midiNote);
      return;
    }
    this.releaseVoiceImmediate(midiNote);
  }

  allNotesOff(): void {
    this.sustainedNotes.clear();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const v of this.activeVoices) {
      if (!v.released) {
        this.fadeOutVoice(v, now, 0.12);
      }
    }
  }

  private releaseVoiceImmediate(midiNote: number): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const releaseSec = VOICE_PRESETS[this.voicePreset].releaseSec;
    for (const v of this.activeVoices) {
      if (v.midiNote === midiNote && !v.released) {
        this.fadeOutVoice(v, now, releaseSec);
      }
    }
  }

  private fadeOutVoice(voice: ActiveVoice, now: number, releaseSec: number): void {
    voice.released = true;
    window.clearTimeout(voice.cleanupTimer);
    try {
      const g = voice.gainNode.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(Math.max(0.0001, g.value), now);
      g.exponentialRampToValueAtTime(0.0001, now + releaseSec);
    } catch {
      // Safe guard on WebKit Safari
    }
    voice.cleanupTimer = window.setTimeout(() => {
      this.removeVoice(voice);
    }, (releaseSec + 0.08) * 1000);
  }

  private removeVoice(voice: ActiveVoice): void {
    const idx = this.activeVoices.indexOf(voice);
    if (idx >= 0) {
      this.activeVoices.splice(idx, 1);
    }
    try {
      voice.gainNode.disconnect();
    } catch {
      // Ignore
    }
  }

  private applyReverbMix(): void {
    if (!this.dryGain || !this.wetGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.dryGain.gain.setTargetAtTime(1 - this.reverbMix * 0.35, now, 0.02);
    this.wetGain.gain.setTargetAtTime(this.reverbMix, now, 0.02);
  }

  private createHallImpulse(ctx: AudioContext, durationSec: number, decay: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * durationSec);
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay);
        // Subtle gentle lowpass feel by blending consecutive noise
        data[i] = (Math.random() * 2 - 1) * env * 0.45;
      }
    }
    return buffer;
  }

  private createHammerNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * 0.045);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.008));
    }
    return buffer;
  }
}
