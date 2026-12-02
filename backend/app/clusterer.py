"""Clustering of face and image embeddings, persisted to Postgres.

Two entry points run on demand (see ``POST /cluster``):

- :func:`cluster_faces` groups ArcFace face vectors into *persons* with DBSCAN.
  It filters out weak/tiny detections first (they pollute clusters), then runs
  DBSCAN tuned for ArcFace cosine distance. **Locked** persons (those the user
  has curated: renamed, merged, hidden, moved faces into, or picked a cover for)
  are preserved verbatim across re-runs: their face assignments are never
  rebuilt, and new faces that clearly match a locked person's centroid are
  absorbed into it. It runs **incrementally by default** — only unassigned faces
  are considered, so a post-scan run folds a new album's faces into people
  without reloading or re-partitioning the whole library; ``full=True`` forces
  the global rebuild (wipe + re-DBSCAN all un-locked auto clusters).
- :func:`cluster_images` groups CLIP image vectors into visual *sim_clusters*
  with HDBSCAN. These carry no user state, so they are wiped and rebuilt each
  run.

Clustering metric: the ArcFace / CLIP vectors are L2-normalized, so cosine is the
natural distance. For faces, ``DBSCAN(metric="cosine")`` groups vectors whose
pairwise cosine distance is within ``FACE_EPS``; ArcFace embeddings of the same
person typically sit below ~0.4 cosine distance, well separated from different
people. For images, the installed ``hdbscan`` only accepts ``metric="cosine"``
via its ``algorithm="generic"`` path on float64 input, so :func:`_hdbscan_labels`
tries that first and, if the build rejects it, falls back to Euclidean on
L2-normalized vectors. On the unit sphere Euclidean distance is a monotonic
function of cosine distance (``d_euc^2 = 2 - 2*cos``), so the clustering is
equivalent.
"""

from __future__ import annotations

import logging

import numpy as np
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import (
    Face,
    FacePerson,
    ImageEmbedding,
    Person,
    PhotoSimCluster,
    SimCluster,
    UNCLUSTERED_LABEL,
)

logger = logging.getLogger(__name__)

MIN_CLUSTER_SIZE = 3
MIN_SAMPLES = 1
# Merge sim-clusters whose boundaries sit within this cosine distance, so near-
# duplicate visual groups collapse into one set instead of many tiny ones. At
# 0.0 (HDBSCAN default) the full library split into ~780 sets; 0.08 merges the
# over-segmented tail down to ~510 while also pulling ~420 borderline photos out
# of noise and into a set. Raise toward 0.10 for fewer/larger sets, lower for
# more/finer ones. On the Euclidean fallback this is rescaled (see below).
CLUSTER_SELECTION_EPSILON = 0.08

# --- Face clustering (DBSCAN) tuning --------------------------------------
# Max cosine distance between two faces of the *same* person. ArcFace normed
# embeddings put same-person pairs well under ~0.4; 0.38 keeps distinct people
# apart while absorbing pose/lighting variation of one person. If a single
# cluster ends up with a clearly-too-large share, drop to 0.34.
FACE_EPS = 0.38
# Min faces (incl. the point itself) within FACE_EPS to seed a person cluster.
# At 3 a guest appearing in only 2 photos was dropped as noise; 2 lets a
# two-appearance person form a cluster (a lone single-appearance face still
# stays unassigned, which is inherent to DBSCAN at min_samples >= 2).
FACE_MIN_SAMPLES = 2
# Detections weaker/smaller than these pollute clusters, so they are excluded
# from clustering (and left unassigned to any person). Raised from 0.5/40 after
# borderline detections (det ~0.52, ~55px) formed junk two-face "persons".
MIN_DET_SCORE = 0.6
MIN_BBOX_SIDE = 50.0
# Minimum focus/sharpness (variance of the Laplacian over the grayscale face
# crop). Out-of-focus or motion-blurred faces yield unreliable ArcFace vectors
# that pollute clusters or get mis-absorbed into a curated person. Measured
# across the library, clearly-unusable crops sit below ~10 while soft-but-
# identifiable faces are 20+; 18 drops the blurry tail (e.g. a sharpness-14 crop
# that clustered into a noise person) without hurting identifiable faces.
# A face whose crop cannot be read is treated as sharp (never dropped on that
# basis alone).
MIN_SHARPNESS = 18.0


