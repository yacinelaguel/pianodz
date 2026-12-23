export interface Tap {
  y: number;
  t: number;
  /** Recent highest point (up) or lowest point (down), in image pixels. */
  anchor: number;
  down: boolean;
}

export const newTap = (y: number, t: number): Tap => ({ y, t, anchor: y, down: false });

/** A tap is a finger travelling down and then slowing. Lifting it ends the note. */
export function stepTap(f: Tap, rawY: number, t: number, hand: number, sensitivity: number): 'press' | 'release' | null {
  const dt = Math.max(0.001, (t - f.t) / 1000);
  const y = f.y + (rawY - f.y) * 0.7;
  const speed = (y - f.y) / hand / dt;
  f.y = y;
  f.t = t;
  const need = hand * (0.22 - sensitivity * 0.05);
  if (f.down) {
    f.anchor = Math.max(f.anchor, y);
    if (f.anchor - y <= need * 0.7) return null;
    f.down = false;
    f.anchor = y;
    return 'release';
  }
  // The anchor creeps downward, so slow hand drift never counts as a tap.
  f.anchor = Math.min(f.anchor + hand * 0.25 * dt, y);
  if (y - f.anchor < need || speed > 0.6) return null;
  f.down = true;
  f.anchor = y;
  return 'press';
}
