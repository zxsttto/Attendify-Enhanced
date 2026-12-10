from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from .config import AntiSpoofingConfig, SPOOF_AMBIGUOUS, SPOOF_BLUR_OR_DARK, SPOOF_OCCLUDED


@dataclass
class QualityResult:
    passed: bool
    reason: str
    spoof_type: str
    laplacian_var: float = 0.0
    brightness: float = 0.0
    contrast_std: float = 0.0
    flat_patch_ratio: float = 0.0
    roi_bbox: tuple[int, int, int, int] = (0, 0, 0, 0)


def normalize_bbox(frame: np.ndarray, face_bbox: Any) -> tuple[int, int, int, int] | None:
    """Validate and clamp a [x1, y1, x2, y2] bounding box inside frame bounds."""
    if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.shape[2] != 3 or frame.size == 0:
        return None
    if face_bbox is None or len(face_bbox) != 4:
        return None
    try:
        vals = [int(round(float(v))) for v in face_bbox]
    except (TypeError, ValueError, OverflowError):
        return None
    x1, y1, x2, y2 = vals
    h, w = frame.shape[:2]
    x1 = max(0, min(w - 1, x1))
    y1 = max(0, min(h - 1, y1))
    x2 = max(0, min(w, x2))
    y2 = max(0, min(h, y2))
    if x2 <= x1 or y2 <= y1:
        return None
    return (x1, y1, x2, y2)


def assess_face_quality(
    frame: np.ndarray,
    face_bbox: Any,
    config: AntiSpoofingConfig,
) -> QualityResult:
    """
    Fail-closed geometric, focus, lighting, and occlusion check.
    Rejects blurry, dark, overexposed, tiny, distorted, or occluded face ROIs.
    """
    if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.shape[2] != 3 or frame.size == 0:
        return QualityResult(False, "Invalid input frame", SPOOF_AMBIGUOUS)
    if frame.dtype != np.uint8:
        return QualityResult(False, "Unsupported frame dtype", SPOOF_AMBIGUOUS)

    clamped = normalize_bbox(frame, face_bbox)
    if clamped is None:
        return QualityResult(False, "Invalid face bounding box", SPOOF_AMBIGUOUS)

    x1, y1, x2, y2 = clamped
    bw = x2 - x1
    bh = y2 - y1
    if bw < config.min_face_width or bh < config.min_face_height:
        return QualityResult(
            False,
            f"Face ROI too small ({bw}x{bh})",
            SPOOF_BLUR_OR_DARK,
            roi_bbox=clamped,
        )

    aspect = bw / max(float(bh), 1.0)
    if aspect < 0.45 or aspect > 2.0:
        return QualityResult(
            False,
            f"Ambiguous face geometry (aspect={aspect:.2f})",
            SPOOF_AMBIGUOUS,
            roi_bbox=clamped,
        )

    roi = frame[y1:y2, x1:x2]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)

    # Normalize to consistent 112x112 scale before measuring sharpness so high-res jitter
    # and medium-res webcams evaluate fairly on a comparable spatial frequency band.
    norm_gray = cv2.resize(gray, (112, 112), interpolation=cv2.INTER_AREA)
    brightness = float(np.mean(norm_gray))
    contrast_std = float(np.std(norm_gray))
    laplacian_var = float(cv2.Laplacian(norm_gray, cv2.CV_64F).var())

    if brightness < config.min_brightness:
        return QualityResult(
            False,
            f"Frame too dark (brightness={brightness:.1f})",
            SPOOF_BLUR_OR_DARK,
            laplacian_var=laplacian_var,
            brightness=brightness,
            contrast_std=contrast_std,
            roi_bbox=clamped,
        )

    if brightness > config.max_brightness or contrast_std < config.min_contrast_std:
        return QualityResult(
            False,
            f"Frame washed out or low contrast (brightness={brightness:.1f}, std={contrast_std:.1f})",
            SPOOF_BLUR_OR_DARK,
            laplacian_var=laplacian_var,
            brightness=brightness,
            contrast_std=contrast_std,
            roi_bbox=clamped,
        )

    if laplacian_var < config.min_laplacian_var:
        return QualityResult(
            False,
            f"Face region too blurry (lap_var={laplacian_var:.1f})",
            SPOOF_BLUR_OR_DARK,
            laplacian_var=laplacian_var,
            brightness=brightness,
            contrast_std=contrast_std,
            roi_bbox=clamped,
        )

    # Detect solid occlusion (e.g. hand/card/tape covering a significant area of the inner face)
    # Check local 5x5 standard deviation on inner 80x80 core: natural skin/facial features maintain micro-variation,
    # while flat occluding objects produce large patches with near-zero local variance.
    core = norm_gray[16:96, 16:96].astype(np.float32)
    mean_local = cv2.boxFilter(core, ddepth=-1, ksize=(5, 5))
    sq_local = cv2.boxFilter(core * core, ddepth=-1, ksize=(5, 5))
    local_var = np.maximum(sq_local - mean_local * mean_local, 0.0)
    local_std = np.sqrt(local_var)

    flat_ratio = float(np.mean(local_std < 1.2))
    if flat_ratio >= config.max_flat_patch_ratio:
        return QualityResult(
            False,
            f"Face appears occluded or uniformly covered (flat_ratio={flat_ratio:.2f})",
            SPOOF_OCCLUDED,
            laplacian_var=laplacian_var,
            brightness=brightness,
            contrast_std=contrast_std,
            flat_patch_ratio=flat_ratio,
            roi_bbox=clamped,
        )

    return QualityResult(
        True,
        "ok",
        "real",
        laplacian_var=laplacian_var,
        brightness=brightness,
        contrast_std=contrast_std,
        flat_patch_ratio=flat_ratio,
        roi_bbox=clamped,
    )