def _l2_normalize(vecs: np.ndarray) -> np.ndarray:
    """Return ``vecs`` with each row scaled to unit L2 norm (zero rows untouched)."""
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return vecs / norms


def _dbscan_labels(vecs: np.ndarray) -> np.ndarray:
    """Cluster ``(N, D)`` face vectors with DBSCAN, returning an ``(N,)`` label array.

    Pure function over the vectors (no DB), so it can be unit-tested on synthetic
    data. Uses cosine distance tuned for ArcFace embeddings; label ``-1`` marks
    noise (unassigned). An empty input yields an empty ``int`` array.
    """
    from sklearn.cluster import DBSCAN

    if len(vecs) == 0:
        return np.empty((0,), dtype=int)
    clusterer = DBSCAN(
        eps=FACE_EPS, min_samples=FACE_MIN_SAMPLES, metric="cosine"
    )
    return clusterer.fit_predict(vecs.astype(np.float64))


def _is_strong_face(face: Face) -> bool:
    """True if ``face`` is confident, large and sharp enough to cluster on.

    Filters out low-confidence detections (``det_score < MIN_DET_SCORE``), tiny
    boxes (shorter bbox side ``< MIN_BBOX_SIDE`` px) and out-of-focus crops
    (``sharpness < MIN_SHARPNESS``), which otherwise pollute clusters. Malformed
    bboxes are treated as weak; a null sharpness (face indexed before 008 and
    not yet backfilled) is not held against the face.
    """
    if face.det_score is None or face.det_score < MIN_DET_SCORE:
        return False
    bbox = face.bbox
    if bbox is None or len(bbox) < 4:
        return False
    x1, y1, x2, y2 = (float(v) for v in bbox[:4])
    if min(abs(x2 - x1), abs(y2 - y1)) < MIN_BBOX_SIDE:
        return False
    if face.sharpness is not None and face.sharpness < MIN_SHARPNESS:
        return False
    return True


def _hdbscan_labels(vecs: np.ndarray) -> np.ndarray:
    """Cluster ``(N, D)`` vectors with HDBSCAN, returning an ``(N,)`` label array.

    Pure function over the vectors (no DB), so it can be unit-tested on synthetic
    data. Prefers the cosine metric; falls back to Euclidean on L2-normalized
    vectors if the installed hdbscan build rejects cosine.
    """
    import hdbscan

    normalized = _l2_normalize(vecs.astype(np.float64))
    try:
        clusterer = hdbscan.HDBSCAN(
            metric="cosine",
            min_cluster_size=MIN_CLUSTER_SIZE,
            min_samples=MIN_SAMPLES,
            cluster_selection_epsilon=CLUSTER_SELECTION_EPSILON,
            algorithm="generic",
        )
        return clusterer.fit_predict(normalized)
    except (ValueError, TypeError) as exc:
        logger.warning(
            "hdbscan cosine unavailable (%s); falling back to L2 on normalized vecs",
            exc,
        )
        # For unit vectors squared-Euclidean = 2 * cosine-distance, so convert the
        # cosine merge threshold into the Euclidean metric's units.
        euclid_eps = float(np.sqrt(2.0 * CLUSTER_SELECTION_EPSILON))
        clusterer = hdbscan.HDBSCAN(
            metric="euclidean",
            min_cluster_size=MIN_CLUSTER_SIZE,
            min_samples=MIN_SAMPLES,
            cluster_selection_epsilon=euclid_eps,
        )
        return clusterer.fit_predict(normalized)


def _load_faces(session: Session) -> tuple[list[Face], np.ndarray]:
    """Load all faces with their vectors stacked into an ``(N, 512)`` float32 array."""
    faces = session.query(Face).order_by(Face.id).all()
    if not faces:
        return [], np.empty((0, 512), dtype=np.float32)
    vecs = np.asarray([np.asarray(f.vec, dtype=np.float32) for f in faces])
    return faces, vecs


def _load_image_embeddings(
    session: Session,
) -> tuple[list[ImageEmbedding], np.ndarray]:
    """Load all image embeddings stacked into an ``(N, 512)`` float32 array."""
    embeddings = (
        session.query(ImageEmbedding).order_by(ImageEmbedding.photo_id).all()
    )
    if not embeddings:
        return [], np.empty((0, 512), dtype=np.float32)
    vecs = np.asarray([np.asarray(e.vec, dtype=np.float32) for e in embeddings])
    return embeddings, vecs


