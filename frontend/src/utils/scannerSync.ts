export interface UnrecognizedAlert {
  id: string;
  snapshotUrl: string;
  reason: string;
  timestamp: string;
  source?: string;
}

export type ScannerSyncPayload =
  | {
      event: "unrecognized_alert";
      alert: UnrecognizedAlert;
    }
  | {
      event: "alert_resolved";
      alert_id: string;
    };

/**
 * Crop a compact JPEG snapshot around a face bounding box with shoulder/torso padding
 * so floor marshals can visually spot the person at the entrance.
 */
export function captureFaceSnapshot(
  video: HTMLVideoElement,
  bbox?: number[],
  mirror: boolean = false,
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return null;

  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (bbox && bbox.length === 4) {
    const [rawX1, rawY1, rawX2, rawY2] = bbox;
    const bw = Math.max(40, rawX2 - rawX1);
    const bh = Math.max(40, rawY2 - rawY1);

    // Add generous padding around the face so hair/glasses/shirt color are visible
    const padX = bw * 0.65;
    const padTop = bh * 0.45;
    const padBottom = bh * 0.95;

    const x1 = Math.max(0, rawX1 - padX);
    const y1 = Math.max(0, rawY1 - padTop);
    const x2 = Math.min(vw, rawX2 + padX);
    const y2 = Math.min(vh, rawY2 + padBottom);

    sx = x1;
    sy = y1;
    sw = Math.max(60, x2 - x1);
    sh = Math.max(60, y2 - y1);
  }

  const targetW = Math.min(220, Math.round(sw));
  const targetH = Math.max(1, Math.round((sh / sw) * targetW));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  if (mirror) {
    ctx.translate(targetW, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, targetW, targetH);
  return canvas.toDataURL("image/jpeg", 0.72);
}

/**
 * Broadcast an ephemeral coordination event across Booth <-> Floor Marshal tabs
 * via BroadcastChannel (instant in same browser / mock mode) and WebSocket when connected.
 */
export function publishScannerSync(
  sessionId: string,
  payload: ScannerSyncPayload,
  wsSend?: (data: string) => void,
) {
  const serialized = JSON.stringify(payload);
  try {
    wsSend?.(serialized);
  } catch {
    // Ignore WS send error
  }

  if (typeof BroadcastChannel !== "undefined" && sessionId) {
    try {
      const ch = new BroadcastChannel(`attendify_scanner_${sessionId}`);
      ch.postMessage(payload);
      ch.close();
    } catch {
      // Ignore BroadcastChannel unavailability
    }
  }
}

export function subscribeLocalScannerSync(
  sessionId: string,
  onEvent: (payload: ScannerSyncPayload) => void,
): () => void {
  if (typeof BroadcastChannel === "undefined" || !sessionId) {
    return () => {};
  }
  const ch = new BroadcastChannel(`attendify_scanner_${sessionId}`);
  ch.onmessage = (ev) => {
    const data = ev.data;
    if (
      data &&
      typeof data === "object" &&
      (data.event === "unrecognized_alert" || data.event === "alert_resolved")
    ) {
      onEvent(data as ScannerSyncPayload);
    }
  };
  return () => ch.close();
}
