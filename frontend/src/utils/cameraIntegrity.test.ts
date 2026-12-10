import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  isVirtualCameraLabel,
  validateMediaStreamTrack,
  LiveFrameIntegrityTracker,
} from "./cameraIntegrity";

function makeMockStream(overrides: {
  label?: string;
  readyState?: MediaStreamTrackState;
  enabled?: boolean;
  muted?: boolean;
  empty?: boolean;
}) {
  if (overrides.empty) {
    return {
      getVideoTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;
  }

  const track = {
    label: overrides.label ?? "Integrated Webcam (0c45:6713)",
    readyState: overrides.readyState ?? "live",
    enabled: overrides.enabled ?? true,
    muted: overrides.muted ?? false,
    getSettings: () => ({
      deviceId: "cam-01",
      width: 1280,
      height: 720,
      frameRate: 30,
    }),
  } as unknown as MediaStreamTrack;

  return {
    getVideoTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

describe("cameraIntegrity", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("identifies known virtual camera drivers", () => {
    expect(isVirtualCameraLabel("OBS Virtual Camera")).toBe(true);
    expect(isVirtualCameraLabel("ManyCam Virtual Webcam")).toBe(true);
    expect(isVirtualCameraLabel("Snap Camera")).toBe(true);
    expect(isVirtualCameraLabel("XSplit VCam")).toBe(true);
    expect(isVirtualCameraLabel("DeepFaceLive Cam")).toBe(true);

    expect(isVirtualCameraLabel("Logitech HD Webcam C920")).toBe(false);
    expect(isVirtualCameraLabel("Integrated Camera")).toBe(false);
    expect(isVirtualCameraLabel("FaceTime HD Camera")).toBe(false);
  });

  it("blocks virtual, muted, ended, or missing camera tracks", () => {
    expect(validateMediaStreamTrack(makeMockStream({ empty: true })).valid).toBe(false);
    expect(
      validateMediaStreamTrack(makeMockStream({ label: "OBS Virtual Camera" })).valid,
    ).toBe(false);
    expect(
      validateMediaStreamTrack(makeMockStream({ label: "Snap Camera" })).valid,
    ).toBe(false);
    expect(
      validateMediaStreamTrack(makeMockStream({ readyState: "ended" })).valid,
    ).toBe(false);
    expect(
      validateMediaStreamTrack(makeMockStream({ muted: true })).valid,
    ).toBe(false);

    const validRes = validateMediaStreamTrack(
      makeMockStream({ label: "Logitech BRIO" }),
    );
    expect(validRes.valid).toBe(true);
    expect(validRes.metadata.isVirtual).toBe(false);
    expect(validRes.metadata.readyState).toBe("live");
  });

  it("detects frozen canvas / injected static streams across consecutive captures", () => {
    const tracker = new LiveFrameIntegrityTracker();
    const stream = makeMockStream({ label: "Logitech BRIO" });
    const staticPixels = new Uint8ClampedArray(64 * 64 * 4).fill(120);

    const mockCtxStatic = {
      getImageData: () => ({ data: staticPixels }),
    } as unknown as CanvasRenderingContext2D;

    const m1 = tracker.inspectCanvasFrame(mockCtxStatic, 64, 64, stream);
    expect(m1.streamFrozen).toBe(false);
    const m2 = tracker.inspectCanvasFrame(mockCtxStatic, 64, 64, stream);
    expect(m2.streamFrozen).toBe(false);
    const m3 = tracker.inspectCanvasFrame(mockCtxStatic, 64, 64, stream);
    expect(m3.streamFrozen).toBe(false);
    // 3rd repeated identical delta triggers frozen stream safeguard
    const m4 = tracker.inspectCanvasFrame(mockCtxStatic, 64, 64, stream);
    expect(m4.streamFrozen).toBe(true);
    expect(m4.canvasIntegrity).toBe(false);

    // Changing pixels clears frozen state
    const livePixels = new Uint8ClampedArray(64 * 64 * 4).fill(180);
    const mockCtxLive = {
      getImageData: () => ({ data: livePixels }),
    } as unknown as CanvasRenderingContext2D;
    const m5 = tracker.inspectCanvasFrame(mockCtxLive, 64, 64, stream);
    expect(m5.streamFrozen).toBe(false);
    expect(m5.canvasIntegrity).toBe(true);
  });
});

