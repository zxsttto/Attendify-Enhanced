from __future__ import annotations

import threading
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from .config import AntiSpoofingConfig, SPOOF_STATIC_REPLAY, SPOOF_TEMPORAL_PENDING


@dataclass
class TemporalMotionResult:
    passed: bool
    score: float
    spoof_type: str
    consecutive_valid_frames: int
    ear_avg: float | None
    ear_variance: float
    pose_variance: float
    motion_mad: float
    reason: str


def compute_ear(eye_pts: np.ndarray) -> float | None:
    """
    Compute Eye Aspect Ratio (EAR) from 6 ordered contour points [p0..p5]:
        EAR = (||p1 - p5|| + ||p2 - p4||) / (2 * ||p0 - p3||)
    """
    if eye_pts is None or len(eye_pts) != 6:
        return None
    pts = np.asarray(eye_pts, dtype=np.float32)[:, :2]
    horiz = float(np.linalg.norm(pts[0] - pts[3]))
    if horiz <= 1e-4:
        return None
    vert_a = float(np.linalg.norm(pts[1] - pts[5]))
    vert_b = float(np.linalg.norm(pts[2] - pts[4]))
    return float((vert_a + vert_b) / (2.0 * horiz))


def extract_ear_from_landmarks(
    landmarks_68: Any = None,
    landmarks_106: Any = None,
) -> float | None:
    """Extract mean Eye Aspect Ratio across both eyes from 68-pt or 106-pt landmarks."""
    if landmarks_68 is not None:
        arr = np.asarray(landmarks_68, dtype=np.float32)
        if arr.shape[0] >= 48:
            left = compute_ear(arr[36:42])
            right = compute_ear(arr[42:48])
            vals = [v for v in (left, right) if v is not None]
            if vals:
                return float(sum(vals) / len(vals))

    if landmarks_106 is not None:
        arr = np.asarray(landmarks_106, dtype=np.float32)
        if arr.shape[0] >= 106:
            # InsightFace 2d106 eye contours (33-40 left, 87-94 right; use 6-point subset)
            try:
                left = compute_ear(arr[[35, 36, 37, 39, 41, 42]])
                right = compute_ear(arr[[89, 90, 91, 93, 95, 96]])
                vals = [v for v in (left, right) if v is not None]
                if vals:
                    return float(sum(vals) / len(vals))
            except Exception:
                pass
    return None


def _extract_aligned_roi_gray(frame: np.ndarray, bbox: Any) -> np.ndarray | None:
    if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.size == 0:
        return None
    h, w = frame.shape[:2]
    if bbox is None or len(bbox) != 4:
        # Center crop fallback for raw history frames without per-frame bbox
        cx1, cy1 = w // 4, h // 4
        cx2, cy2 = max(cx1 + 8, (3 * w) // 4), max(cy1 + 8, (3 * h) // 4)
        roi = frame[cy1:cy2, cx1:cx2]
    else:
        x1, y1, x2, y2 = [int(round(float(v))) for v in bbox]
        x1, y1 = max(0, min(w - 1, x1)), max(0, min(h - 1, y1))
        x2, y2 = max(x1 + 1, min(w, x2)), max(y1 + 1, min(h, y2))
        roi = frame[y1:y2, x1:x2]
    if roi.size == 0:
        return None
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    return cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA)


def build_history_snapshot(
    frame: np.ndarray,
    roi_bbox: tuple[int, int, int, int],
    *,
    spatial_passed: bool,
    pose: Any = None,
    ear: float | None = None,
    timestamp: float | None = None,
) -> dict[str, Any]:
    """Create a lightweight volatile RAM snapshot (64x64 gray) for session temporal history."""
    roi_gray = _extract_aligned_roi_gray(frame, roi_bbox)
    return {
        "roi_gray": roi_gray,
        "bbox": list(roi_bbox),
        "spatial_passed": bool(spatial_passed),
        "pose": [float(v) for v in pose] if pose is not None and len(pose) >= 2 else None,
        "ear": ear,
        "timestamp": float(timestamp if timestamp is not None else time.time()),
    }


