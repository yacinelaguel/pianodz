# Calibration UX Report (`TouchToneWeb`)

## Status
- **Implemented:** Guided calibration banner, surface name input + one-tap Save (captures offline tracking reference automatically when camera is active), `Fill Screen` button, `Reset`, `Done`, `Lock / Unlock` keyboard placement toggle, real-time quality feedback, and tracking recovery banner (`Re-lock Here` / `Recalibrate`).
- **Build verified:** Yes (`tsc --noEmit && vite build` passed).
- **Physical device verified:** Not verified.

## User Flow
1. User taps `Resume "<Last Surface>"` on Welcome, selects a saved table chip, starts Camera, or enters Full-Screen Touch Piano.
2. In Camera mode, tapping `Calibrate` unlocks corner dragging (when unlocked) and displays larger `TL`, `TR`, `BR`, `BL` handles with dashed quad outline.
3. User drags handles or taps `Fill Screen` / `Reset`.
4. User names the surface (e.g., `My Desk`) and taps `Save` — stores geometry, homography, octave/sensitivity settings, lock flag, and local visual corner features.
5. `Lock` prevents accidental repositioning while playing.

## Exact Files Modified
- `index.html` — Updated `#calibration-banner` and added `#recovery-banner`.
- `src/style.css` — Responsive flex-wrap styling for calibration/recovery banners on narrow viewports.
- `src/ui/overlayRenderer.ts` — Enlarged touch handles (`radius: 21px`, `26px` while dragging) and color-coded status borders.
- `src/main.ts` — Wired lock guard, save/re-lock/recalibrate actions, and live quality messages.