def _centroid(vecs: np.ndarray) -> np.ndarray:
    """Mean of ``vecs`` renormalized to unit length (the cluster's direction)."""
    mean = vecs.mean(axis=0)
    norm = np.linalg.norm(mean)
    if norm == 0:
        return mean
    return mean / norm


def _unassigned_strong_faces(session: Session) -> list[Face]:
    """Strong faces not pinned to any person, loaded cheaply (incremental pool).

    A single outer-join query fetches only the *unassigned* face rows (and their
    vectors), so an incremental run never reloads the whole face table. Weak
    detections are filtered out exactly as in the full path.
    """
    faces = (
        session.execute(
            select(Face)
            .outerjoin(FacePerson, FacePerson.face_id == Face.id)
            .where(FacePerson.face_id.is_(None))
            .order_by(Face.id)
        )
        .scalars()
        .all()
    )
    return [f for f in faces if _is_strong_face(f)]


def _absorb_and_cluster(
    session: Session,
    pool: list[Face],
    locked_centroids: list[tuple[int, np.ndarray]],
) -> tuple[int, int]:
    """Assign ``pool`` faces: absorb into locked persons, DBSCAN the rest.

    Faces whose vector is within ``FACE_EPS`` of a locked person's centroid are
    pinned to that person; the leftovers are grouped into fresh (un-locked,
    unnamed) auto persons with DBSCAN, each seeded with a cover face (highest
    detection score). Only inserts ``FacePerson`` rows and new persons — never
    deletes. Returns ``(absorbed, new_persons)``.
    """
    remaining: list[Face] = []
    absorbed = 0
    if locked_centroids:
        cids = np.asarray([c for _, c in locked_centroids], dtype=np.float32)
        pids = [pid for pid, _ in locked_centroids]
        for face in pool:
            v = np.asarray(face.vec, dtype=np.float32)
            norm = np.linalg.norm(v)
            if norm:
                v = v / norm
            sims = cids @ v
            j = int(np.argmax(sims))
            if 1.0 - float(sims[j]) <= FACE_EPS:
                session.add(FacePerson(face_id=face.id, person_id=pids[j]))
                absorbed += 1
            else:
                remaining.append(face)
    else:
        remaining = pool

    new_persons = 0
    if len(remaining) >= FACE_MIN_SAMPLES:
        vecs = np.asarray(
            [np.asarray(f.vec, dtype=np.float32) for f in remaining]
        )
        labels = _dbscan_labels(vecs)
        for label in sorted(int(x) for x in set(labels) if x != -1):
            member_idx = np.where(labels == label)[0]
            member_faces = [remaining[i] for i in member_idx]
            person = Person(name=None)
            session.add(person)
            session.flush()
            # Cover face = highest detection score (best, most frontal).
            cover = max(member_faces, key=lambda f: f.det_score)
            person.cover_face_id = cover.id
            for face in member_faces:
                session.add(FacePerson(face_id=face.id, person_id=person.id))
            new_persons += 1

    return absorbed, new_persons


def cluster_faces(session: Session, *, full: bool = False) -> dict:
    """Cluster face vectors into persons; preserve locked (curated) persons.

    Two modes:

    - **incremental** (default): only *unassigned* strong faces are considered.
      They are absorbed into matching locked persons or grouped into fresh auto
      persons. Existing assignments (locked and un-locked) are left untouched —
      this is what runs after a scan to fold a new album's faces into people,
      without reloading or re-partitioning the whole library.
    - **full** (``full=True``): the global rebuild — wipe every non-locked
      assignment and re-pool all strong non-locked faces, then absorb + DBSCAN.
      Use for an occasional clean re-partition.

    Weak detections (low ``det_score``, tiny bbox, blurry) are excluded from
    clustering and left unassigned in both modes.

    Returns ``{"mode", "faces", "pool", "absorbed", "new_persons", "persons",
    "noise"}``.
    """
    n = session.execute(select(func.count()).select_from(Face)).scalar_one()

    # Snapshot locked-person centroids before we touch any assignments.
    locked_centroids = _locked_person_centroids(session)

    if full:
        all_faces, _ = _load_faces(session)
        strong_faces = [f for f in all_faces if _is_strong_face(f)]
        # Faces already pinned to a locked person stay put.
        locked_face_ids = {
            row
            for row in session.execute(
                select(FacePerson.face_id)
                .join(Person, Person.id == FacePerson.person_id)
                .where(Person.locked.is_(True))
            ).scalars()
        }
        # Wipe only the NON-locked assignments; locked ones are preserved.
        session.execute(
            FacePerson.__table__.delete().where(
                FacePerson.person_id.in_(
                    select(Person.id).where(Person.locked.is_(False))
                )
            )
        )
        session.flush()
        pool = [f for f in strong_faces if f.id not in locked_face_ids]
    else:
        pool = _unassigned_strong_faces(session)

    absorbed, new_persons = _absorb_and_cluster(session, pool, locked_centroids)

    session.flush()
    _drop_orphan_auto_persons(session)
    session.commit()

    assigned = session.execute(
        select(func.count(func.distinct(FacePerson.face_id)))
    ).scalar_one()
    total_persons = session.execute(
        select(func.count()).select_from(Person)
    ).scalar_one()
    return {
        "mode": "full" if full else "incremental",
        "faces": int(n),
        "pool": len(pool),
        "absorbed": absorbed,
        "new_persons": new_persons,
        "persons": int(total_persons),
        "noise": int(n) - int(assigned),
    }


