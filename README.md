# TouchTone Web (PWA)

An iPhone-ready Progressive Web App that turns any flat table into a responsive two-octave piano using:

- **MediaPipe HandLandmarker** (`@mediapipe/tasks-vision`) with GPU → CPU fallback
- **4-corner perspective calibration** (closed-form 8×8 DLT homography matrix)
- **6-state contact detection** (`IDLE`, `APPROACHING`, `CONTACT_CANDIDATE`, `PRESSED`, `RELEASING`, `LOST_TRACKING`)
- **Polyphonic Web Audio API piano synthesizer** (Concert Grand, Studio Upright, Intimate Felt + hall convolution reverb + sustain)
- **Direct touch/slide glissando fallback** + local performance recording & playback

## Local Development

```powershell
npm install
npm run dev
```

## Deploy to Vercel

1. Import `https://github.com/yacinelaguel/pianodz` in [Vercel](https://vercel.com/new).
2. Vercel auto-detects `vercel.json` (`npm run build` → `dist/`).
3. Open the HTTPS deployment URL on **iPhone Safari** and tap **Share → Add to Home Screen** to install as a fullscreen PWA.