class LivenessFrameHistory:
    """Thread-safe per-session sliding window buffer storing lightweight face snapshots."""

    def __init__(self, maxlen: int = 8, ttl_seconds: float = 4.0) -> None:
        self._lock = threading.Lock()
        self._maxlen = maxlen
        self._ttl = ttl_seconds
        self._buffers: dict[str, deque[dict[str, Any]]] = defaultdict(lambda: deque(maxlen=self._maxlen))

    def get(self, key: str) -> list[dict[str, Any]]:
        now = time.time()
        with self._lock:
            buf = self._buffers.get(key)
            if not buf:
                return []
            fresh = [entry for entry in buf if (now - float(entry.get("timestamp", now))) <= self._ttl]
            if len(fresh) != len(buf):
                self._buffers[key] = deque(fresh, maxlen=self._maxlen)
            return list(fresh)

    def append(self, key: str, snapshot: dict[str, Any]) -> None:
        with self._lock:
            self._buffers[key].append(snapshot)

    def clear(self, key_prefix: str | None = None) -> None:
        with self._lock:
            if key_prefix is None:
                self._buffers.clear()
            else:
                to_del = [k for k in self._buffers if k == key_prefix or k.startswith(f"{key_prefix}:")]
                for k in to_del:
                    del self._buffers[k]


def _normalize_history_entry(entry: Any, fallback_bbox: tuple[int, int, int, int]) -> dict[str, Any] | None:
    if isinstance(entry, np.ndarray):
        roi_gray = _extract_aligned_roi_gray(entry, fallback_bbox)
        if roi_gray is None:
            return None
        return {"roi_gray": roi_gray, "bbox": list(fallback_bbox), "spatial_passed": True, "pose": None, "ear": None}
    if isinstance(entry, dict):
        roi_gray = entry.get("roi_gray")
        if roi_gray is None and entry.get("frame") is not None:
            roi_gray = _extract_aligned_roi_gray(entry["frame"], entry.get("bbox") or fallback_bbox)
        if roi_gray is None:
            return None
        return {
            "roi_gray": roi_gray,
            "bbox": entry.get("bbox", list(fallback_bbox)),
            "spatial_passed": entry.get("spatial_passed", True),
            "pose": entry.get("pose"),
            "ear": entry.get("ear"),
        }
    return None


