# Smart Surface Memory Report (`TouchToneWeb`)

## Status
- **Implemented:** Local offline-first surface profiles (up to 12 saved tables), homography matrix persistence, keyboard/octave/sensitivity preferences, lock state, compact grayscale corner reference signature, compatibility verification, welcome-screen quick resume chips, and drawer Load/Delete management.
- **Automated test passed:** Yes (`createSurfaceProfile` and `evaluateProfileCompatibility` verified for matching and flipped aspect ratios).
- **Build verified:** Yes (`tsc --noEmit && vite build` passed).
- **Physical device verified:** Not verified.

## Privacy & Offline-First
All profiles, homographies, and compact `9×9` grayscale corner patches are stored strictly in browser `localStorage` (`touchtone_web_surfaces_v1`). Zero camera frames, landmarks, or surface signatures are uploaded to any server.

## Exact Files Added / Modified
- `src/core/surfaceProfile.ts` — Added `SurfaceProfile`, `SurfaceFeaturePoint`, `SurfaceReferenceSignature`, `createSurfaceProfile()`, and `evaluateProfileCompatibility()`.
- `src/storage/storage.ts` — Added `loadSurfaceProfiles()`, `saveSurfaceProfiles()`, `upsertSurfaceProfile()`, `deleteSurfaceProfile()`, `keyboardLocked`, `fullscreenPreferred`, and `lastSurfaceId`. Includes graceful quota fallback that drops oldest patch signatures if needed.
- `index.html` — Added Saved Surfaces quick-resume chips and `Resume Last Surface` button on Welcome screen, plus Smart Surface Memory section in Settings drawer.
- `src/main.ts` — Wired save/load/delete/resume flows with aspect-ratio compatibility checks and explicit warning banners when saved geometry does not match current orientation.
