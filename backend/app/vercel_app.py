"""Vercel entry for the merged ``backend`` service (slim, DB-only; no worker).

On Vercel the ``backend`` service runs this ASGI app: the light
``app.main_api`` (persons, similarity, photos, albums, in-DB thumbnails)
mounted under ``/api`` so the SPA at ``/`` and the API at ``/api/*`` share one
origin (no CORS). Services receive the original request path (Vercel does not
strip the rewrite prefix), so ``/api/persons`` arrives here as ``/api/persons``
and the mount turns it into ``/persons`` inside ``main_api``.

Only ``app.main_api`` is imported, which pulls none of the ML stack
(torch/open_clip/insightface/onnxruntime) or Pillow -- the heavy worker
(``app.main_worker``) is never deployed to Vercel; it runs natively on a host.
Mode is chosen by entrypoint + installed deps, not auto-detected: Vercel installs
the slim ``requirements.txt`` and runs this; local installs ``.[worker]`` and
runs the worker.
"""

import os

# Short-lived invocations + the managed DB (Neon) pooling connections itself
# mean this app must keep no connection pool of its own; force NullPool (db.py).
os.environ.setdefault("PHOTO_SERVERLESS", "1")

import html as _html  # noqa: E402
import re  # noqa: E402
import urllib.request  # noqa: E402

from fastapi import FastAPI, Request  # noqa: E402  (import after env setup)
from fastapi.responses import HTMLResponse, RedirectResponse  # noqa: E402
from sqlalchemy import text  # noqa: E402

from app.db import SessionLocal  # noqa: E402
from app.main_api import app as api_app  # noqa: E402

app = FastAPI()
app.mount("/api", api_app)


def _fetch_shell(host: str) -> str | None:
    """Fetch the built SPA index.html from the frontend service (same origin).

    Vercel routes /index.html to the frontend static build, so this never loops
    back into the backend.
    """
    try:
        req = urllib.request.Request(
            f"https://{host}/index.html",
            headers={"User-Agent": "spa-shell"},
        )
        with urllib.request.urlopen(req, timeout=5) as r:  # noqa: S310 (same-origin)
            return r.read().decode("utf-8")
    except Exception:
        return None


def _set_meta(doc: str, prop: str, value: str, attr: str = "property") -> str:
    """Replace a <meta …>'s content, or insert the tag before </head>.

    Tolerant of attributes split across lines (index.html formats some multi-line).
    """
    tag = f'<meta {attr}="{prop}" content="{value}" />'
    pat = re.compile(
        rf'<meta\s+{attr}="{re.escape(prop)}"\s+content="[^"]*"\s*/?>',
        re.S,
    )
    if pat.search(doc):
        return pat.sub(tag, doc, count=1)
    return doc.replace("</head>", f"{tag}\n</head>", 1)


def _inject_og(doc: str, *, title: str, desc: str, image: str, url: str) -> str:
    """Set <title> + the OG/Twitter meta block on the shell. Values are escaped."""
    t = _html.escape(title)
    d = _html.escape(desc)
    img = _html.escape(image)
    u = _html.escape(url)
    doc = re.sub(r"<title>.*?</title>", f"<title>{t}</title>", doc, count=1, flags=re.S)
    doc = _set_meta(doc, "description", d, attr="name")
    doc = _set_meta(doc, "og:title", t)
    doc = _set_meta(doc, "og:description", d)
    doc = _set_meta(doc, "og:image", img)
    doc = _set_meta(doc, "og:url", u)
    doc = _set_meta(doc, "twitter:title", t, attr="name")
    doc = _set_meta(doc, "twitter:description", d, attr="name")
    doc = _set_meta(doc, "twitter:image", img, attr="name")
    return doc


def _photo_og(doc: str, host: str, request: Request) -> str | None:
    """If the request carries ``?photo=<id>`` for a visible photo, inject its
    Open Graph tags and return the doc; otherwise ``None``.

    This is the lightbox deep link (``/all?photo=4834``, ``/albums/3?photo=…``,
    ``/people/5?photo=…``): the shared thing is the single photo, so it takes
    priority over any album/person OG on the same URL. Hidden or errored photos
    (and ones without a Drive id) return ``None`` so the caller falls back to its
    normal preview rather than leaking a non-viewable image.
    """
    raw = request.query_params.get("photo")
    if not raw or not raw.isdigit():
        return None
    pid = int(raw)
    try:
        with SessionLocal() as session:
            row = session.execute(
                text(
                    "SELECT path, drive_file_id FROM photos "
                    "WHERE id = :pid AND hidden = false AND error IS NULL"
                ),
                {"pid": pid},
            ).first()
    except Exception:
        return None
    if row is None or not row.drive_file_id:
        return None
    name = (row.path or "").replace("\\", "/").rsplit("/", 1)[-1] or f"Photo {pid}"
    image = f"https://lh3.googleusercontent.com/d/{row.drive_file_id}=w1200"
    url = f"https://{host}{request.url.path}?photo={pid}"
    return _inject_og(doc, title=name, desc=name, image=image, url=url)