def analyze_temporal_motion(
    frame: np.ndarray,
    roi_bbox: tuple[int, int, int, int],
    frame_history: Any,
    config: AntiSpoofingConfig,
    *,
    spatial_passed: bool = True,
    pose: Any = None,
    landmarks_68: Any = None,
    landmarks_106: Any = None,
) -> TemporalMotionResult:
    """
    Defense 2 (Temporal Consistency) + Defense 3 (Static Image / Pre-Recorded Loop / Micro-Motion):
    - Requires `config.require_temporal_frames` consecutive frames passing spatial liveness.
    - Detects static frozen images & periodic pre-recorded frame loops.
    - Evaluates passive micro-motion, head-pose jitter, and Eye Aspect Ratio (EAR) blink cues.
    """
    ear_curr = extract_ear_from_landmarks(landmarks_68=landmarks_68, landmarks_106=landmarks_106)
    curr_gray = _extract_aligned_roi_gray(frame, roi_bbox)
    if curr_gray is None:
        return TemporalMotionResult(False, 0.0, SPOOF_TEMPORAL_PENDING, 0, ear_curr, 0.0, 0.0, 0.0, "Empty ROI")

    parsed_hist: list[dict[str, Any]] = []
    if frame_history:
        for item in frame_history:
            norm = _normalize_history_entry(item, roi_bbox)
            if norm is not None:
                parsed_hist.append(norm)

    # Count consecutive frames passing spatial checks leading up to current frame
    consecutive_valid = 1 if spatial_passed else 0
    if spatial_passed:
        for prev in reversed(parsed_hist):
            if prev.get("spatial_passed", True):
                consecutive_valid += 1
            else:
                break

    if consecutive_valid < config.require_temporal_frames:
        return TemporalMotionResult(
            passed=False,
            score=0.45,
            spoof_type=SPOOF_TEMPORAL_PENDING,
            consecutive_valid_frames=consecutive_valid,
            ear_avg=ear_curr,
            ear_variance=0.0,
            pose_variance=0.0,
            motion_mad=0.0,
            reason=f"Awaiting {config.require_temporal_frames} consecutive live frames ({consecutive_valid}/{config.require_temporal_frames})",
        )

    # Compare aligned face ROI across consecutive history frames
    prev_rois = [p["roi_gray"] for p in parsed_hist if p.get("roi_gray") is not None]
    consecutive_mads: list[float] = []
    # Normalize illumination mean per ROI so auto-exposure drift doesn't mask frozen photos
    # and compute structural micro-motion in eye/mouth central regions.
    all_rois = prev_rois[-(config.max_history_frames - 1) :] + [curr_gray]
    for a, b in zip(all_rois[:-1], all_rois[1:]):
        a_f = a.astype(np.float32) - float(np.mean(a))
        b_f = b.astype(np.float32) - float(np.mean(b))
        # Evaluate inner expression band (eyes + nose + mouth)
        mad = float(np.mean(np.abs(a_f[10:56, 10:54] - b_f[10:56, 10:54])))
        consecutive_mads.append(mad)

    max_motion_mad = max(consecutive_mads) if consecutive_mads else 0.0
    if len(all_rois) >= 3:
        first_f = all_rois[0].astype(np.float32) - float(np.mean(all_rois[0]))
        last_f = all_rois[-1].astype(np.float32) - float(np.mean(all_rois[-1]))
        cum_mad = float(np.mean(np.abs(first_f[10:56, 10:54] - last_f[10:56, 10:54])))
        max_motion_mad = max(max_motion_mad, cum_mad)

    # Check periodic pre-recorded loop: current frame closely matches a non-adjacent earlier frame (k >= 2 back)
    loop_detected = False
    if len(prev_rois) >= 2:
        c_norm = curr_gray.astype(np.float32) - float(np.mean(curr_gray))
        for earlier in prev_rois[:-1]:
            e_norm = earlier.astype(np.float32) - float(np.mean(earlier))
            loop_mad = float(np.mean(np.abs(c_norm[10:56, 10:54] - e_norm[10:56, 10:54])))
            # Only flag loop if motion occurred between intermediate frames yet returned to near-identical frame
            if loop_mad < config.loop_repeat_mad_threshold and max_motion_mad >= config.min_frame_motion_mad:
                loop_detected = True
                break

    # Aggregate EAR & pose variance across history window
    ears = [p["ear"] for p in parsed_hist if p.get("ear") is not None]
    if ear_curr is not None:
        ears.append(ear_curr)
    ear_var = float(np.std(ears)) if len(ears) >= 2 else 0.0

    poses = [p["pose"][:2] for p in parsed_hist if p.get("pose") is not None]
    if pose is not None and len(pose) >= 2:
        poses.append([float(pose[0]), float(pose[1])])
    pose_var = float(np.mean(np.std(np.array(poses, dtype=np.float32), axis=0))) if len(poses) >= 2 else 0.0

    # Micro-motion validation: accept if facial ROI has non-frozen subtle pixel motion OR pose/EAR variance
    has_micro_motion = (max_motion_mad >= config.min_frame_motion_mad) or (pose_var >= 0.25) or (ear_var >= 0.012)

    if loop_detected:
        return TemporalMotionResult(
            passed=False,
            score=0.15,
            spoof_type=SPOOF_STATIC_REPLAY,
            consecutive_valid_frames=consecutive_valid,
            ear_avg=ear_curr,
            ear_variance=ear_var,
            pose_variance=pose_var,
            motion_mad=max_motion_mad,
            reason="Periodic pre-recorded video loop detected across frames",
        )

    if not has_micro_motion:
        return TemporalMotionResult(
            passed=False,
            score=0.10,
            spoof_type=SPOOF_STATIC_REPLAY,
            consecutive_valid_frames=consecutive_valid,
            ear_avg=ear_curr,
            ear_variance=ear_var,
            pose_variance=pose_var,
            motion_mad=max_motion_mad,
            reason=f"Static/frozen frame detected (motion_mad={max_motion_mad:.3f})",
        )

    # Calibrate temporal confidence: bonus for EAR blink/micro-motion and pose variance
    motion_score = float(np.clip(max_motion_mad / 4.0, 0.5, 1.0))
    if ear_var >= 0.015 or pose_var >= 0.3:
        motion_score = min(1.0, motion_score + 0.1)

    return TemporalMotionResult(
        passed=True,
        score=motion_score,
        spoof_type="real",
        consecutive_valid_frames=consecutive_valid,
        ear_avg=ear_curr,
        ear_variance=ear_var,
        pose_variance=pose_var,
        motion_mad=max_motion_mad,
        reason="ok",
    )

