import { FilesetResolver, HandLandmarker, type HandLandmarkerResult } from '@mediapipe/tasks-vision';
import { type HandSide } from '../core/models';
import { type DetectedHand, type HandTrackingFrame } from '../core/fingertipTracker';

const MEDIAPIPE_WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm';
const HAND_LANDMARKER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export class HandLandmarkerService {
  private landmarker: HandLandmarker | null = null;
  private isInitializing = false;
  private lastVideoTime = -1;
  private lastTimestampMs = 0;
  private delegateUsed: 'GPU' | 'CPU' = 'GPU';

  getDelegate(): 'GPU' | 'CPU' {
    return this.delegateUsed;
  }

  isReady(): boolean {
    return this.landmarker !== null;
  }

  async init(onStatus?: (msg: string) => void): Promise<void> {
    if (this.landmarker || this.isInitializing) return;
    this.isInitializing = true;

    try {
      onStatus?.('Loading MediaPipe vision runtime…');
      const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

      onStatus?.('Initializing HandLandmarker (GPU)…');
      try {
        this.landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: HAND_LANDMARKER_MODEL_URL,
            delegate: 'GPU'
          },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.45,
          minHandPresenceConfidence: 0.45,
          minTrackingConfidence: 0.45
        });
        this.delegateUsed = 'GPU';
      } catch {
        // Fallback to CPU (WASM) on iOS Safari versions where WebGL delegate fails
        onStatus?.('Switching to CPU hand tracking…');
        this.landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: HAND_LANDMARKER_MODEL_URL,
            delegate: 'CPU'
          },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.45,
          minHandPresenceConfidence: 0.45,
          minTrackingConfidence: 0.45
        });
        this.delegateUsed = 'CPU';
      }
    } finally {
      this.isInitializing = false;
    }
  }

  detectFrame(
    video: HTMLVideoElement,
    timestampMs: number,
    mirrorX: boolean
  ): HandTrackingFrame | null {
    if (!this.landmarker) return null;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;
    if (video.currentTime === this.lastVideoTime) return null;
    this.lastVideoTime = video.currentTime;

    const safeTs = Math.max(this.lastTimestampMs + 0.1, timestampMs);
    this.lastTimestampMs = safeTs;

    const t0 = performance.now();
    let result: HandLandmarkerResult;
    try {
      result = this.landmarker.detectForVideo(video, safeTs);
    } catch {
      return null;
    }
    const inferenceTimeMs = performance.now() - t0;

    const hands: DetectedHand[] = [];
    const count = result.landmarks?.length ?? 0;

    for (let i = 0; i < count; i++) {
      const lmList = result.landmarks[i];
      if (!lmList || lmList.length < 21) continue;

      const handedness = result.handednesses?.[i]?.[0];
      const rawSide = handedness?.categoryName?.toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT';
      const side: HandSide = mirrorX
        ? rawSide === 'LEFT'
          ? 'RIGHT'
          : 'LEFT'
        : rawSide;
      const confidence = handedness?.score ?? 0.8;

      hands.push({
        side,
        confidence,
        imageLandmarks: lmList.map((lm) => ({
          x: mirrorX ? 1 - lm.x : lm.x,
          y: lm.y,
          z: lm.z
        }))
      });
    }

    return {
      timestampMs,
      hands,
      inferenceTimeMs
    };
  }

  close(): void {
    this.landmarker?.close();
    this.landmarker = null;
    this.lastVideoTime = -1;
  }
}
