from __future__ import annotations

import time
from typing import Any

import numpy as np

from .cnn_mask import analyze_cnn_and_3d_mask
from .config import (
    AntiSpoofingConfig,
    DEFAULT_CONFIG,
    SPOOF_AMBIGUOUS,
    SPOOF_DIGITAL_SCREEN,
    SPOOF_MASK_3D,
    SPOOF_PRINT_PAPER,
    SPOOF_REAL,
    SPOOF_TEMPORAL_PENDING,
    SPOOF_VIRTUAL_CAMERA,
)
from .motion_liveness import analyze_temporal_motion, build_history_snapshot
from .quality import assess_face_quality
from .screen_replay import analyze_screen_replay
from .texture_print import analyze_print_attack
from .virtual_cam import analyze_virtual_cam_and_deepfake

FAIL_UI_MESSAGE = "Liveness check failed. Please look directly at the camera."
PENDING_UI_MESSAGE = "Liveness check failed. Please look directly at the camera."


def verify_liveness(
    frame: np.ndarray,
    face_bbox: Any,
    frame_history: Any = None,
    *,
    landmarks: Any = None,
    pose: Any = None,
    landmarks_68: Any = None,
    landmarks_106: Any = None,
    track_metadata: dict[str, Any] | None = None,
    config: AntiSpoofingConfig | None = None,
) -> dict[str, Any]:
    """
    Isolated Pre-Verification Gatekeeper Entry Point.

    Evaluates a detected face across 5 Presentation Attack Detection layers:
      0. Fail-closed quality/focus/lighting/occlusion gate
      1. Virtual camera & stream injection / deepfake boundary & noise checks
      2. Digital screen moire & backlight color-cast checks
      3. Print & paper FFT/LBP micro-texture & specular glare checks
      4. Pretrained ONNX passive liveness CNN (MiniFASNetV2 2.7x padded + InsightFace liveness) & 3D mask skin/seam checks
      5. Multi-frame temporal consistency, EAR/micro-motion, & static-loop rejection

    Returns:
      {
        "is_live": bool,
        "confidence": float,
        "spoof_type": str,
        "message": str,
        "checks": dict,
      }
    """
    cfg = config or DEFAULT_CONFIG
    t_start = time.perf_counter()

    try:
        # 0. Fail-closed quality & geometry check
        q_res = assess_face_quality(frame, face_bbox, cfg)
        if not q_res.passed:
            return {
                "is_live": False,
                "confidence": 0.0,
                "spoof_type": q_res.spoof_type,
                "message": FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": False, "reason": q_res.reason, "laplacian_var": q_res.laplacian_var, "brightness": q_res.brightness},
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        roi_bbox = q_res.roi_bbox

        # 1. Virtual Camera / Stream Injection & Deepfake Boundary Check
        v_res = analyze_virtual_cam_and_deepfake(frame, roi_bbox, cfg, track_metadata=track_metadata)
        if not v_res.passed:
            return {
                "is_live": False,
                "confidence": round(v_res.score, 4),
                "spoof_type": SPOOF_VIRTUAL_CAMERA,
                "message": FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": True, "laplacian_var": q_res.laplacian_var, "brightness": q_res.brightness},
                    "virtual_cam": {"passed": False, "reason": v_res.reason, "boundary_ratio": v_res.boundary_ratio, "noise_mismatch_ratio": v_res.noise_mismatch_ratio},
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        # 2. Digital Screen & Video Replay Check (Moire, Color-Cast, Screen Glare)
        s_res = analyze_screen_replay(frame, roi_bbox, cfg)
        if not s_res.passed:
            return {
                "is_live": False,
                "confidence": round(s_res.score, 4),
                "spoof_type": SPOOF_DIGITAL_SCREEN,
                "message": FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": True},
                    "virtual_cam": {"passed": True},
                    "screen_replay": {
                        "passed": False,
                        "reason": s_res.reason,
                        "moire_luma_z": s_res.moire_luma_z,
                        "moire_chroma_z": s_res.moire_chroma_z,
                        "blue_cast_ratio": s_res.blue_cast_ratio,
                    },
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        # 3. Print & Paper Attacks (LBP Texture, 2D FFT Halftones, Planar Paper Glare)
        p_res = analyze_print_attack(frame, roi_bbox, cfg)
        if not p_res.passed:
            return {
                "is_live": False,
                "confidence": round(p_res.score, 4),
                "spoof_type": SPOOF_PRINT_PAPER,
                "message": FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": True},
                    "virtual_cam": {"passed": True},
                    "screen_replay": {"passed": True, "score": s_res.score},
                    "print_paper": {
                        "passed": False,
                        "reason": p_res.reason,
                        "lbp_entropy": p_res.lbp_entropy,
                        "fft_peak_z": p_res.fft_peak_z,
                        "glare_ratio": p_res.glare_ratio,
                    },
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        # 4. 3D Mask & Silicone CNN (MiniFASNetV2 2.7x Padded Crop + InsightFace Liveness + Seam/Skin)
        c_res = analyze_cnn_and_3d_mask(frame, roi_bbox, cfg, landmarks=landmarks)
        if not c_res.passed:
            return {
                "is_live": False,
                "confidence": round(c_res.score, 4),
                "spoof_type": SPOOF_MASK_3D,
                "message": FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": True},
                    "virtual_cam": {"passed": True},
                    "screen_replay": {"passed": True, "score": s_res.score},
                    "print_paper": {"passed": True, "score": p_res.score},
                    "cnn_mask": {
                        "passed": False,
                        "reason": c_res.reason,
                        "minifasnet_score": c_res.minifasnet_score,
                        "insightface_live_score": c_res.insightface_live_score,
                        "skin_cr_std": c_res.skin_cr_std,
                        "seam_ratio": c_res.seam_ratio,
                    },
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        # 5. Multi-Frame Temporal Consistency, Micro-Motion / EAR & Anti-Loop Check
        t_res = analyze_temporal_motion(
            frame,
            roi_bbox,
            frame_history,
            cfg,
            spatial_passed=True,
            pose=pose,
            landmarks_68=landmarks_68,
            landmarks_106=landmarks_106,
        )
        if not t_res.passed:
            conf = 0.5 * c_res.score + 0.5 * t_res.score if t_res.spoof_type == SPOOF_TEMPORAL_PENDING else t_res.score
            return {
                "is_live": False,
                "confidence": round(float(conf), 4),
                "spoof_type": t_res.spoof_type,
                "message": PENDING_UI_MESSAGE if t_res.spoof_type == SPOOF_TEMPORAL_PENDING else FAIL_UI_MESSAGE,
                "checks": {
                    "quality": {"passed": True},
                    "virtual_cam": {"passed": True},
                    "screen_replay": {"passed": True, "score": s_res.score},
                    "print_paper": {"passed": True, "score": p_res.score},
                    "cnn_mask": {"passed": True, "score": c_res.score, "minifasnet_score": c_res.minifasnet_score},
                    "temporal_motion": {
                        "passed": False,
                        "reason": t_res.reason,
                        "consecutive_valid": t_res.consecutive_valid_frames,
                        "motion_mad": t_res.motion_mad,
                        "ear_avg": t_res.ear_avg,
                        "ear_variance": t_res.ear_variance,
                    },
                    "snapshot": build_history_snapshot(
                        frame, roi_bbox, spatial_passed=True, pose=pose, ear=t_res.ear_avg
                    ),
                    "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
                },
            }

        # Weighted fusion score across all 5 independent layers
        fused_confidence = (
            0.40 * c_res.score
            + 0.20 * s_res.score
            + 0.15 * p_res.score
            + 0.10 * v_res.score
            + 0.15 * t_res.score
        )
        fused_confidence = float(np.clip(fused_confidence, 0.0, 1.0))

        is_live = fused_confidence >= cfg.min_pass_confidence
        spoof_type = SPOOF_REAL if is_live else SPOOF_AMBIGUOUS

        return {
            "is_live": bool(is_live),
            "confidence": round(fused_confidence, 4),
            "spoof_type": spoof_type,
            "message": "Liveness verified" if is_live else FAIL_UI_MESSAGE,
            "checks": {
                "quality": {"passed": True, "laplacian_var": round(q_res.laplacian_var, 2), "brightness": round(q_res.brightness, 1)},
                "virtual_cam": {"passed": True, "score": round(v_res.score, 4)},
                "screen_replay": {"passed": True, "score": round(s_res.score, 4)},
                "print_paper": {"passed": True, "score": round(p_res.score, 4)},
                "cnn_mask": {
                    "passed": True,
                    "score": round(c_res.score, 4),
                    "minifasnet_score": round(c_res.minifasnet_score, 4) if c_res.minifasnet_score is not None else None,
                    "insightface_live_score": round(c_res.insightface_live_score, 4) if c_res.insightface_live_score is not None else None,
                },
                "temporal_motion": {
                    "passed": True,
                    "score": round(t_res.score, 4),
                    "consecutive_valid": t_res.consecutive_valid_frames,
                    "motion_mad": round(t_res.motion_mad, 3),
                    "ear_avg": round(t_res.ear_avg, 3) if t_res.ear_avg is not None else None,
                    "ear_variance": round(t_res.ear_variance, 4),
                },
                "snapshot": build_history_snapshot(
                    frame, roi_bbox, spatial_passed=True, pose=pose, ear=t_res.ear_avg
                ),
                "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
            },
        }
    except Exception as exc:
        # Strict fail-closed safeguard on any unexpected error
        return {
            "is_live": False,
            "confidence": 0.0,
            "spoof_type": SPOOF_AMBIGUOUS,
            "message": FAIL_UI_MESSAGE,
            "checks": {
                "error": str(exc),
                "latency_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
            },
        }

