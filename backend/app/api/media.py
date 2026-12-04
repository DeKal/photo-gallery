"""Media API: serve photo and face thumbnails from the database.

Image content is displayed straight from Google Drive by the frontend, so the
API no longer serves originals or thumbnails off local disk — only DB-stored
bytes (face crops, and any photo that still has ``thumb_data``).
"""

from __future__ import annotations

import urllib.request
from urllib.parse import quote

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


# The original lives on Google Drive; lh3 serves the bytes but sends no CORS
# headers, so a browser `fetch()` of it from our origin is blocked. The client
# then can only open the image in a tab (iOS Safari) or silently fail (in-app
# webviews like Messenger) — never a real "save". Proxying the bytes through our
# own origin with Content-Disposition: attachment makes Download work everywhere.
_DL_UA = "Mozilla/5.0 (compatible; PhotoCluster/1.0)"


@router.get("/photos/{photo_id}/download")
def download_photo(
    photo_id: int,
    session: Session = Depends(get_session),
    viewer: str | None = Depends(optional_admin),
) -> Response:
    """Stream a photo's Drive original back as a file attachment, else 404.

    Fetches the full-resolution original from Drive server-side (no CORS limit
    there) and returns it with a ``Content-Disposition: attachment`` header so
    the browser saves it under the original filename instead of navigating to
    it. A hidden photo is admin-only (404 otherwise), matching the thumb routes.
    """
    photo = session.get(Photo, photo_id)
    blocked = _hidden_blocked(photo, viewer)
    drive_id = photo.drive_file_id if photo is not None else None
    path = photo.path if photo is not None else None
    session.close()  # Release the pooled connection before the Drive fetch.

    if photo is None or blocked:
        raise HTTPException(status_code=404, detail="photo not found")
    if not drive_id:
        raise HTTPException(status_code=404, detail="no original available")

    # `=w4096` caps the long edge at 4096px: lh3 only ever downscales, so photos
    # smaller than that come through at native size while very large originals
    # (phone HEIC/JPEG) are bounded so the download isn't huge/slow.
    url = f"https://lh3.googleusercontent.com/d/{drive_id}=w4096"
    req = urllib.request.Request(url, headers={"User-Agent": _DL_UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = resp.read()
            ctype = resp.headers.get("Content-Type") or "image/jpeg"
    except Exception as exc:  # noqa: BLE001 - surface any fetch failure as 502
        raise HTTPException(status_code=502, detail="could not fetch original") from exc

    filename = (path or "").replace("\\", "/").split("/")[-1] or f"photo-{photo_id}.jpg"
    # RFC 5987: an ASCII-only fallback plus a UTF-8 encoded name for unicode
    # filenames (e.g. Vietnamese), so the saved name survives non-ASCII paths.
    ascii_name = filename.encode("ascii", "ignore").decode() or f"photo-{photo_id}.jpg"
    disposition = (
        f'attachment; filename="{ascii_name}"; '
        f"filename*=UTF-8''{quote(filename)}"
    )
    return Response(
        content=data,
        media_type=ctype,
        headers={"Content-Disposition": disposition},
    )