@app.get("/albums/{album_id}", response_class=HTMLResponse)
def album_og(album_id: int, request: Request) -> HTMLResponse:
    """Serve the SPA shell with per-album Open Graph tags injected.

    Social crawlers read static HTML and don't run JS, so a client-only SPA
    always shows the generic preview. Vercel rewrites ``/albums/:id`` here; we
    fetch the built ``index.html`` from the same origin, inject the album's
    title + cover as OG/Twitter tags, and return it. Humans get the same shell,
    so React boots and renders the album normally. On any failure we fall back
    to the app home rather than 500 a shared link.
    """
    host = request.headers.get("host", "")
    doc = _fetch_shell(host)
    if doc is None:
        return RedirectResponse(url="/", status_code=307)

    pog = _photo_og(doc, host, request)
    if pog is not None:
        return HTMLResponse(content=pog)

    name = f"Album {album_id}"
    count = 0
    cover_drive = None
    try:
        with SessionLocal() as session:
            row = session.execute(
                text(
                    """
                    SELECT a.name,
                      (SELECT count(*) FROM photo_album pa WHERE pa.album_id = a.id) AS cnt,
                      (SELECT p.drive_file_id FROM photos p WHERE p.id = COALESCE(
                         a.cover_photo_id,
                         (SELECT pa.photo_id FROM photo_album pa
                            JOIN photos p2 ON p2.id = pa.photo_id
                            WHERE pa.album_id = a.id AND p2.error IS NULL
                            ORDER BY p2.id ASC LIMIT 1))) AS cover_drive
                    FROM albums a WHERE a.id = :aid
                    """
                ),
                {"aid": album_id},
            ).first()
        if row is not None:
            name = row.name or name
            count = row.cnt or 0
            cover_drive = row.cover_drive
    except Exception:
        pass  # Degrade to a generic-but-valid preview.

    title = name
    desc = f"{count} photos" if count else name
    image = (
        f"https://lh3.googleusercontent.com/d/{cover_drive}=w1200"
        if cover_drive
        else f"https://{host}/og-image.png"
    )
    url = f"https://{host}/albums/{album_id}"

    doc = _inject_og(doc, title=name, desc=desc, image=image, url=url)
    return HTMLResponse(content=doc)


@app.get("/people/{person_id}", response_class=HTMLResponse)
def person_og(person_id: int, request: Request) -> HTMLResponse:
    """Serve the SPA shell with per-person Open Graph tags injected.

    Same approach as :func:`album_og`: social crawlers don't run JS, so a
    client-only SPA always shows the generic preview for a shared person link.
    Vercel rewrites ``/people/:id`` here; we fetch the built ``index.html`` from
    the same origin, inject the person's name + cover photo as OG/Twitter tags,
    and return it. Humans get the same shell, so React boots and renders the
    person page normally. On any failure we fall back to the app home.
    """
    host = request.headers.get("host", "")
    doc = _fetch_shell(host)
    if doc is None:
        return RedirectResponse(url="/", status_code=307)

    pog = _photo_og(doc, host, request)
    if pog is not None:
        return HTMLResponse(content=pog)

    name = f"Person {person_id}"
    count = 0
    cover_drive = None
    try:
        with SessionLocal() as session:
            row = session.execute(
                text(
                    """
                    SELECT pr.name,
                      (SELECT count(*) FROM face_person fp
                         WHERE fp.person_id = pr.id) AS cnt,
                      (SELECT p.drive_file_id FROM photos p WHERE p.id = COALESCE(
                         (SELECT f.photo_id FROM faces f WHERE f.id = pr.cover_face_id),
                         (SELECT f2.photo_id FROM faces f2
                            JOIN face_person fp2 ON fp2.face_id = f2.id
                            WHERE fp2.person_id = pr.id
                            ORDER BY f2.id ASC LIMIT 1))) AS cover_drive
                    FROM persons pr WHERE pr.id = :pid
                    """
                ),
                {"pid": person_id},
            ).first()
        if row is not None:
            name = row.name or name
            count = row.cnt or 0
            cover_drive = row.cover_drive
    except Exception:
        pass  # Degrade to a generic-but-valid preview.

    title = name
    desc = f"{count} photos" if count else name
    image = (
        f"https://lh3.googleusercontent.com/d/{cover_drive}=w1200"
        if cover_drive
        else f"https://{host}/og-image.png"
    )
    url = f"https://{host}/people/{person_id}"

    doc = _inject_og(doc, title=title, desc=desc, image=image, url=url)
    return HTMLResponse(content=doc)


@app.get("/{full_path:path}", response_class=HTMLResponse)
def spa_shell(full_path: str, request: Request) -> HTMLResponse:
    """SPA deep-link fallback: serve index.html for any client route.

    The frontend is a static build with no catch-all, so a direct load of
    /all, /people/5, etc. 404s on the static host. Vercel routes those paths
    here (assets, /index.html and static root files are peeled off to the
    frontend first); we return the SPA shell so React Router renders the route.
    A ``?photo=<id>`` lightbox deep link gets that photo's OG tags injected (one
    small DB read); otherwise the shell is returned unchanged with no DB work.
    """
    host = request.headers.get("host", "")
    doc = _fetch_shell(host)
    if doc is None:
        return RedirectResponse(url="/index.html", status_code=307)
    pog = _photo_og(doc, host, request)
    if pog is not None:
        return HTMLResponse(content=pog)
    return HTMLResponse(content=doc)
