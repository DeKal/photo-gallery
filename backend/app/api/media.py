"""Media API: serve photo and face thumbnails from the database.

Image content is displayed straight from Google Drive by the frontend, so the
API no longer serves originals or thumbnails off local disk — only DB-stored
bytes (face crops, and any photo that still has ``thumb_data``).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.db import get_session
from app.auth import optional_admin
from app.permissions import requires_admin
from app.models import Face, Photo

router = APIRouter()

# Thumbnails are content-addressed and never change for a given id, so allow the
# browser and any CDN (e.g. Vercel's edge) to cache them for a year. This turns
# a People/Similar page's burst of image requests into cache hits instead of
# repeated function invocations.
_CACHE = {"Cache-Control": "public, max-age=31536000, immutable"}


def _hidden_blocked(photo: Photo | None, viewer: str | None) -> bool:
    """True if ``photo`` is a hidden soft-hide that this caller may not see.

    Hidden photos are admin-only; a non-admin must not be able to pull the bytes
    even by guessing the id. Returns False (allowed) for admins and visible
    photos.
    """
    return (
        photo is not None
        and photo.hidden
        and requires_admin("photo.show_hidden")
        and viewer is None
    )


@router.get("/thumb/{photo_id}")
def get_thumb(
    photo_id: int,
    session: Session = Depends(get_session),
    viewer: str | None = Depends(optional_admin),
) -> Response:
    """Serve a photo's thumbnail JPEG from the DB, else 404.

    Only the DB-stored bytes are served; there is no on-disk fallback. Display
    goes straight from Drive, so this endpoint is a secondary path for photos
    that happen to have ``thumb_data``. A hidden photo's thumbnail is admin-only
    (404 otherwise).
    """
    photo = session.get(Photo, photo_id)
    blocked = _hidden_blocked(photo, viewer)
    data = photo.thumb_data if photo is not None else None
    # Return the pooled DB connection *before* streaming the file. FastAPI
    # otherwise holds the dependency's session open until the whole response is
    # sent, so a burst of image requests would pin every pooled connection for
    # the full transfer and exhaust the pool (QueuePool TimeoutError -> 500).
    session.close()
    if blocked:
        raise HTTPException(status_code=404, detail="thumbnail not found")
    if data is not None:
        return Response(content=bytes(data), media_type="image/jpeg", headers=_CACHE)
    raise HTTPException(status_code=404, detail="thumbnail not found")


@router.get("/face-thumb/{face_id}")
def get_face_thumb(
    face_id: int, session: Session = Depends(get_session)
) -> Response:
    """Serve a face's cropped thumbnail JPEG from the DB, else 404."""
    face = session.get(Face, face_id)
    data = face.thumb_data if face is not None else None
    session.close()  # Release the pooled connection before streaming (see above).
    if data is not None:
        return Response(content=bytes(data), media_type="image/jpeg", headers=_CACHE)
    raise HTTPException(status_code=404, detail="face thumbnail not found")