def _locked_person_centroids(session: Session) -> list[tuple[int, np.ndarray]]:
    """``(person_id, centroid)`` for each locked person that still has faces.

    One bulk query fetches every locked-pinned face vector (person_id, vec),
    grouped and averaged per person in numpy — far cheaper than a query per
    locked person when there are hundreds of them.
    """
    rows = session.execute(
        select(FacePerson.person_id, Face.vec)
        .join(Person, Person.id == FacePerson.person_id)
        .join(Face, Face.id == FacePerson.face_id)
        .where(Person.locked.is_(True))
    ).all()
    groups: dict[int, list[np.ndarray]] = {}
    for person_id, vec in rows:
        groups.setdefault(person_id, []).append(
            np.asarray(vec, dtype=np.float32)
        )
    return [(pid, _centroid(np.stack(vs))) for pid, vs in groups.items()]


def _drop_orphan_auto_persons(session: Session) -> None:
    """Delete un-locked, unnamed persons with no faces. Never touches locked ones."""
    auto_persons = (
        session.query(Person)
        .filter(Person.name.is_(None), Person.locked.is_(False))
        .all()
    )
    for person in auto_persons:
        has_faces = (
            session.query(FacePerson)
            .filter(FacePerson.person_id == person.id)
            .first()
        )
        if has_faces is None:
            person.cover_face_id = None
            session.delete(person)


def cluster_images(session: Session) -> dict:
    """Cluster image vectors into sim_clusters; wipe and rebuild each run.

    Returns ``{"photos": N, "clusters": K, "noise": M}``.
    """
    embeddings, vecs = _load_image_embeddings(session)
    n = len(embeddings)

    # Always start from a clean slate for similarity clusters.
    session.query(PhotoSimCluster).delete()
    session.query(SimCluster).delete()
    session.flush()

    if n < MIN_CLUSTER_SIZE:
        session.commit()
        return {"photos": n, "clusters": 0, "noise": n}

    labels = _hdbscan_labels(vecs)
    noise = int(np.sum(labels == -1))
    cluster_labels = sorted(int(x) for x in set(labels) if x != -1)

    for index, label in enumerate(cluster_labels):
        sim_cluster = SimCluster(label=str(index))
        session.add(sim_cluster)
        session.flush()
        member_idx = np.where(labels == label)[0]
        for i in member_idx:
            session.add(
                PhotoSimCluster(
                    photo_id=embeddings[i].photo_id,
                    sim_cluster_id=sim_cluster.id,
                )
            )

    # Gather every noise (unclustered) photo into one catch-all set so they stay
    # browsable in the Similar tab instead of vanishing. Labeled "Unclustered"
    # so the API can pin it last and the UI shows it by name.
    noise_idx = np.where(labels == -1)[0]
    if len(noise_idx):
        unclustered = SimCluster(label=UNCLUSTERED_LABEL)
        session.add(unclustered)
        session.flush()
        for i in noise_idx:
            session.add(
                PhotoSimCluster(
                    photo_id=embeddings[i].photo_id,
                    sim_cluster_id=unclustered.id,
                )
            )

    session.commit()
    return {
        "photos": n,
        "clusters": len(cluster_labels),
        "noise": noise,
        "unclustered_set": bool(len(noise_idx)),
    }
