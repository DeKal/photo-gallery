"""Clustering API: group faces into persons and images into similarity clusters."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.clusterer import cluster_faces, cluster_images
from app.db import get_session
from app.permissions import gate

router = APIRouter()


@router.post("/cluster")
def run_clustering(
    full: bool = Query(default=False),
    images: bool | None = Query(default=None),
    session: Session = Depends(get_session),
    _: str = Depends(gate("cluster")),
) -> dict[str, dict]:
    """Cluster faces into persons and (optionally) images into similarity clusters.

    Face clustering is **incremental** by default (only unassigned faces are
    folded in, curated persons untouched); ``?full=true`` forces a global
    rebuild of the un-locked auto persons.

    Image (similarity) clustering wipes and rebuilds every sim-cluster and is
    expensive, so it runs only on a ``full`` rebuild by default — a routine
    post-scan incremental run skips it. Pass ``?images=true`` to force it or
    ``?images=false`` to skip it regardless.
    """
    faces = cluster_faces(session, full=full)
    run_images = images if images is not None else full
    image_result = cluster_images(session) if run_images else {"skipped": True}
    return {"faces": faces, "images": image_result}
