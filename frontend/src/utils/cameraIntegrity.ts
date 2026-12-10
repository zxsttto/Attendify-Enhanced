export interface CameraTrackMetadata {
  label: string;
  deviceId?: string;
  readyState: MediaStreamTrackState | string;
  enabled: boolean;
  muted: boolean;
  width?: number;
  height?: number;
  frameRate?: number;
  isVirtual: boolean;
  clientTimestampMs: number;
  frameDelta?: number;
  canvasIntegrity: boolean;
  streamFrozen: boolean;
}

const VIRTUAL_CAMERA_PATTERNS: readonly string[] = [
  "obs virtual",
  "obs-camera",
  "obs camera",
  "manycam",
  "snap camera",
  "snapcam",
  "xsplit",
  "vcam",
  "splitcam",
  "camtwist",
  "youcam",
  "e2esoft",
  "altercam",
  "fake webcam",
  "avatarify",
  "deepfacelive",
  "deepface",
  "mmhmm",
  "chromacam",
  "virtual camera",
  "virtual cam",
  "virtcam",
  "loopback",
];

/** Returns true if a camera device or MediaStreamTrack label matches a known virtual camera driver. */
export function isVirtualCameraLabel(label?: string | null): boolean {
  if (!label) return false;
  const normalized = label.toLowerCase().trim();
  return VIRTUAL_CAMERA_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/**
 * Validates MediaStreamTrack metadata/labels to reject known virtual camera drivers
 * and non-live/muted browser streams.
 */
export function validateMediaStreamTrack(stream: MediaStream | null): {
  valid: boolean;
  reason?: string;
  metadata: CameraTrackMetadata;
} {
  const now = Date.now();
  const track = stream?.getVideoTracks()?.[0];

  if (!track) {
    return {
      valid: false,
      reason: "No active video track found on camera stream.",
      metadata: {
        label: "",
        readyState: "ended",
        enabled: false,
        muted: true,
        isVirtual: false,
        clientTimestampMs: now,
        canvasIntegrity: false,
        streamFrozen: true,
      },
    };
  }

  const trackSettings = typeof track.getSettings === "function" ? track.getSettings() : {};
  const label = track.label || "";
  const isVirtual = isVirtualCameraLabel(label);

  const metadata: CameraTrackMetadata = {
    label,
    deviceId: trackSettings.deviceId,
    readyState: track.readyState,
    enabled: track.enabled,
    muted: track.muted,
    width: trackSettings.width,
    height: trackSettings.height,
    frameRate: trackSettings.frameRate,
    isVirtual,
    clientTimestampMs: now,
    canvasIntegrity: true,
    streamFrozen: false,
  };

  if (isVirtual) {
    return {
      valid: false,
      reason: `Virtual camera blocked (${label}). Please connect a physical webcam.`,
      metadata,
    };
  }

  if (track.readyState !== "live" || !track.enabled || track.muted) {
    return {
      valid: false,
      reason: "Camera video stream is inactive or muted.",
      metadata,
    };
  }

  return { valid: true, metadata };
}

/**
 * Tracks consecutive live canvas frames & monotonic timestamps to detect frozen
 * video loops or injected static canvas streams in the browser.
 */
export class LiveFrameIntegrityTracker {
  private prevSignature: Uint8Array | null = null;
  private prevTimestampMs = 0;
  private identicalStreak = 0;
  private lastDelta = 1.0;

  reset(): void {
    this.prevSignature = null;
    this.prevTimestampMs = 0;
    this.identicalStreak = 0;
    this.lastDelta = 1.0;
  }

  inspectCanvasFrame(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    stream: MediaStream | null,
  ): CameraTrackMetadata {
    const base = validateMediaStreamTrack(stream);
    const now = performance.now();
    const monotonicOk = now > this.prevTimestampMs;
    this.prevTimestampMs = now;

    // Sample a sparse 16x16 grid directly from the active canvas to check frame progression
    let delta = 1.0;
    let canvasIntegrity = base.valid && monotonicOk;

    try {
      const cols = 16;
      const rows = 16;
      const sig = new Uint8Array(cols * rows);
      const stepX = Math.max(1, Math.floor(width / cols));
      const stepY = Math.max(1, Math.floor(height / rows));
      const imgData = ctx.getImageData(0, 0, Math.max(1, width), Math.max(1, height)).data;

      let k = 0;
      for (let r = 0; r < rows; r++) {
        const y = Math.min(height - 1, r * stepY + (stepY >> 1));
        for (let c = 0; c < cols; c++) {
          const x = Math.min(width - 1, c * stepX + (stepX >> 1));
          const offset = (y * width + x) * 4;
          const lum = Math.round(
            0.299 * imgData[offset] + 0.587 * imgData[offset + 1] + 0.114 * imgData[offset + 2],
          );
          sig[k++] = lum;
        }
      }

      if (this.prevSignature) {
        let diffSum = 0;
        for (let i = 0; i < sig.length; i++) {
          diffSum += Math.abs(sig[i] - this.prevSignature[i]);
        }
        delta = diffSum / sig.length;
        if (delta < 0.05) {
          this.identicalStreak += 1;
        } else {
          this.identicalStreak = 0;
        }
      }
      this.prevSignature = sig;
    } catch {
      // Canvas tainted or unavailable -> fail-closed flag
      canvasIntegrity = false;
    }

    this.lastDelta = delta;
    const streamFrozen = this.identicalStreak >= 3;
    if (streamFrozen) {
      canvasIntegrity = false;
    }

    return {
      ...base.metadata,
      frameDelta: Number(this.lastDelta.toFixed(4)),
      canvasIntegrity,
      streamFrozen,
    };
  }
}

