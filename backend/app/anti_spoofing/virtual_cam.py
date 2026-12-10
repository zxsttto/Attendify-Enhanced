from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from .config import AntiSpoofingConfig


@dataclass
class VirtualCamResult:
    passed: bool
    score: float
    track_valid: bool
    boundary_ratio: float
    noise_mismatch_ratio: float
    reason: str


def is_virtual_camera_label(label: str | None, config: AntiSpoofingConfig) -> bool:
    if not label:
        return False
    low = label.lower()
    return any(kw in low for kw in config.virtual_camera_keywords)


def validate_track_metadata(track_metadata: dict[str, Any] | None, config: AntiSpoofingConfig) -> tuple[bool, str]:
    """
    Validate optional MediaStreamTrack & canvas telemetry supplied by the browser frontend.
    Blocks known virtual camera drivers (OBS, ManyCam, Snap Camera, etc.) and stream spoofs.
    """
    if not track_metadata:
        return True, "ok"

    label = str(track_metadata.get("label") or track_metadata.get("deviceLabel") or "")
    if is_virtual_camera_label(label, config):
        return False, f"Blocked virtual camera device ({label})"

    if track_metadata.get("isVirtual") is True:
        return False, f"Virtual camera flag detected ({label or 'unknown'})"

    ready_state = track_metadata.get("readyState")
    if ready_state is not None and ready_state != "live":
        return False, f"MediaStreamTrack not live (readyState={ready_state})"

    if track_metadata.get("muted") is True or track_metadata.get("enabled") is False:
        return False, "MediaStreamTrack muted or disabled"

    if track_metadata.get("canvasIntegrity") is False or track_metadata.get("streamFrozen") is True:
        return False, "Browser frame stream injection or frozen canvas detected"

    return True, "ok"


def analyze_virtual_cam_and_deepfake(
    frame: np.ndarray,
    roi_bbox: tuple[int, int, int, int],
    config: AntiSpoofingConfig,
    *,
    track_metadata: dict[str, Any] | None = None,
) -> VirtualCamResult:
    """
    Defense 5 (Virtual Camera, Browser Stream Injection & Deepfakes):
    1. Checks frontend MediaStreamTrack metadata / driver labels when provided
    2. Inspects face-to-background boundary blur/frequency mismatch (deepfake face-swap seam)
    3. Compares sensor noise residuals between face ROI and surrounding background
    """
    track_ok, track_reason = validate_track_metadata(track_metadata, config)
    if not track_ok:
        return VirtualCamResult(
            passed=False,
            score=0.0,
            track_valid=False,
            boundary_ratio=0.0,
            noise_mismatch_ratio=0.0,
            reason=track_reason,
        )

    # Compute native-resolution padded context crop (1.6x) to avoid losing sensor noise in downsampling
    x1, y1, x2, y2 = roi_bbox
    bw, bh = x2 - x1, y2 - y1
    src_h, src_w = frame.shape[:2]
    eff_scale = min((src_h - 1) / float(max(bh, 1)), (src_w - 1) / float(max(bw, 1)), 1.6)
    cx, cy = x1 + bw / 2.0, y1 + bh / 2.0
    px1 = max(0, int(cx - bw * eff_scale / 2.0))
    py1 = max(0, int(cy - bh * eff_scale / 2.0))
    px2 = min(src_w, int(cx + bw * eff_scale / 2.0))
    py2 = min(src_h, int(cy + bh * eff_scale / 2.0))

    padded_native = frame[py1:py2, px1:px2]
    ph, pw = padded_native.shape[:2]
    has_bg_context = pw > bw * 1.15 and ph > bh * 1.15

    boundary_ratio = 1.0
    noise_mismatch_ratio = 1.0

    if has_bg_context and padded_native.size > 0:
        nat_gray = cv2.cvtColor(padded_native, cv2.COLOR_BGR2GRAY).astype(np.float32)
        # Inner box coordinates mapped into padded_native coordinates
        ix1 = max(0, x1 - px1 + int(bw * 0.12))
        iy1 = max(0, y1 - py1 + int(bh * 0.12))
        ix2 = min(pw, x2 - px1 - int(bw * 0.12))
        iy2 = min(ph, y2 - py1 - int(bh * 0.12))

        if ix2 > ix1 + 8 and iy2 > iy1 + 8:
            # 1. Native-resolution sharpness / Laplacian mismatch between inner face and outer background ring
            lap_nat = np.abs(cv2.Laplacian(nat_gray, cv2.CV_32F))
            inner_lap = float(np.mean(lap_nat[iy1:iy2, ix1:ix2])) + 0.5
            ring_mask = np.ones((ph, pw), dtype=bool)
            bx1 = max(0, x1 - px1)
            by1 = max(0, y1 - py1)
            bx2 = min(pw, x2 - px1)
            by2 = min(ph, y2 - py1)
            ring_mask[by1:by2, bx1:bx2] = False
            if np.any(ring_mask):
                bg_lap = float(np.mean(lap_nat[ring_mask])) + 0.5
                boundary_ratio = float(max(bg_lap / inner_lap, inner_lap / bg_lap))

                # 2. High-pass CMOS sensor noise residual uniformity at native resolution
                blurred = cv2.GaussianBlur(nat_gray, (5, 5), 1.0)
                residual = np.abs(nat_gray - blurred)
                inner_noise = float(np.std(residual[iy1:iy2, ix1:ix2])) + 0.2
                bg_noise = float(np.std(residual[ring_mask])) + 0.2
                if bg_noise > 2.0 and inner_noise < bg_noise * 0.45:
                    noise_mismatch_ratio = float(bg_noise / inner_noise)
                elif inner_noise > 3.0 and bg_noise < inner_noise * 0.25:
                    noise_mismatch_ratio = float(inner_noise / bg_noise)

    reasons: list[str] = []
    # Tightly flag synthetic composite / deepfake pasting only under strong anomaly
    if boundary_ratio > config.max_boundary_blur_mismatch and noise_mismatch_ratio > 2.0:
        reasons.append(f"face-to-background blending boundary mismatch (ratio={boundary_ratio:.2f})")
    if noise_mismatch_ratio > config.max_noise_residual_mismatch:
        reasons.append(f"sensor noise discontinuity between face and background (ratio={noise_mismatch_ratio:.2f})")

    pen = max(
        float(np.clip((boundary_ratio - config.max_boundary_blur_mismatch) / 4.0, 0.0, 1.0)),
        float(np.clip((noise_mismatch_ratio - config.max_noise_residual_mismatch) / 3.0, 0.0, 1.0)),
    )
    score = float(np.clip(1.0 - pen, 0.0, 1.0))

    return VirtualCamResult(
        passed=len(reasons) == 0,
        score=score,
        track_valid=True,
        boundary_ratio=boundary_ratio,
        noise_mismatch_ratio=noise_mismatch_ratio,
        reason="; ".join(reasons) if reasons else "ok",
    )
