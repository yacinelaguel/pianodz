# Full-Screen Piano Report (`TouchToneWeb`)

## Status
- **Implemented:** Full-surface camera default, adaptive full-screen touch piano layout, slim floating HUD, fullscreen + best-effort landscape lock, ivory/ebony piano shading, felt rail.
- **Automated test passed:** Yes (`DEFAULT_CALIBRATION` normalized area = `0.620`; landscape full-surface width = `0.986`; portrait/landscape aspect bounds verified).
- **Build verified:** Yes (`tsc --noEmit && vite build` passed in 962ms).
- **Physical device verified:** Not verified (requires physical phone/tablet camera and display).

## Exact Files Modified
- `src/core/homography.ts` — Expanded `DEFAULT_CALIBRATION` (`y: 0.28..0.94`, `x: 0.01..0.99`), added `FULL_SURFACE_CALIBRATION`, and added `computeFullSurfaceCalibration()`.
- `src/ui/overlayRenderer.ts` — Upgraded key shading (ivory white gradient, glossy dark black bevel, acoustic felt rail) and adaptive C-octave label sizing with strict black-key z-order priority.
- `src/style.css` — Slimmed floating `.top-hud` / `.bottom-hud` bars (`32px` pills, `30px` on narrow screens), added safe-area insets, compact landscape media query, and non-blocking portrait rotate hint.
- `index.html` — Added `Full`, `Pause`, `Lock`, and `Home` controls plus subtle portrait rotation banner.
- `src/main.ts` — Wired `Fullscreen API`, best-effort `screen.orientation.lock('landscape')`, and automatic `applyAdaptiveFullSurface()` on resize and orientation change in Touch-Only Mode.
