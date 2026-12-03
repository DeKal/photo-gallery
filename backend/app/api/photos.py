"""Photos API: a flat, paginated listing of the whole library (All Photos).

A pure DB read — lives on the slim ``api`` service alongside persons/sim.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.db import get_session
from app.auth import optional_admin
from app.permissions import gate, requires_admin
from app.models import Face, FacePerson, Person, Photo, PhotoAlbum
from app.schemas import (
    FavoriteOut,
    FavoriteRequest,
    PhotoDetailOut,
    PhotoFace,
    PhotoFacesOut,
    PhotoHiddenOut,
    PhotoListItem,
    PhotoListOut,
    PhotoOut,
    PhotoPerson,
)

router = APIRouter()

MAX_LIMIT = 500


def _photo_conditions(*, q, album, favorites, include_hidden, hidden_only):
    """The WHERE conditions shared by the listing and its neighbors lookup.

    Kept in one place so ``list_photos`` and ``_neighbor_photos`` filter the
    library identically — any drift would make prev/next point at photos that
    aren't in the list the user is paging through.
    """
    conds = [Photo.error.is_(None)]
    if hidden_only:
        conds.append(Photo.hidden.is_(True))
    elif not include_hidden:
        conds.append(Photo.hidden.is_(False))
    if favorites:
        conds.append(Photo.favorite.is_(True))
    if album is not None:
        conds.append(
            select(PhotoAlbum.photo_id)
            .where(
                PhotoAlbum.photo_id == Photo.id,
                PhotoAlbum.album_id == album,
            )
            .correlate(Photo)
            .exists()
        )
    if q and q.strip():
        like = f"%{q.strip()}%"
        person_match = (
            select(Face.id)
            .join(FacePerson, FacePerson.face_id == Face.id)
            .join(Person, Person.id == FacePerson.person_id)
            .where(Face.photo_id == Photo.id, Person.name.ilike(like), Person.hidden.is_(False))
            .correlate(Photo)
            .exists()
        )
        conds.append(or_(Photo.path.ilike(like), person_match))
    return conds


@router.get("/photos", response_model=PhotoListOut)
def list_photos(
    limit: int = Query(default=100, ge=1, le=MAX_LIMIT),
    offset: int = Query(default=0, ge=0),
    order: str = Query(default="newest", pattern="^(newest|oldest)$"),
    q: str | None = Query(default=None),
    album: int | None = Query(default=None),
    favorites: bool = Query(default=False),
    include_hidden: bool = Query(default=False),
    hidden_only: bool = Query(default=False),
    session: Session = Depends(get_session),
    viewer: str | None = Depends(optional_admin),
) -> PhotoListOut:
    """A page of successfully-indexed photos plus the total count.

    Ordered by capture time (``taken_at``, falling back to ``scanned_at``);
    ``newest`` first by default. Photos that failed to process (``error`` set)
    are excluded. Each item carries ``face_count`` (faces detected) and the
    ``persons`` those faces clustered into (id + name) so the UI can tag who is
    in a photo and link straight to each person for cross-checking.

    ``q`` filters the whole library by file path **or** the name of any person
    present in the photo (case-insensitive substring). ``album`` restricts the
    listing to photos belonging to that album. ``favorites`` restricts it to
    starred photos.

    Hidden photos (admin soft-hide) are excluded unless ``include_hidden`` is
    set; ``hidden_only`` returns only hidden ones (the admin review view).
    Seeing hidden photos is gated: anonymous callers requesting them get 401.
    """
    # Seeing hidden photos is a gated capability: block the request (not just
    # the UI) when it is admin-only and the caller is not a signed-in admin.
    if (include_hidden or hidden_only) and requires_admin("photo.show_hidden") and viewer is None:
        raise HTTPException(status_code=401, detail="Not authenticated")

    conds = _photo_conditions(
        q=q,
        album=album,
        favorites=favorites,
        include_hidden=include_hidden,
        hidden_only=hidden_only,
    )
    where = and_(*conds)

    total = session.execute(
        select(func.count()).select_from(Photo).where(where)
    ).scalar_one()

    sort_key = func.coalesce(Photo.taken_at, Photo.scanned_at)
    ordering = (
        (sort_key.asc().nulls_last(), Photo.id.asc())
        if order == "oldest"
        else (sort_key.desc().nulls_last(), Photo.id.desc())
    )

    face_count = (
        select(func.count())
        .select_from(Face)
        .where(Face.photo_id == Photo.id)
        .correlate(Photo)
        .scalar_subquery()
    )

    rows = session.execute(
        select(Photo, face_count)
        .where(where)
        .order_by(*ordering)
        .limit(limit)
        .offset(offset)
    ).all()

    photo_ids = [p.id for p, _ in rows]

    # Persons present in each photo (distinct, via faces -> face_person).
    persons_by_photo: dict[int, dict[int, str | None]] = {}
    if photo_ids:
        pp = session.execute(
            select(Face.photo_id, Person.id, Person.name)
            .join(FacePerson, FacePerson.face_id == Face.id)
            .join(Person, Person.id == FacePerson.person_id)
            .where(Face.photo_id.in_(photo_ids), Person.hidden.is_(False))
        ).all()
        for photo_id, person_id, name in pp:
            persons_by_photo.setdefault(photo_id, {})[person_id] = name

    items = []
    for p, faces in rows:
        pmap = persons_by_photo.get(p.id, {})
        persons = [PhotoPerson(id=pid, name=name) for pid, name in pmap.items()]
        # Named first, then by id for a stable order.
        persons.sort(key=lambda x: (x.name is None, x.name or "", x.id))
        items.append(
            PhotoListItem(
                id=p.id,
                path=p.path,
                thumb_path=p.thumb_path,
                width=p.width,
                height=p.height,
                taken_at=p.taken_at,
                drive_file_id=p.drive_file_id,
                face_count=faces,
                person_count=len(persons),
                persons=persons,
                favorite=p.favorite,
                hidden=p.hidden,
            )
        )
    return PhotoListOut(total=total, items=items)


def _neighbor_photos(session, *, pivot, order, conds):
    """Return (prev, next) Photo rows around ``pivot`` under ``conds``, in list
    order (newest|oldest), using keyset comparison on
    ``coalesce(taken_at, scanned_at)``, then ``id``.

    Mirrors ``list_photos``' ordering and filters, so a deep-linked lightbox can
    show prev/next that match exactly the list the user is paging through.
    ``next`` is the row that comes *after* the pivot in list order; ``prev`` the
    row *before*. Either is ``None`` at an end. ``conds`` carries the filter
    conditions; the pivot itself is excluded here.
    """
    conds = [*conds, Photo.id != pivot.id]

    # The sort key list_photos uses, and the pivot's value of it. coalesce is
    # almost never null (scanned_at is set on scan) but can be, so null keys are
    # treated as sorting AFTER all non-null (NULLS LAST) in both directions.
    k = func.coalesce(Photo.taken_at, Photo.scanned_at)
    pk = pivot.taken_at or pivot.scanned_at
    pid = pivot.id

    k_asc = (k.asc().nulls_last(), Photo.id.asc())
    k_desc = (k.desc().nulls_last(), Photo.id.desc())

    def _neighbor(direction: str) -> Photo | None:
        """Row strictly after ("next") / before ("prev") the pivot in list order.

        The strict keyset comparator is an OR-of-ANDs over the (k, id) tuple;
        ``LIMIT 1`` in list order (or its reverse) then yields the *nearest*
        such row. When the pivot's key is null it lives in the NULLS-LAST tail,
        so we stay inside that tail and compare by id only.
        """
        if pk is None:
            extra = [k.is_(None)]
            if order == "oldest":
                # Tail ordered id ASC: next = larger id, prev = smaller id.
                if direction == "next":
                    extra.append(Photo.id > pid)
                    order_by = (Photo.id.asc(),)
                else:
                    extra.append(Photo.id < pid)
                    order_by = (Photo.id.desc(),)
            else:
                # newest: tail ordered id DESC: next = smaller id, prev = larger.
                if direction == "next":
                    extra.append(Photo.id < pid)
                    order_by = (Photo.id.desc(),)
                else:
                    extra.append(Photo.id > pid)
                    order_by = (Photo.id.asc(),)
        elif order == "oldest":
            # List order: k ASC NULLS LAST, id ASC.
            if direction == "next":
                extra = [or_(k > pk, and_(k == pk, Photo.id > pid), k.is_(None))]
                order_by = k_asc
            else:
                extra = [or_(k < pk, and_(k == pk, Photo.id < pid))]
                order_by = k_desc
        else:
            # newest: list order k DESC NULLS LAST, id DESC.
            if direction == "next":
                extra = [or_(k < pk, and_(k == pk, Photo.id < pid), k.is_(None))]
                order_by = k_desc
            else:
                extra = [or_(k > pk, and_(k == pk, Photo.id > pid))]
                order_by = k_asc
        return (
            session.execute(
                select(Photo).where(and_(*conds, *extra)).order_by(*order_by).limit(1)
            )
            .scalars()
            .first()
        )

    return _neighbor("prev"), _neighbor("next")


@router.get("/photos/{photo_id}", response_model=PhotoDetailOut)
def get_photo(
    photo_id: int,
    neighbors: bool = Query(default=False),
    order: str = Query(default="newest", pattern="^(newest|oldest)$"),
    q: str | None = Query(default=None),
    album: int | None = Query(default=None),
    favorites: bool = Query(default=False),
    include_hidden: bool = Query(default=False),
    hidden_only: bool = Query(default=False),
    session: Session = Depends(get_session),
    viewer: str | None = Depends(optional_admin),
) -> PhotoDetailOut:
    """A single photo's basics (path, drive id) for a deep link, optionally with
    its neighbors in the filtered listing.

    Lets a link straight to one photo (e.g. ``/all?photo=865``) render even when
    that photo isn't in the loaded page: the viewer needs its ``drive_file_id``
    to serve the image from Drive. 404 if the photo does not exist.

    A hidden (admin soft-hide) photo is treated as non-existent for non-admins —
    the listings already exclude it, so this closes the deep-link hole that would
    otherwise let anyone with the URL view a hidden photo.

    When ``neighbors`` is set, ``prev``/``next`` carry the photos immediately
    before/after the pivot in the filtered listing (same ordering and
    ``q``/``album``/``favorites``/hidden filters as ``list_photos``), so a
    deep-linked lightbox can page without a separate round-trip. Either is
    ``None`` at an end of the list.
    """
    pivot = session.get(Photo, photo_id)
    if pivot is None:
        raise HTTPException(status_code=404, detail="photo not found")
    if pivot.hidden and requires_admin("photo.show_hidden") and viewer is None:
        raise HTTPException(status_code=404, detail="photo not found")

    out = PhotoDetailOut.model_validate(pivot)
    if neighbors:
        # Same gated-capability guard as list_photos: anonymous callers can't
        # ask for hidden photos.
        if (
            (include_hidden or hidden_only)
            and requires_admin("photo.show_hidden")
            and viewer is None
        ):
            raise HTTPException(status_code=401, detail="Not authenticated")

        conds = _photo_conditions(
            q=q,
            album=album,
            favorites=favorites,
            include_hidden=include_hidden,
            hidden_only=hidden_only,
        )
        prev, nxt = _neighbor_photos(session, pivot=pivot, order=order, conds=conds)
        out.prev = PhotoOut.model_validate(prev) if prev else None
        out.next = PhotoOut.model_validate(nxt) if nxt else None
    return out


@router.get("/photos/{photo_id}/persons", response_model=list[PhotoPerson])
def photo_persons(
    photo_id: int, session: Session = Depends(get_session)
) -> list[PhotoPerson]:
    """The distinct persons present in a single photo (named first).

    Lets any image viewer show who is in the photo and link to them, without
    threading the data through the page listing.
    """
    rows = session.execute(
        select(Person.id, Person.name)
        .join(FacePerson, FacePerson.person_id == Person.id)
        .join(Face, Face.id == FacePerson.face_id)
        .where(Face.photo_id == photo_id, Person.hidden.is_(False))
        .distinct()
    ).all()
    persons = [PhotoPerson(id=pid, name=name) for pid, name in rows]
    persons.sort(key=lambda x: (x.name is None, x.name or "", x.id))
    return persons


@router.get("/photos/{photo_id}/faces", response_model=PhotoFacesOut)
def photo_faces(
    photo_id: int, session: Session = Depends(get_session)
) -> PhotoFacesOut:
    """Detected face boxes in a single photo, for position tags in the viewer.

    Returns each face's ``bbox`` (original pixel coords) plus the photo's
    ``width``/``height`` so the UI can place the box as a percentage over the
    displayed image. A face that clustered into a non-hidden person carries that
    ``person_id``/``person_name`` (clickable); unassigned faces carry a box with
    no link. Faces belonging to a hidden person are omitted entirely, matching
    the person-tag listing.
    """
    photo = session.get(Photo, photo_id)
    if photo is None:
        raise HTTPException(status_code=404, detail="photo not found")

    # Faces pinned to a hidden person are suppressed (the user hid that person).
    hidden_face_ids = (
        select(FacePerson.face_id)
        .join(Person, Person.id == FacePerson.person_id)
        .where(Person.hidden.is_(True))
    )
    rows = session.execute(
        select(Face.id, Face.bbox, Person.id, Person.name)
        .select_from(Face)
        .outerjoin(FacePerson, FacePerson.face_id == Face.id)
        .outerjoin(Person, Person.id == FacePerson.person_id)
        .where(Face.photo_id == photo_id, Face.id.not_in(hidden_face_ids))
        .order_by(Face.id)
    ).all()

    faces = [
        PhotoFace(
            id=fid,
            bbox=[float(v) for v in bbox],
            person_id=pid,
            person_name=name,
        )
        for fid, bbox, pid, name in rows
        if bbox is not None and len(bbox) >= 4
    ]
    return PhotoFacesOut(width=photo.width, height=photo.height, faces=faces)


@router.get("/photos/{photo_id}/favorite", response_model=FavoriteOut)
def get_favorite(
    photo_id: int, session: Session = Depends(get_session)
) -> FavoriteOut:
    """Whether a single photo is starred (for the lightbox star state)."""
    photo = session.get(Photo, photo_id)
    if photo is None:
        raise HTTPException(status_code=404, detail="photo not found")
    return FavoriteOut(id=photo.id, favorite=photo.favorite)


@router.put("/photos/{photo_id}/favorite", response_model=FavoriteOut)
def set_favorite(
    photo_id: int,
    body: FavoriteRequest,
    session: Session = Depends(get_session),
    _: str = Depends(gate("photo.favorite")),
) -> FavoriteOut:
    """Star or unstar a photo."""
    photo = session.get(Photo, photo_id)
    if photo is None:
        raise HTTPException(status_code=404, detail="photo not found")
    photo.favorite = body.favorite
    session.commit()
    return FavoriteOut(id=photo.id, favorite=photo.favorite)


def _set_photo_hidden(
    session: Session, photo_id: int, hidden: bool
) -> PhotoHiddenOut:
    photo = session.get(Photo, photo_id)
    if photo is None:
        raise HTTPException(status_code=404, detail="photo not found")
    photo.hidden = hidden
    session.commit()
    return PhotoHiddenOut(id=photo.id, hidden=photo.hidden)


@router.post("/photos/{photo_id}/hide", response_model=PhotoHiddenOut)
def hide_photo(
    photo_id: int,
    session: Session = Depends(get_session),
    _: str = Depends(gate("photo.hide")),
) -> PhotoHiddenOut:
    """Soft-hide a photo (reversible); drops it from the default listings."""
    return _set_photo_hidden(session, photo_id, True)


@router.post("/photos/{photo_id}/unhide", response_model=PhotoHiddenOut)
def unhide_photo(
    photo_id: int,
    session: Session = Depends(get_session),
    _: str = Depends(gate("photo.hide")),
) -> PhotoHiddenOut:
    """Restore a previously hidden photo."""
    return _set_photo_hidden(session, photo_id, False)
