import uuid
from datetime import UTC, datetime

from app.models.attendee import Attendee
from app.models.embedding import Embedding
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession


async def update_consent(
    session: AsyncSession, attendee_id: uuid.UUID, consent_given: bool
) -> Attendee | None:
    attendee = await session.get(Attendee, attendee_id)
    if attendee is None:
        return None
    attendee.consent_given = consent_given
    attendee.consent_given_at = datetime.now(UTC) if consent_given else None
    await session.flush()
    return attendee


async def get_embeddings(
    session: AsyncSession, attendee_id: uuid.UUID
) -> list[Embedding]:
    result = await session.execute(
        select(Embedding)
        .where(Embedding.attendee_id == attendee_id)
        .order_by(Embedding.created_at.desc())
    )
    return list(result.scalars().all())


async def prune_excess_embeddings(
    session: AsyncSession,
    attendee_id: uuid.UUID,
    max_allowed: int = 6,
) -> None:
    """
    Ensure an attendee has at most `max_allowed` embeddings (default 6),
    and at most 1 embedding per unique camera_angle.
    Keeps the newest embeddings and deletes older/duplicate ones.
    """
    result = await session.execute(
        select(Embedding)
        .where(Embedding.attendee_id == attendee_id)
        .order_by(Embedding.created_at.desc())
    )
    all_embs = list(result.scalars().all())

    seen_angles: set[str] = set()
    kept: list[Embedding] = []
    to_delete: list[Embedding] = []

    for emb in all_embs:
        if emb.camera_angle:
            if emb.camera_angle in seen_angles:
                to_delete.append(emb)
                continue
            seen_angles.add(emb.camera_angle)
        kept.append(emb)

    if len(kept) > max_allowed:
        to_delete.extend(kept[max_allowed:])

    for emb in to_delete:
        await session.delete(emb)

    if to_delete:
        await session.flush()


async def save_embedding(
    session: AsyncSession,
    attendee_id: uuid.UUID,
    embedding_bytes: bytes,
    camera_angle: str | None = None,
) -> Embedding:
    """
    Saves or updates a biometric embedding for an attendee.
    - If camera_angle is given and an embedding with that angle already exists, updates it.
    - Enforces a maximum of 6 embeddings per attendee (prunes oldest if full).
    """
    # 1. Prune any duplicate angles first
    await prune_excess_embeddings(session, attendee_id, max_allowed=6)

    # 2. If camera_angle is provided, check if one already exists to update
    if camera_angle:
        result = await session.execute(
            select(Embedding).where(
                Embedding.attendee_id == attendee_id,
                Embedding.camera_angle == camera_angle,
            )
        )
        existing = result.scalars().first()
        if existing:
            existing.embedding = embedding_bytes
            existing.created_at = datetime.now(UTC)
            await session.flush()
            return existing

    # 3. Check current count. If >= 6, remove the oldest embedding(s) to make room
    result = await session.execute(
        select(Embedding)
        .where(Embedding.attendee_id == attendee_id)
        .order_by(Embedding.created_at.asc())
    )
    current_embs = list(result.scalars().all())
    if len(current_embs) >= 6:
        to_delete_count = len(current_embs) - 5
        for old in current_embs[:to_delete_count]:
            await session.delete(old)
        await session.flush()

    # 4. Insert new embedding
    emb = Embedding(
        attendee_id=attendee_id,
        embedding=embedding_bytes,
        camera_angle=camera_angle,
        created_at=datetime.now(UTC),
    )
    session.add(emb)
    await session.flush()
    return emb


async def count_embeddings(session: AsyncSession, attendee_id: uuid.UUID) -> int:
    result = await session.execute(
        select(func.count(Embedding.id)).where(Embedding.attendee_id == attendee_id)
    )
    return result.scalar() or 0


async def delete_embedding(
    session: AsyncSession, attendee_id: uuid.UUID, embedding_id: uuid.UUID
) -> bool:
    result = await session.execute(
        select(Embedding).where(
            Embedding.id == embedding_id,
            Embedding.attendee_id == attendee_id,
        )
    )
    emb = result.scalar_one_or_none()
    if emb is None:
        return False
    await session.delete(emb)
    await session.flush()
    return True


async def delete_all_embeddings(session: AsyncSession, attendee_id: uuid.UUID) -> int:
    result = await session.execute(
        select(Embedding).where(Embedding.attendee_id == attendee_id)
    )
    embeddings = list(result.scalars().all())
    count = len(embeddings)
    for emb in embeddings:
        await session.delete(emb)
    await session.flush()
    return count


async def reset_registration(session: AsyncSession, attendee_id: uuid.UUID) -> bool:
    await delete_all_embeddings(session, attendee_id)
    return True
