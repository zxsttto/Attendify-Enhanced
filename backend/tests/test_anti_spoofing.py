from __future__ import annotations

import os
import sys
import types
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import cv2
import numpy as np
import pytest

# Ensure backend/ is importable as root package
_BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

from app import anti_spoofing
from app.anti_spoofing import (
    AntiSpoofingConfig,
    SPOOF_AMBIGUOUS,
    SPOOF_BLUR_OR_DARK,
    SPOOF_DIGITAL_SCREEN,
    SPOOF_MASK_3D,
    SPOOF_OCCLUDED,
    SPOOF_PRINT_PAPER,
    SPOOF_REAL,
    SPOOF_STATIC_REPLAY,
    SPOOF_TEMPORAL_PENDING,
    SPOOF_VIRTUAL_CAMERA,
    compute_ear,
    verify_liveness,
)
from app.models.attendance_session import AttendanceSession, SessionStatus
from app.models.attendee import Attendee
from app.models.event import Event
from app.schemas.scanner import FrameProcessResponse
from app.services import event_service, face_recognition, scanner_service


def _load_real_sample() -> tuple[np.ndarray, list[int], np.ndarray, list[float], np.ndarray]:
    """Load real portrait from repo uploads and detect bbox/kps/landmarks once."""
    img_path = os.path.join(
        _BACKEND_DIR,
        "uploads",
        "profile_photos",
        "41c20af5-31ed-4af9-b4ab-bb93fa1343a8_489b6983.jpg",
    )
    img_bytes = open(img_path, "rb").read()
    raw_img, _preproc, detected = face_recognition._detect_faces_for_gatekeeper_sync(
        img_bytes, min_det_score=0.3
    )
    assert raw_img is not None and len(detected) >= 1
    det = detected[0]
    return raw_img, det["bbox"], det["kps"], det["pose"], det["landmark_3d_68"]


def _simulate_natural_next_frame(base_img: np.ndarray) -> np.ndarray:
    """Create a realistic consecutive live webcam frame with subtle natural head/eye micro-motion & lighting variance."""
    h, w = base_img.shape[:2]
    mat = np.float32([[1.0, 0.0, 2.5], [0.0, 1.0, 1.5]])
    shifted = cv2.warpAffine(base_img, mat, (w, h), borderMode=cv2.BORDER_REPLICATE)
    # Apply subtle localized expression/lighting micro-variation (like natural eye/cheek shift)
    rng = np.random.default_rng(42)
    noise = rng.normal(0.0, 2.2, shifted.shape).astype(np.float32)
    out = np.clip(shifted.astype(np.float32) + noise, 0, 255).astype(np.uint8)
    return out


# ==============================================================================
# 1. Fail-Closed Quality & Edge Case Tests
# ==============================================================================
def test_fail_closed_invalid_and_ambiguous_inputs():
    res_none = verify_liveness(None, [0, 0, 100, 100], [])  # type: ignore[arg-type]
    assert res_none["is_live"] is False
    assert res_none["spoof_type"] == SPOOF_AMBIGUOUS

    blank = np.zeros((200, 200, 3), dtype=np.uint8)
    res_dark = verify_liveness(blank, [20, 20, 160, 160], [])
    assert res_dark["is_live"] is False
    assert res_dark["spoof_type"] == SPOOF_BLUR_OR_DARK

    res_bad_bbox = verify_liveness(np.full((200, 200, 3), 120, dtype=np.uint8), [10, 10, 20, 20], [])
    assert res_bad_bbox["is_live"] is False


