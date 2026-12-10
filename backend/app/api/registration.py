import uuid

from app.config import settings
from app.database import get_session
from app.middleware.auth import require_admin
from app.models.user import User
from app.schemas.attendee import ConsentRequest
from app.schemas.registration import EmbeddingUploadResponse
from app.services import attendee_service, face_recognition, registration_service
from app.services.faiss_index import force_rebuild
from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

router = APIRouter(prefix="/api/registration", tags=["registration"])


@router.post("/preview")
async def preview_frame(
    file: UploadFile = File(...),
):
    image_bytes = await file.read()
    if len(image_bytes) > settings.max_image_size_bytes:
        return {
            "face_detected": False,
            "face_count": 0,
            "faces": [],
            "quality_pass": False,
            "hint": "Image too large — maximum 5 MB",
        }
    if not image_bytes:
        return {
            "face_detected": False,
            "face_count": 0,
            "faces": [],
            "quality_pass": False,
            "hint": "Empty image",
        }

    faces = await face_recognition.detect_faces(image_bytes)

    if not faces:
        return {
            "face_detected": False,
            "face_count": 0,
            "faces": [],
            "quality_pass": False,
            "hint": "No face detected — center your face in the frame",
        }

    faces.sort(
        key=lambda item: item.get("face_width", 0) * item.get("face_height", 0),
        reverse=True,
    )
    primary = faces[0]
    p_area = max(primary.get("face_width", 0) * primary.get("face_height", 0), 1)
    img_area = max(primary.get("img_width", 1) * primary.get("img_height", 1), 1)

    conflicting = [
        f for f in faces[1:]
        if f.get("det_score", 0) >= 0.65
        and ((f.get("face_width", 0) * f.get("face_height", 0)) / img_area) >= 0.10
        and ((f.get("face_width", 0) * f.get("face_height", 0)) / p_area) >= 0.55
    ]

    if conflicting:
        return {
            "face_detected": True,
            "face_count": len(conflicting) + 1,
            "faces": faces,
            "quality_pass": False,
            "hint": f"{len(conflicting) + 1} faces detected — ensure only you is in frame",
        }

    face = faces[0]
    area_ratio = (
        face["face_width"] * face["face_height"]
    ) / (face["img_width"] * face["img_height"])

    if area_ratio < 0.08:
        return {
            "face_detected": True,
            "face_count": 1,
            "faces": faces,
            "quality_pass": False,
            "hint": "Face too small — move closer to the camera",
        }

    yaw = abs(face["pose"][1])
    if yaw > 45:
        return {
            "face_detected": True,
            "face_count": 1,
            "faces": faces,
            "quality_pass": False,
            "hint": "Turn your face toward the camera",
        }

    return {
        "face_detected": True,
        "face_count": 1,
        "faces": faces,
        "quality_pass": True,
        "hint": "Perfect! Hold still...",
    }


from app.middleware.auth import DomainScope, get_current_user, get_domain_scope


def _assert_can_access_attendee_biometrics(scope: DomainScope, attendee: attendee_service.Attendee) -> None:
    if scope.is_super_admin:
        return
    if scope.institution_id and attendee.institution_id != scope.institution_id:
        raise HTTPException(status_code=404, detail="Attendee not found")
    # Self-access allowed
    if attendee.user_id == scope.user.id or (
        attendee.email and scope.user.email and attendee.email.lower() == scope.user.email.lower()
    ):
        return
    if scope.is_institution_admin:
        return
    if (scope.is_org_admin or scope.is_marshal) and attendee.organization_id in scope.assigned_org_ids:
        return
    raise HTTPException(
        status_code=403,
        detail="Not authorized to access or manage biometrics for this attendee",
    )


@router.post("/consent/{attendee_id}")
async def set_consent(
    attendee_id: uuid.UUID,
    body: ConsentRequest,
    session: AsyncSession = Depends(get_session),
    scope: DomainScope = Depends(get_domain_scope),
):
    attendee_obj = await attendee_service.get_attendee(session, attendee_id)
    if attendee_obj is None:
        raise HTTPException(status_code=404, detail="Attendee not found")
    _assert_can_access_attendee_biometrics(scope, attendee_obj)

    attendee = await registration_service.update_consent(session, attendee_id, body.consent_given)
    if attendee is None:
        raise HTTPException(status_code=404, detail="Attendee not found")
    return {
        "id": str(attendee.id),
        "identifier": attendee.identifier,
        "consent_given": attendee.consent_given,
        "consent_given_at": attendee.consent_given_at.isoformat()
        if attendee.consent_given_at
        else None,
    }


