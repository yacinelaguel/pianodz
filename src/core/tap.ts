export interface Tap {
  y: number;
  /** Smoothed fingertip vertical position relative to its knuckle (normalized by hand size). */
  relY: number;
  /** Smoothed bend/curl ratio (0 = extended straight, higher = bent down). */
  curl: number;
  t: number;
  /** Recent resting anchor in normalized relative units. */
  anchorRel: number;
  /** Resting curl baseline. */
  anchorCurl: number;
  /** Timestamp of the last press or release for cooldown debounce. */
  lastEventAt: number;
  /** True while the finger is actively pressing and owns its note. */
  down: boolean;
  /** Number of consecutive frames confirming the release. */
  releaseFrames: number;
  /** Number of consecutive frames confirming the press. */
  pressFrames: number;
}

export interface TapSample {
  /** Tip image Y in pixels. */
  y: number;
  /** Knuckle (MCP) image Y in pixels. */
  mcpY: number;
  /** Normalized curl metric: 1 - (dist(tip, wrist) / (dist(pip, wrist) * 1.4)). */
  curl: number;
  /** Hand scale in pixels (wrist to middle MCP). */
  hand: number;
  /** Frame timestamp in ms (performance.now()). */
  t: number;
  /** Sensitivity slider (1..3, higher = easier to trigger). */
  sensitivity: number;
}

const COOLDOWN_MS = 90;

export function newTap(sample: { y: number; mcpY: number; curl: number; hand: number; t: number }): Tap {
  const hand = Math.max(1, sample.hand);
  const relY = (sample.y - sample.mcpY) / hand;
  return {
    y: sample.y,
    relY,
    curl: sample.curl,
    t: sample.t,
    anchorRel: relY,
    anchorCurl: sample.curl,
    lastEventAt: sample.t,
    down: false,
    releaseFrames: 0,
    pressFrames: 0
  };
}

/**
 * Dual-signal tap detector combining:
 *  1. Relative tip-to-knuckle drop (immune to moving the hand or keyboard)
 *  2. Finger bend/curl ratio (catches taps even from overhead/front angles)
 *  3. Velocity damping + hysteresis + cooldown (no jitter or double-triggers)
 */
export function stepTap(f: Tap, s: TapSample): 'press' | 'release' | null {
  const dt = Math.max(0.004, Math.min(0.1, (s.t - f.t) / 1000));
  const hand = Math.max(1, s.hand);
  const rawRelY = (s.y - s.mcpY) / hand;

  // Adaptive EMA smoothing: fast on real motion, steady on small jitter.
  const move = Math.abs(rawRelY - f.relY);
  const alpha = move > 0.08 ? 0.72 : 0.42;
  const relY = f.relY + (rawRelY - f.relY) * alpha;
  const curl = f.curl + (s.curl - f.curl) * 0.5;
  const y = f.y + (s.y - f.y) * alpha;

  const relVel = (relY - f.relY) / dt;
  const curlVel = (curl - f.curl) / dt;

  f.y = y;
  f.relY = relY;
  f.curl = curl;
  f.t = s.t;

  // Sensitivity 1 = firmer tap, 2 = balanced, 3 = very light tap.
  const dropNeed = 0.20 - s.sensitivity * 0.04; // 0.16 .. 0.08 of hand size
  const curlNeed = 0.16 - s.sensitivity * 0.03; // 0.13 .. 0.07 curl delta

  const inCooldown = s.t - f.lastEventAt < COOLDOWN_MS;

  if (f.down) {
    // Track deepest pressed point while held so minor tremor won't release the note.
    f.anchorRel = Math.max(f.anchorRel, relY);
    f.anchorCurl = Math.max(f.anchorCurl, curl);

    const liftedByDrop = f.anchorRel - relY > dropNeed * 0.62;
    const liftedByCurl = f.anchorCurl - curl > curlNeed * 0.62;
    if (!inCooldown && (liftedByDrop || liftedByCurl)) {
      f.releaseFrames++;
      if (f.releaseFrames >= 2) {
        f.down = false;
        f.releaseFrames = 0;
        f.pressFrames = 0;
        f.anchorRel = relY;
        f.anchorCurl = curl;
        f.lastEventAt = s.t;
        return 'release';
      }
    } else {
      f.releaseFrames = 0;
    }
    return null;
  }

  // Resting anchor gently follows slow hand drift so moving the keyboard never triggers false notes.
  f.anchorRel = Math.min(f.anchorRel + 0.35 * dt, relY);
  f.anchorCurl = Math.min(f.anchorCurl + 0.35 * dt, curl);

  const dropped = relY - f.anchorRel >= dropNeed;
  const curled = curl - f.anchorCurl >= curlNeed;
  const strikingFast = relVel > 0.7 || curlVel > 0.9;

  if (!inCooldown && (dropped || curled || (strikingFast && (relY - f.anchorRel >= dropNeed * 0.5 || curl - f.anchorCurl >= curlNeed * 0.5)))) {
    f.pressFrames++;
    if (f.pressFrames >= 2 || strikingFast) {
      f.down = true;
      f.pressFrames = 0;
      f.releaseFrames = 0;
      f.anchorRel = relY;
      f.anchorCurl = curl;
      f.lastEventAt = s.t;
      return 'press';
    }
  } else {
    f.pressFrames = 0;
  }

  return null;
}
