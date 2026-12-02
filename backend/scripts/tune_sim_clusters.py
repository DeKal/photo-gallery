"""Sweep HDBSCAN parameters for image (similarity) clustering.

Loads every image embedding once, then runs HDBSCAN with a grid of
``min_cluster_size`` / ``min_samples`` / ``cluster_selection_epsilon`` values and
prints how many sim-clusters (and how much noise) each would produce. Read-only:
nothing is written to the DB. Use it to pick parameters that land the cluster
count near a target (e.g. ~500 instead of ~800) before editing ``clusterer.py``.

Run (native venv, Neon via root .env):

    cd backend && set -a && source ../.env && set +a && \
      PHOTO_DATABASE_URL="$PHOTO_DATABASE_URL_NEON" \
      .venv/bin/python -m scripts.tune_sim_clusters
"""

from __future__ import annotations

import numpy as np

from app.clusterer import _l2_normalize, _load_image_embeddings
from app.db import SessionLocal


def labels_for(
    normalized: np.ndarray,
    *,
    min_cluster_size: int,
    min_samples: int,
    epsilon: float,
) -> np.ndarray:
    import hdbscan

    clusterer = hdbscan.HDBSCAN(
        metric="cosine",
        algorithm="generic",
        min_cluster_size=min_cluster_size,
        min_samples=min_samples,
        cluster_selection_epsilon=epsilon,
    )
    return clusterer.fit_predict(normalized)


def summarize(labels: np.ndarray) -> tuple[int, int, int, float]:
    noise = int(np.sum(labels == -1))
    cluster_ids = sorted(int(x) for x in set(labels) if x != -1)
    k = len(cluster_ids)
    assigned = len(labels) - noise
    sizes = [int(np.sum(labels == c)) for c in cluster_ids]
    median = float(np.median(sizes)) if sizes else 0.0
    return k, noise, assigned, median


def main() -> None:
    session = SessionLocal()
    try:
        embeddings, vecs = _load_image_embeddings(session)
    finally:
        session.close()
    n = len(embeddings)
    print(f"loaded {n} image embeddings")
    normalized = _l2_normalize(vecs.astype(np.float64))

    # Current production params for reference (mcs=3, ms=1, eps=0.0).
    grid = [
        (3, 1, 0.0),   # current
        (3, 1, 0.02),
        (3, 1, 0.04),
        (3, 1, 0.05),
        (3, 1, 0.06),
        (3, 1, 0.07),
        (3, 1, 0.08),
        (3, 1, 0.09),
        (3, 1, 0.10),
    ]
    print(f"{'mcs':>4} {'ms':>3} {'eps':>5} | {'clusters':>8} {'noise':>6} {'assigned':>8} {'medSize':>7}")
    for mcs, ms, eps in grid:
        labels = labels_for(
            normalized, min_cluster_size=mcs, min_samples=ms, epsilon=eps
        )
        k, noise, assigned, median = summarize(labels)
        print(f"{mcs:>4} {ms:>3} {eps:>5.2f} | {k:>8} {noise:>6} {assigned:>8} {median:>7.1f}")


if __name__ == "__main__":
    main()
