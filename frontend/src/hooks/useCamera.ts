import { useRef, useState, useCallback, useEffect } from "react";
import {
  LiveFrameIntegrityTracker,
  validateMediaStreamTrack,
  type CameraTrackMetadata,
} from "../utils/cameraIntegrity";

interface UseCameraOptions {
  deviceId?: string;
  facingMode?: "user" | "environment";
}

type StartCameraArg = string | { deviceId?: string; facingMode?: "user" | "environment" } | unknown;

interface UseCameraReturn {
  videoRef: React.RefObject<HTMLVideoElement>;
  streamRef: React.MutableRefObject<MediaStream | null>;
  cameraActive: boolean;
  error: string | null;
  startCamera: (customArg?: StartCameraArg) => Promise<void>;
  stopCamera: () => void;
  captureFrame: () => string | null;
  captureBlob: (type?: string, quality?: number) => Promise<Blob | null>;
  getCameraIntegrityMeta: () => CameraTrackMetadata | null;
}

export function useCamera(options?: UseCameraOptions): UseCameraReturn {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const integrityTrackerRef = useRef<LiveFrameIntegrityTracker>(new LiveFrameIntegrityTracker());
  const latestMetaRef = useRef<CameraTrackMetadata | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    integrityTrackerRef.current.reset();
    latestMetaRef.current = null;
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(async (customArg?: StartCameraArg) => {
    try {
      setError(null);
      // Stop previous tracks if already running
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      integrityTrackerRef.current.reset();

      let targetId = options?.deviceId;
      let targetFacing: "user" | "environment" = options?.facingMode ?? "user";

      if (typeof customArg === "string") {
        targetId = customArg;
      } else if (
        customArg &&
        typeof customArg === "object" &&
        ("deviceId" in customArg || "facingMode" in customArg)
      ) {
        const arg = customArg as { deviceId?: string; facingMode?: "user" | "environment" };
        if (arg.deviceId !== undefined) targetId = arg.deviceId;
        if (arg.facingMode !== undefined) targetFacing = arg.facingMode;
      }

      const constraints: MediaStreamConstraints = {
        video: targetId
          ? { deviceId: { exact: targetId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: targetFacing, width: { ideal: 1280 }, height: { ideal: 720 } },
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const trackCheck = validateMediaStreamTrack(stream);
      const fatalTrackError =
        trackCheck.metadata.isVirtual ||
        trackCheck.metadata.readyState !== "live" ||
        !trackCheck.metadata.enabled;
      if (fatalTrackError) {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        setCameraActive(false);
        setError(trackCheck.reason || "Virtual or invalid camera blocked.");
        return;
      }

      latestMetaRef.current = trackCheck.metadata;
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setCameraActive(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Camera access denied";
      setError(message);
    }
  }, [options?.deviceId, options?.facingMode]);

  useEffect(() => {
    if (cameraActive && streamRef.current && videoRef.current && videoRef.current.srcObject !== streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [cameraActive]);

  const captureFrame = useCallback((): string | null => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const canvas = canvasRef.current ?? (canvasRef.current = document.createElement("canvas"));
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0);
    latestMetaRef.current = integrityTrackerRef.current.inspectCanvasFrame(
      ctx,
      width,
      height,
      streamRef.current,
    );
    return canvas.toDataURL("image/jpeg", 0.8);
  }, []);

  const captureBlob = useCallback(
    (type = "image/jpeg", quality = 0.85): Promise<Blob | null> => {
      return new Promise((resolve) => {
        const video = videoRef.current;
        if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
          resolve(null);
          return;
        }
        const canvas = canvasRef.current ?? (canvasRef.current = document.createElement("canvas"));
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(video, 0, 0);
        latestMetaRef.current = integrityTrackerRef.current.inspectCanvasFrame(
          ctx,
          width,
          height,
          streamRef.current,
        );
        canvas.toBlob(
          (blob) => {
            resolve(blob);
          },
          type,
          quality,
        );
      });
    },
    [],
  );

  const getCameraIntegrityMeta = useCallback((): CameraTrackMetadata | null => {
    return latestMetaRef.current;
  }, []);

  return {
    videoRef,
    streamRef,
    cameraActive,
    error,
    startCamera,
    stopCamera,
    captureFrame,
    captureBlob,
    getCameraIntegrityMeta,
  };
}
