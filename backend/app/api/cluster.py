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
    session: Session = Depends(get_session),
    _: str = Depends(gate("cluster")),
) -> dict[str, dict]:
    """Cluster faces into persons and images into similarity clusters.

    Face clustering is **incremental** by default (only unassigned faces are
    folded in, curated persons untouched); ``?full=true`` forces a global
    rebuild of the un-locked auto persons. Returns a combined summary.
    """
    faces = cluster_faces(session, full=full)
    images = cluster_images(session)
    return {"faces": faces, "images": images}
