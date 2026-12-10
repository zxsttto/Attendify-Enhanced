import { useState, useEffect, useCallback } from "react";
import { isVirtualCameraLabel } from "../utils/cameraIntegrity";

export interface CameraDevice {
  deviceId: string;
  label: string;
}

interface UseCameraDevicesReturn {
  devices: CameraDevice[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  blockedVirtualCount?: number;
}

export function useCameraDevices(): UseCameraDevicesReturn {
  const [devices, setDevices] = useState<CameraDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [blockedVirtualCount, setBlockedVirtualCount] = useState(0);

  const enumerate = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const all = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = all.filter((d) => d.kind === "videoinput");

      let rawInputs = videoInputs;
      if (videoInputs.some((d) => !d.label)) {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        stream.getTracks().forEach((t) => t.stop());
        const refreshed = await navigator.mediaDevices.enumerateDevices();
        rawInputs = refreshed.filter((d) => d.kind === "videoinput");
      }

      const mapped = rawInputs.map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Camera ${idx + 1}`,
      }));
      const physical = mapped.filter((d) => !isVirtualCameraLabel(d.label));
      setBlockedVirtualCount(mapped.length - physical.length);
      setDevices(physical);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to enumerate cameras";
      setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    enumerate();
  }, [enumerate]);

  return { devices, loading, error, refresh: enumerate, blockedVirtualCount };
}
