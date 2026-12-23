# Camera Movement Compensation Report (`TouchToneWeb`)

## Status
- **Implemented:** Lightweight, dependency-free offline planar surface tracker using perimeter grayscale corner extraction, coarse-to-fine Normalized Cross-Correlation (NCC) patch matching, and deterministic RANSAC 2-point similarity consensus.
- **Automated test passed:** Yes for authoritative `SurfaceTransformer` round-trip accuracy and `HomographyMatrix.inverse()` identity verification.
- **Build verified:** Yes (`tsc --noEmit && vite build` passed).
- **Physical device verified:** Not verified (unit tests cannot validate real RGB camera movement, lighting, or featureless tables).

## Coordinate-Space Pipeline (Single Source of Truth)
Documented and enforced in `src/core/homography.ts` and `src/main.ts`:
1. Raw `<video>` pixels → normalized `[0..1]×[0..1]` (with optional mirror).
2. Preview `computeCoverRect()` (`object-fit: cover`) ↔ normalized video coordinates.
3. Tracked surface corners from `SurfaceTracker.getEffectiveTransformer()`.
4. Calibrated keyboard coordinates `[0..1]×[0..1]` (`offsetX/Y`, `scaleX/Y`).
5. Display CSS pixel coordinates (`normToCanvas()` / `canvasToNorm()`).
6. Fingertip and touch pointer coordinates mapped through the exact same `SurfaceTransformer`.

## Safety Contract & Limitations
- **Small / moderate camera shift:** Smoothly compensated (`COMPENSATED` state).
- **Temporary occlusion / weak matches:** Holds briefly in `REACQUIRING`, releases held notes immediately, and pauses new note triggers.
- **Large camera jump / invalid geometry / featureless table:** Transitions to `LOST`, suspends note triggering, shows recovery banner (`Re-lock Here` / `Recalibrate`).
- **Known limitation:** Featureless white/glossy tables, severe glare, extreme pitch/yaw angle changes, or darkness cannot be reliably tracked by a standard RGB webcam without recalibration.

## Exact Files Added / Modified
- `src/vision/surfaceTracker.ts` — `SurfaceTracker` implementation (`160×90` offscreen grayscale buffer, ~13 Hz tracking cadence, max 20 perimeter features, low-light / featureless warnings).
- `src/core/homography.ts` — Added `identity()`, `fromArray()`, `multiply()`, `inverse()`, and `getCameraToSurfaceMatrix()`.
- `src/main.ts` — Wired `surfaceTracker.update()` into the main loop with instant `mapper.releaseAll()` and `audio.allNotesOff()` whenever `canTriggerNotes` drops to `false`.