def test_fail_closed_blurry_and_occluded_real_face():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()

    # Severe Gaussian blur simulating out-of-focus / low-res print
    blurry = cv2.GaussianBlur(raw_img, (41, 41), 15.0)
    res_blur = verify_liveness(blurry, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_blur["is_live"] is False
    assert res_blur["spoof_type"] == SPOOF_BLUR_OR_DARK

    # Solid occlusion card covering inner face
    occluded = raw_img.copy()
    x1, y1, x2, y2 = bbox
    cx1 = x1 + int((x2 - x1) * 0.12)
    cy1 = y1 + int((y2 - y1) * 0.12)
    cx2 = x2 - int((x2 - x1) * 0.12)
    cy2 = y2 - int((y2 - y1) * 0.12)
    occluded[cy1:cy2, cx1:cx2] = (128, 128, 128)
    res_occ = verify_liveness(occluded, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_occ["is_live"] is False
    assert res_occ["spoof_type"] in (SPOOF_OCCLUDED, SPOOF_BLUR_OR_DARK)


# ==============================================================================
# 2. Attack Defenses (All 5 Spoof Categories)
# ==============================================================================
def test_defense_1_print_and_paper_attack():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()
    h, w = raw_img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]

    # Simulate CMYK halftone print grid + glossy paper specular sheen
    halftone = raw_img.astype(np.float32) * (0.82 + 0.18 * np.sin(xx * 1.65) * np.sin(yy * 1.65))[..., None]
    # Add broad glossy reflection stripe on forehead/cheek
    x1, y1, x2, y2 = bbox
    halftone[y1 + 20 : y1 + 140, x1 + 20 : x2 - 20] += 95.0
    print_attack = np.clip(halftone, 0, 255).astype(np.uint8)

    res = verify_liveness(print_attack, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res["is_live"] is False
    assert res["spoof_type"] in (SPOOF_PRINT_PAPER, SPOOF_DIGITAL_SCREEN, SPOOF_MASK_3D)


def test_defense_2_digital_screen_moire_and_blue_cast():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()
    h, w = raw_img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]

    # Simulate smartphone OLED/LCD moire RGB subpixel grid + cool blue backlight cast
    screen_img = raw_img.astype(np.float32)
    screen_img[:, :, 0] = np.clip(screen_img[:, :, 0] * 1.45 + 32.0 * np.sin(xx * 1.25) + 25.0, 0, 255)
    screen_img[:, :, 1] = np.clip(screen_img[:, :, 1] * 0.92 + 28.0 * np.sin(xx * 1.25 + 1.0), 0, 255)
    screen_img[:, :, 2] = np.clip(screen_img[:, :, 2] * 0.80 + 30.0 * np.cos(yy * 1.15), 0, 255)
    screen_u8 = screen_img.astype(np.uint8)

    res = verify_liveness(screen_u8, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res["is_live"] is False
    assert res["spoof_type"] == SPOOF_DIGITAL_SCREEN


def test_defense_3_static_image_loop_and_ear_blink():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()

    # Single frame without history -> fail-closed temporal_pending
    res_first = verify_liveness(raw_img, bbox, [], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_first["is_live"] is False
    assert res_first["spoof_type"] == SPOOF_TEMPORAL_PENDING

    # Exact duplicate / frozen static image -> static_replay
    res_frozen = verify_liveness(raw_img, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_frozen["is_live"] is False
    assert res_frozen["spoof_type"] == SPOOF_STATIC_REPLAY

    # Periodic pre-recorded loop [A, B, A] -> static_replay
    frame_b = _simulate_natural_next_frame(raw_img)
    res_loop = verify_liveness(
        raw_img,
        bbox,
        [raw_img, frame_b],
        landmarks=kps,
        pose=pose,
        landmarks_68=lm68,
    )
    assert res_loop["is_live"] is False
    assert res_loop["spoof_type"] == SPOOF_STATIC_REPLAY

    # Eye Aspect Ratio check on real landmarks (open vs simulated closed eye)
    open_ear = compute_ear(lm68[36:42])
    assert open_ear is not None and open_ear > 0.16
    closed_eye = lm68[36:42].copy()
    closed_eye[1, 1] = closed_eye[5, 1] = closed_eye[0, 1]
    closed_eye[2, 1] = closed_eye[4, 1] = closed_eye[3, 1]
    closed_ear = compute_ear(closed_eye)
    assert closed_ear is not None and closed_ear < 0.05


def test_defense_4_3d_mask_and_missing_model_fail_closed():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()
    next_frame = _simulate_natural_next_frame(raw_img)

    # Simulate flat monotone matte silicone mask over skin (uniform monochrome grayscale/desaturated skin Cr)
    mask_img = raw_img.copy()
    gray_3ch = cv2.cvtColor(cv2.cvtColor(mask_img, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR)
    x1, y1, x2, y2 = bbox
    mask_img[y1:y2, x1:x2] = gray_3ch[y1:y2, x1:x2]

    res_mask = verify_liveness(mask_img, bbox, [mask_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_mask["is_live"] is False
    assert res_mask["spoof_type"] in (SPOOF_MASK_3D, SPOOF_STATIC_REPLAY)

    # Missing ONNX model must fail closed
    missing_cfg = AntiSpoofingConfig(
        minifasnet_model_path="nonexistent_minifasnet.onnx",
        insightface_liveness_path="nonexistent_liveness.onnx",
    )
    with patch("app.anti_spoofing.cnn_mask._MINIFASNET_SESSION", None), patch(
        "app.anti_spoofing.cnn_mask._MINIFASNET_META", None
    ), patch("app.anti_spoofing.cnn_mask._IF_LIVENESS_ADAPTER", None):
        res_no_model = verify_liveness(
            next_frame, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68, config=missing_cfg
        )
        assert res_no_model["is_live"] is False


def test_defense_5_virtual_camera_and_deepfake_noise_mismatch():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()
    next_frame = _simulate_natural_next_frame(raw_img)

    # Block known virtual camera driver metadata
    for driver in ("OBS Virtual Camera", "ManyCam Virtual Webcam", "Snap Camera", "XSplit VCam"):
        res_vcam = verify_liveness(
            next_frame,
            bbox,
            [raw_img],
            landmarks=kps,
            pose=pose,
            landmarks_68=lm68,
            track_metadata={"label": driver, "readyState": "live", "enabled": True, "muted": False},
        )
        assert res_vcam["is_live"] is False
        assert res_vcam["spoof_type"] == SPOOF_VIRTUAL_CAMERA

    # Deepfake composite: over-smoothed denoised face inside noisy sensor background
    rng = np.random.default_rng(7)
    composite = np.clip(
        next_frame.astype(np.float32) + rng.normal(0.0, 22.0, next_frame.shape).astype(np.float32),
        0,
        255,
    ).astype(np.uint8)
    x1, y1, x2, y2 = bbox
    smooth_inner = cv2.GaussianBlur(next_frame[y1:y2, x1:x2], (15, 15), 4.0)
    composite[y1:y2, x1:x2] = smooth_inner

    res_df = verify_liveness(composite, bbox, [raw_img], landmarks=kps, pose=pose, landmarks_68=lm68)
    assert res_df["is_live"] is False


def test_real_live_sequence_passes_all_layers():
    raw_img, bbox, kps, pose, lm68 = _load_real_sample()
    frame2 = _simulate_natural_next_frame(raw_img)

    res = verify_liveness(
        frame2,
        bbox,
        [raw_img],
        landmarks=kps,
        pose=[pose[0] + 0.6, pose[1] - 0.5, pose[2]],
        landmarks_68=lm68,
        track_metadata={
            "label": "Logitech HD Webcam C920 (046d:082d)",
            "readyState": "live",
            "enabled": True,
            "muted": False,
            "canvasIntegrity": True,
            "streamFrozen": False,
        },
    )
    assert res["is_live"] is True, f"Expected real live sequence to pass, got: {res}"
    assert res["spoof_type"] == SPOOF_REAL
    assert res["confidence"] >= 0.70


# ==============================================================================
# 3. Embedding Equivalence & Non-Breaking Gatekeeper Hook Integration Tests
# ==============================================================================
def test_two_stage_embedding_matches_original_extract_embeddings_exactly():
    img_path = os.path.join(
        _BACKEND_DIR,
        "uploads",
        "profile_photos",
        "41c20af5-31ed-4af9-b4ab-bb93fa1343a8_489b6983.jpg",
    )
    img_bytes = open(img_path, "rb").read()

    orig_res = face_recognition._extract_embeddings_sync(img_bytes, min_det_score=0.3)
    raw_img, preproc_img, detected = face_recognition._detect_faces_for_gatekeeper_sync(
        img_bytes, min_det_score=0.3
    )
    two_stage_res = face_recognition._extract_embeddings_for_verified_sync(preproc_img, detected)

    assert len(orig_res) == len(two_stage_res) == 1
    emb1 = np.frombuffer(orig_res[0][0], dtype=np.float32)
    emb2 = np.frombuffer(two_stage_res[0][0], dtype=np.float32)
    cos_sim = float(np.dot(emb1, emb2) / (np.linalg.norm(emb1) * np.linalg.norm(emb2)))
    assert cos_sim >= 0.99999


@pytest.mark.asyncio
async def test_scanner_gatekeeper_halts_spoof_before_embedding_faiss_and_db_write():
    scanner_service.clear_scanner_cache()

    inst_id = uuid.uuid4()
    org_id = uuid.uuid4()
    event_id = uuid.uuid4()
    session_id = uuid.uuid4()
    now_dt = datetime.now(UTC)

    att_session = AttendanceSession(
        id=session_id,
        event_id=event_id,
        name="CCIS Morning Gate",
        status=SessionStatus.active,
        start_time=now_dt - timedelta(minutes=10),
        end_time=now_dt + timedelta(minutes=60),
    )
    event = Event(
        id=event_id,
        institution_id=inst_id,
        organization_id=org_id,
        name="IAS2 Defense",
    )

    mock_db = AsyncMock()

    async def fake_get(model_cls, pk):
        if model_cls is AttendanceSession:
            return att_session
        if model_cls is Event:
            return event
        return None

    mock_db.get.side_effect = fake_get

    img_path = os.path.join(
        _BACKEND_DIR,
        "uploads",
        "profile_photos",
        "41c20af5-31ed-4af9-b4ab-bb93fa1343a8_489b6983.jpg",
    )
    img_bytes = open(img_path, "rb").read()

    with patch(
        "app.services.face_recognition.extract_embeddings_for_verified_faces",
        new_callable=AsyncMock,
    ) as spy_extract, patch(
        "app.services.scanner_service.faiss_batch_search_institution"
    ) as spy_faiss, patch(
        "app.services.scanner_service.log_attendance",
        new_callable=AsyncMock,
    ) as spy_log:
        res = await scanner_service.process_frame(
            mock_db,
            session_id,
            img_bytes,
            camera_meta={"label": "OBS Virtual Camera", "readyState": "live"},
        )

        assert res["face_count"] >= 1
        assert res["identified"] is False
        assert res["new_checkin_count"] == 0
        assert len(res["identifications"]) == res["face_count"]
        assert res["identifications"][0]["is_live"] is False
        assert res["identifications"][0]["spoof_type"] == SPOOF_VIRTUAL_CAMERA
        assert res["identifications"][0]["message"] == anti_spoofing.FAIL_UI_MESSAGE

        # Strict non-bypass verification: embedding, FAISS, and DB write were NEVER invoked!
        spy_extract.assert_not_called()
        spy_faiss.assert_not_called()
        spy_log.assert_not_called()


@pytest.mark.asyncio
async def test_scanner_gatekeeper_unlocks_attendance_only_after_live_temporal_sequence():
    scanner_service.clear_scanner_cache()

    inst_id = uuid.uuid4()
    org_id = uuid.uuid4()
    event_id = uuid.uuid4()
    session_id = uuid.uuid4()
    attendee_id = uuid.uuid4()
    now_dt = datetime.now(UTC)

    att_session = AttendanceSession(
        id=session_id,
        event_id=event_id,
        name="CCIS Live Gate",
        status=SessionStatus.active,
        start_time=now_dt - timedelta(minutes=10),
        end_time=now_dt + timedelta(minutes=60),
    )
    event = Event(
        id=event_id,
        institution_id=inst_id,
        organization_id=org_id,
        name="IAS2 Live Gate",
    )
    attendee = Attendee(
        id=attendee_id,
        institution_id=inst_id,
        organization_id=org_id,
        first_name="Earlstephen",
        last_name="Senoran",
        identifier="2023-0001",
    )

    mock_db = AsyncMock()

    async def fake_get(model_cls, pk):
        if model_cls is AttendanceSession:
            return att_session
        if model_cls is Event:
            return event
        return None

    mock_db.get.side_effect = fake_get

    # Existing attendance query & Attendee batch query results
    empty_logs_res = MagicMock()
    empty_logs_res.all.return_value = []
    attendees_res = MagicMock()
    attendees_res.scalars.return_value.all.return_value = [attendee]
    mock_db.execute.side_effect = [empty_logs_res, attendees_res]

    raw_img, _, _, _, _ = _load_real_sample()
    ok1, buf1 = cv2.imencode(".jpg", raw_img)
    ok2, buf2 = cv2.imencode(".jpg", _simulate_natural_next_frame(raw_img))
    assert ok1 and ok2

    fake_log = MagicMock()
    fake_log.verified_at = now_dt

    with patch("app.services.scanner_service.faiss_is_institution_ready", return_value=True), patch(
        "app.services.scanner_service.faiss_batch_search_institution",
        return_value=[(0.91, attendee_id)],
    ) as spy_faiss, patch(
        "app.services.scanner_service.batch_verify_memberships",
        new_callable=AsyncMock,
        return_value={attendee_id},
    ), patch(
        "app.services.scanner_service.log_attendance",
        new_callable=AsyncMock,
        return_value=fake_log,
    ) as spy_log, patch(
        "app.services.scanner_service.broadcast_to_session",
        new_callable=AsyncMock,
    ):
        # Frame 1: warms temporal buffer, fail-closed (does NOT match or mark attendance)
        res1 = await scanner_service.process_frame(mock_db, session_id, buf1.tobytes())
        assert res1["identified"] is False
        assert res1["new_checkin_count"] == 0
        assert res1["identifications"][0]["is_live"] is False
        spy_faiss.assert_not_called()
        spy_log.assert_not_called()

        # Frame 2: passes consecutive temporal + CNN + print + screen + virtual cam checks -> unlocks attendance!
        res2 = await scanner_service.process_frame(mock_db, session_id, buf2.tobytes())
        assert res2["identified"] is True
        assert res2["new_checkin_count"] == 1
        assert res2["identifications"][0]["is_live"] is True
        assert res2["identifications"][0]["spoof_type"] == SPOOF_REAL
        assert res2["identifications"][0]["attendee_name"] == "Earlstephen Senoran"
        spy_faiss.assert_called_once()
        spy_log.assert_awaited_once()


def test_real_webcam_monitor_glow_and_far_framing_passes():
    raw_img, _, _, _, _ = _load_real_sample()

    # Simulate far 480p webcam framing
    wided_far = cv2.copyMakeBorder(raw_img, 300, 500, 900, 900, cv2.BORDER_REFLECT_101)
    far_1 = cv2.resize(wided_far, (640, 480), interpolation=cv2.INTER_AREA)
    far_2 = _simulate_natural_next_frame(far_1)
    _, enc_f1 = cv2.imencode(".jpg", far_1, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    _, enc_f2 = cv2.imencode(".jpg", far_2, [int(cv2.IMWRITE_JPEG_QUALITY), 85])

    r1, _, d1 = face_recognition._detect_faces_for_gatekeeper_sync(enc_f1.tobytes(), min_det_score=0.4)
    r2, _, d2 = face_recognition._detect_faces_for_gatekeeper_sync(enc_f2.tobytes(), min_det_score=0.4)
    assert len(d1) >= 1 and len(d2) >= 1

    res1 = verify_liveness(r1, d1[0]["bbox"], [], landmarks=d1[0]["kps"], pose=d1[0]["pose"], landmarks_68=d1[0]["landmark_3d_68"])
    assert res1["spoof_type"] == SPOOF_TEMPORAL_PENDING
    res2 = verify_liveness(r2, d2[0]["bbox"], [res1["checks"]["snapshot"]], landmarks=d2[0]["kps"], pose=d2[0]["pose"], landmarks_68=d2[0]["landmark_3d_68"])
    assert res2["is_live"] is True, f"Far webcam sequence failed: {res2}"

    # Simulate close-up laptop webcam under cool indoor monitor light + gentle denoising
    crop_480 = cv2.resize(raw_img[100:740, :], (640, 480), interpolation=cv2.INTER_AREA)
    glow_1 = np.clip(crop_480.astype(np.float32) * np.array([1.28, 1.02, 0.92]), 0, 255).astype(np.uint8)
    glow_2 = _simulate_natural_next_frame(glow_1)
    _, enc_g1 = cv2.imencode(".jpg", glow_1, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    _, enc_g2 = cv2.imencode(".jpg", glow_2, [int(cv2.IMWRITE_JPEG_QUALITY), 85])

    rg1, _, dg1 = face_recognition._detect_faces_for_gatekeeper_sync(enc_g1.tobytes(), min_det_score=0.4)
    rg2, _, dg2 = face_recognition._detect_faces_for_gatekeeper_sync(enc_g2.tobytes(), min_det_score=0.4)
    res_g1 = verify_liveness(rg1, dg1[0]["bbox"], [], landmarks=dg1[0]["kps"], pose=dg1[0]["pose"], landmarks_68=dg1[0]["landmark_3d_68"])
    assert res_g1["spoof_type"] == SPOOF_TEMPORAL_PENDING
    res_g2 = verify_liveness(rg2, dg2[0]["bbox"], [res_g1["checks"]["snapshot"]], landmarks=dg2[0]["kps"], pose=dg2[0]["pose"], landmarks_68=dg2[0]["landmark_3d_68"])
    assert res_g2["is_live"] is True, f"Monitor glow sequence failed: {res_g2}"


@pytest.mark.asyncio
async def test_session_not_started_surfaces_in_frame_response_and_activate_clamps_start_time():
    now_dt = datetime.now(UTC)
    session_id = uuid.uuid4()
    att_session = AttendanceSession(
        id=session_id,
        event_id=uuid.uuid4(),
        name="Future Session",
        status=SessionStatus.active,
        start_time=now_dt + timedelta(hours=8),
        end_time=now_dt + timedelta(hours=16),
    )

    mock_db = AsyncMock()
    mock_db.get.return_value = att_session
    res = await scanner_service.process_frame(mock_db, session_id, b"fake-jpeg")
    parsed = FrameProcessResponse(**res)
    assert parsed.session_not_started is True
    assert parsed.message == "Attendance session has not started yet."

    activated = await event_service.activate_session(mock_db, session_id)
    assert activated is not None
    assert activated.start_time <= datetime.now(UTC)


