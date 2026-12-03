"""Pydantic request/response models for the REST API."""

from __future__ import annotations

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict


class ScanRequest(BaseModel):
    """Request body for ``POST /scan``."""

    root_path: str
    # When set, every photo the scan touches (new or already-indexed) is added
    # to the album with this name (created if it does not exist yet).
    album_name: Optional[str] = None
    # Optional public Drive folder URL for a LOCAL scan: new photos are matched
    # to Drive file ids by basename (no download) so the UI can serve from Drive.
    drive_url: Optional[str] = None


class LoginRequest(BaseModel):
    """Request body for ``POST /auth/login``."""

    username: str
    password: str


class TokenOut(BaseModel):
    """Issued session token plus the authenticated username."""

    token: str
    username: str


class ScanStatus(BaseModel):
    """Progress snapshot of a scan, serialized from the ``Scan`` ORM row."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    root_path: str
    status: str
    done: int
    total: int
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None


class PersonOut(BaseModel):
    """A person cluster with cover face/photo and member count."""

    id: int
    name: Optional[str] = None
    cover_face_id: Optional[int] = None
    cover_photo_id: Optional[int] = None
    face_count: int
    hidden: bool = False


class PersonListOut(BaseModel):
    """A page of the People listing plus the total matching count."""

    total: int
    items: list[PersonOut]


class PhotoOut(BaseModel):
    """A photo in listings (e.g. the photos belonging to a person)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    path: str
    drive_file_id: Optional[str] = None
    favorite: bool = False
    hidden: bool = False


class PhotoDetailOut(PhotoOut):
    """A single photo plus (optionally) its neighbors in a filtered listing.

    Inherits ``favorite``/``hidden`` from ``PhotoOut`` so a deep-linked viewer
    gets the star state from the same detail call instead of a separate
    round-trip.
    """

    prev: Optional[PhotoOut] = None
    next: Optional[PhotoOut] = None


class PhotoPerson(BaseModel):
    """A person present in a photo, for cross-check tags that link out."""

    id: int
    name: Optional[str] = None


class PhotoFace(BaseModel):
    """One detected face box in a photo, for position tags in the viewer.

    ``bbox`` is ``[x1, y1, x2, y2]`` in the photo's original pixel coordinates
    (measured against :attr:`PhotoFacesOut.width`/``height``), so the UI can
    place the box as a percentage of the displayed image. ``person_id`` is set
    only when the face clustered into a (non-hidden) person; unassigned faces
    carry a box but no link. ``id`` is the face row id, so the viewer can detach
    a mis-tagged face from its person.
    """

    id: int
    bbox: list[float]
    person_id: Optional[int] = None
    person_name: Optional[str] = None


class PhotoFacesOut(BaseModel):
    """Face boxes for a single photo plus the dims the boxes are measured in."""

    width: Optional[int] = None
    height: Optional[int] = None
    faces: list[PhotoFace] = []


class PhotoListItem(BaseModel):
    """A photo in the flat All-Photos library listing, with light EXIF."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    path: str
    width: Optional[int] = None
    height: Optional[int] = None
    taken_at: Optional[datetime] = None
    drive_file_id: Optional[str] = None
    # Cross-check tags: faces detected, and the persons they clustered into.
    face_count: int = 0
    person_count: int = 0
    persons: list[PhotoPerson] = []
    favorite: bool = False
    hidden: bool = False


class PhotoListOut(BaseModel):
    """A page of the All-Photos listing plus the total matching count."""

    total: int
    items: list[PhotoListItem]


class PhotoPageOut(BaseModel):
    """A page of a photo listing (person/cluster photos) plus total count."""

    total: int
    items: list[PhotoOut]


class SimClusterOut(BaseModel):
    """A visual-similarity cluster with a cover photo and member count."""

    id: int
    label: Optional[str] = None
    cover_photo_id: Optional[int] = None
    # Drive id of the cover photo (if any), so the cover renders from Drive when
    # its local thumb_data has been dropped.
    cover_drive_file_id: Optional[str] = None
    photo_count: int
    # Distinct names of people appearing in the cluster's photos (for filtering).
    person_names: list[str] = []


class SimilarPhoto(BaseModel):
    """A photo near a query photo, by cosine distance (smaller = closer)."""

    photo_id: int
    distance: float
    path: Optional[str] = None
    drive_file_id: Optional[str] = None


class RenameRequest(BaseModel):
    """Request body for ``PATCH /persons/{id}``."""

    name: str


class FaceOut(BaseModel):
    """A single detected face belonging to a person."""

    id: int
    photo_id: int
    det_score: float
    is_cover: bool = False


class SetCoverRequest(BaseModel):
    """Request body for ``POST /persons/{id}/cover``."""

    face_id: int


class MergeRequest(BaseModel):
    """Request body for ``POST /persons/merge``."""

    ids: list[int]


class MoveFacesRequest(BaseModel):
    """Request body for ``POST /faces/move``.

    ``person_id`` is ``None`` to create a new unnamed person for the faces.
    """

    face_ids: list[int]
    person_id: Optional[int] = None


class DetachFacesRequest(BaseModel):
    """Request body for ``POST /faces/detach``: unassign faces from any person.

    Used to correct a mis-tag — the listed faces are removed from whatever
    person they were on and left unassigned (not moved to a new person).
    """

    face_ids: list[int]


class AlbumOut(BaseModel):
    """An album with its photo count and a cover photo for the card."""

    id: int
    name: str
    photo_count: int = 0
    cover_photo_id: Optional[int] = None
    cover_drive_file_id: Optional[str] = None


class AlbumCreate(BaseModel):
    """Request body for ``POST /albums`` and ``PATCH /albums/{id}``."""

    name: str


class AlbumPhotosRequest(BaseModel):
    """Request body for adding/removing photos from an album."""

    photo_ids: list[int]


class AlbumCoverRequest(BaseModel):
    """Request body for ``PUT /albums/{id}/cover``.

    ``photo_id`` names the member photo to use as the cover; ``None`` asks the
    server to pick a random member.
    """

    photo_id: Optional[int] = None


class FavoriteRequest(BaseModel):
    """Request body for ``PUT /photos/{id}/favorite``."""

    favorite: bool


class FavoriteOut(BaseModel):
    """Favorite state of a single photo."""

    id: int
    favorite: bool


class PhotoHiddenOut(BaseModel):
    """Hidden state of a single photo (after hide/unhide)."""

    id: int
    hidden: bool