@router.post("/embeddings/{attendee_id}", response_model=EmbeddingUploadResponse)
async def upload_embedding(
    attendee_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    camera_angle: str | None = Form(None),
    session: AsyncSession = Depends(get_session),
    scope: DomainScope = Depends(get_domain_scope),
):
    attendee = await attendee_service.get_attendee(session, attendee_id)
    if attendee is None:
        raise HTTPException(status_code=404, detail="Attendee not found")
    _assert_can_access_attendee_biometrics(scope, attendee)

    image_bytes = await file.read()
    if len(image_bytes) > settings.max_image_size_bytes:
        raise HTTPException(
            status_code=400,
            detail=f"Image too large — maximum {settings.max_image_size_bytes // (1024*1024)} MB",
        )
    if not image_bytes:
        raise HTTPException(status_code=400, detail="Empty file")

    face_data = await face_recognition.extract_embeddings(
        image_bytes, min_det_score=settings.insightface_min_det_score
    )
    if not face_data:
        raise HTTPException(
            status_code=400,
            detail="No face detected in the uploaded image",
        )

    # Sort faces by area descending so the primary user face is first
    face_data.sort(
        key=lambda item: item[2].get("face_width", 0) * item[2].get("face_height", 0),
        reverse=True,
    )

    primary_info = face_data[0][2]
    primary_area = max(primary_info.get("face_width", 0) * primary_info.get("face_height", 0), 1)
    img_area = max(primary_info.get("img_width", 1) * primary_info.get("img_height", 1), 1)

    # Only flag multiple faces if there is a genuine second foreground person competing in frame
    conflicting_faces = []
    for item in face_data[1:]:
        det_score = item[1]
        info = item[2]
        area = info.get("face_width", 0) * info.get("face_height", 0)
        if (
            det_score >= 0.65
            and (area / img_area) >= 0.10
            and (area / primary_area) >= 0.55
        ):
            conflicting_faces.append(item)

    if conflicting_faces:
        raise HTTPException(
            status_code=400,
            detail="Multiple faces detected — ensure only one face is in frame",
        )

    embedding_bytes, det_score, face_info = face_data[0]

    if det_score < 0.45:
        raise HTTPException(
            status_code=400,
            detail=f"Face detection score too low ({det_score:.3f})",
        )

    area_ratio = (face_info["face_width"] * face_info["face_height"]) / (
        face_info["img_width"] * face_info["img_height"]
    )
    if area_ratio < 0.035:
        raise HTTPException(
            status_code=400,
            detail="Face too small — move closer to the camera",
        )

    pose = face_info.get("pose", [0, 0, 0])
    yaw = abs(pose[1]) if len(pose) > 1 else 0
    max_yaw = 75 if camera_angle in ['left', 'right'] else 55
    if yaw > max_yaw:
        raise HTTPException(
            status_code=400,
            detail="Turn your face toward the camera",
        )

    emb = await registration_service.save_embedding(
        session=session,
        attendee_id=attendee_id,
        embedding_bytes=embedding_bytes,
        camera_angle=camera_angle,
    )

    background_tasks.add_task(force_rebuild)

    return EmbeddingUploadResponse(
        attendee_id=str(attendee_id),
        embedding_id=str(emb.id),
        camera_angle=camera_angle,
        message=f"Face embedding saved (detection score: {det_score:.3f})",
    )


@router.get("/embeddings/{attendee_id}")
async def list_embeddings(
    attendee_id: uuid.UUID,
    session: AsyncSession = Depends(get_session),
    scope: DomainScope = Depends(get_domain_scope),
):
    attendee = await attendee_service.get_attendee(session, attendee_id)
    if attendee is None:
        raise HTTPException(status_code=404, detail="Attendee not found")
    _assert_can_access_attendee_biometrics(scope, attendee)

    embeddings = await registration_service.get_embeddings(session, attendee_id)
    return [
        {
            "id": str(e.id),
            "camera_angle": e.camera_angle,
            "created_at": e.created_at.isoformat(),
        }
        for e in embeddings
    ]
