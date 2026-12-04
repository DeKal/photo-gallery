// Typed REST client for the photo-clustering backend.
//
// In production the app is served behind a gateway that proxies every backend
// path (mounted under /api) to the right service (ML/media -> native worker,
// the rest -> the api container), so BASE defaults to "/api" (same origin,
// path-based routing so the SPA can own the root paths). For the direct-dev
// workflow (Vite on :5173, backends on their own ports) set VITE_API_BASE —
// e.g. http://localhost:8000 for the combined app.
export const BASE: string =
  (import.meta.env.VITE_API_BASE as string | undefined) ?? "/api";

// ---- Auth token ----------------------------------------------------------
// The admin session token (from POST /auth/login) is kept in localStorage and
// attached as a Bearer header to every request. Anonymous visitors have no
// token and so can only reach the public (read) endpoints.
const TOKEN_KEY = "photo_auth_token";

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Private-mode / storage-disabled: session just won't persist a reload.
  }
}

export function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

// ---- Types ---------------------------------------------------------------

export type ScanStatus = "pending" | "running" | "downloading" | "completed" | "failed";

export interface Scan {
  id: number;
  root_path: string;
  status: ScanStatus;
  done: number;
  total: number;
}

export interface ClusterResult {
  faces: Record<string, unknown>;
  images: Record<string, unknown>;
}

export interface Person {
  id: number;
  name: string | null;
  cover_face_id: number | null;
  cover_photo_id: number | null;
  face_count: number;
  hidden: boolean;
}

export interface Photo {
  id: number;
  path: string;
  drive_file_id?: string | null;
  favorite?: boolean;
  hidden?: boolean;
}

export interface Face {
  id: number;
  photo_id: number;
  det_score: number;
  is_cover: boolean;
}

export interface SimCluster {
  id: number;
  label: string | null;
  cover_photo_id: number | null;
  cover_drive_file_id?: string | null;
  photo_count: number;
  person_names: string[];
}

export interface SimilarPhoto {
  photo_id: number;
  distance: number;
  path?: string | null;
  drive_file_id?: string | null;
}

export interface FaceMoveResult {
  moved: number;
  person_id: number | null;
}

// ---- Low-level helpers ---------------------------------------------------

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${init?.method ?? "GET"} ${path} failed: ${res.status} ${body}`);
  }
  // Some endpoints may return empty bodies.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

// ---- Auth ----------------------------------------------------------------

export function login(username: string, password: string): Promise<{ token: string; username: string }> {
  return request("/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function getMe(): Promise<{ username: string }> {
  return request("/auth/me");
}

// ---- Media URL helpers ---------------------------------------------------

export function faceThumbUrl(faceId: number): string {
  return `${BASE}/face-thumb/${faceId}`;
}

// ---- Google Drive media URLs --------------------------------------------
// Photos are displayed straight from Drive: a photo must carry a drive_file_id
// to render. There is no on-disk thumbnail/original fallback — a photo without
// a drive_file_id shows the placeholder. These are the two content endpoints
// that actually render inside an <img>: the normal share link
// (drive.google.com/file/d/ID/view) is an HTML page and will not embed.

// Grid/thumbnail render. Served straight from lh3 (a cacheable 200 with a
// 1-day browser cache) rather than drive.google.com/thumbnail, which is a
// no-store 302 redirect that re-fetches every load and rate-limits (429) under
// a burst. Same host as driveImageUrl, so views sharing a size share the cache.
export function driveThumbUrl(fileId: string, size = 500): string {
  return `https://lh3.googleusercontent.com/d/${fileId}=w${size}`;
}

export function driveImageUrl(fileId: string, size = 2000): string {
  return `https://lh3.googleusercontent.com/d/${fileId}=w${size}`;
}

// Full-resolution original (no downscale) — used for Download, not display.
// `=s0` asks Drive for the image at its original dimensions.
export function driveOriginalUrl(fileId: string): string {
  return `https://lh3.googleusercontent.com/d/${fileId}=s0`;
}

// Candidate sources for ImgWithFallback / the lightbox. A photo must have a
// drive_file_id to display: we serve straight from Drive, no on-disk fallback.
// Without a drive_file_id the list is empty and the placeholder is shown.
export function thumbSources(
  _photoId: number,
  driveFileId?: string | null,
  size = 500,
): string[] {
  return driveFileId ? [driveThumbUrl(driveFileId, size)] : [];
}

export function imageSources(
  _photoId: number,
  driveFileId?: string | null,
  size = 2000,
): string[] {
  return driveFileId ? [driveImageUrl(driveFileId, size)] : [];
}

// The Drive/original filename for a photo, derived from its stored path (which
// every listing already returns) — so downloads save under the real name
// without an extra request.
export function baseName(path?: string | null): string {
  if (!path) return "";
  return path.split(/[\\/]/).pop() || "";
}

// Download the full-resolution photo. The original lives on Google Drive, whose
// lh3 host sends no CORS headers, so everything goes through our own origin:
// `/api/photos/{id}/download` proxies the Drive bytes with Content-Disposition:
// attachment.
//
// On iOS the plain attachment download only lands in Files (Downloads), never
// the Camera Roll — the web has no direct Photos write. The closest we can do is
// the Web Share API: fetch the image (same-origin, so no CORS), wrap it in a
// File, and call `navigator.share({ files })`. iOS shows the share sheet with a
// "Save Image" action that saves straight to Photos. Everywhere else (desktop,
// browsers without file share) we fall back to a same-origin anchor download.
export async function downloadPhoto(
  photoId: number,
  driveFileId?: string | null,
  name?: string | null,
): Promise<void> {
  if (!driveFileId) return; // No drive_file_id: nothing to download.
  const url = `${BASE}/photos/${photoId}/download`;
  const filename = name || `photo-${photoId}.jpg`;

  // Prefer the native share sheet when it can share files (iOS Safari): it's the
  // only route to "Save Image" -> Photos. Requires a user gesture, which the
  // Download button click provides.
  const nav = navigator as Navigator & {
    canShare?: (data?: { files?: File[] }) => boolean;
  };
  if (typeof nav.share === "function") {
    try {
      const res = await fetch(url, { referrerPolicy: "no-referrer" });
      if (res.ok) {
        const blob = await res.blob();
        const file = new File([blob], filename, {
          type: blob.type || "image/jpeg",
        });
        if (!nav.canShare || nav.canShare({ files: [file] })) {
          await nav.share({ files: [file] });
          return;
        }
      }
    } catch (e) {
      // User dismissed the share sheet: respect that, don't also download.
      if (e instanceof DOMException && e.name === "AbortError") return;
      // Anything else (share unavailable here, lost user activation, fetch
      // error): fall through to the plain attachment download below.
    }
  }

  // Fallback: same-origin attachment download. On iOS this saves to Files; on
  // desktop/Android it saves to disk / Downloads.
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noreferrer";
  // Hint for the save name; the server's Content-Disposition is authoritative.
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---- Scan ----------------------------------------------------------------

export function startScan(rootPath: string, albumName?: string, driveUrl?: string): Promise<{ scan_id: number }> {
  return request("/scan", {
    method: "POST",
    body: JSON.stringify({
      root_path: rootPath,
      ...(albumName && albumName.trim() ? { album_name: albumName.trim() } : {}),
      ...(driveUrl && driveUrl.trim() ? { drive_url: driveUrl.trim() } : {}),
    }),
  });
}

export function getScan(id: number): Promise<Scan> {
  return request(`/scan/${id}`);
}

// Resume a failed/finished scan on the backend, reusing the same scan row (and
// id). The pipeline is idempotent, so it picks up where the last run left off.
export function continueScan(id: number): Promise<{ scan_id: number }> {
  return request(`/scan/${id}/continue`, { method: "POST" });
}

// The scan currently in flight on the backend (any client), or null. Used on
// load so an active scan shows even if this browser didn't start it.
export function getActiveScan(): Promise<Scan | null> {
  return request(`/scan/active`);
}

export function pickFolder(): Promise<{ path: string | null }> {
  return request("/pick-folder");
}

// Cluster faces into persons (incremental by default — only new/unassigned
// faces, curated people untouched) and optionally rebuild the visual-similarity
// clusters. `images` rebuilds the Similar sets (needed after a scan so new
// photos appear there); `full` forces a global face re-partition.
export function cluster(
  opts: { full?: boolean; images?: boolean } = {},
): Promise<ClusterResult> {
  const qs = new URLSearchParams();
  if (opts.full) qs.set("full", "true");
  if (opts.images) qs.set("images", "true");
  const s = qs.toString();
  return request(`/cluster${s ? `?${s}` : ""}`, { method: "POST" });
}

// ---- Persons -------------------------------------------------------------

// Persons, similarity and their photos/faces can be scoped to a single album
// (the album-detail view). Omit the album arg for the global library views.
export interface PersonListPage {
  total: number;
  items: Person[];
}

// Paginated like getPhotos: the UI loads people in pages (limit/offset) and
// filters by name server-side, rather than fetching every cluster at once.
export function getPersons(
  opts: {
    includeHidden?: boolean;
    hiddenOnly?: boolean;
    album?: number;
    q?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<PersonListPage> {
  const qs = new URLSearchParams();
  if (opts.includeHidden) qs.set("include_hidden", "true");
  if (opts.hiddenOnly) qs.set("hidden_only", "true");
  if (opts.album != null) qs.set("album", String(opts.album));
  if (opts.q && opts.q.trim()) qs.set("q", opts.q.trim());
  if (opts.limit != null) qs.set("limit", String(opts.limit));
  if (opts.offset != null) qs.set("offset", String(opts.offset));
  const s = qs.toString();
  return request(`/persons${s ? `?${s}` : ""}`);
}

export function hidePerson(id: number): Promise<Person> {
  return request(`/persons/${id}/hide`, { method: "POST" });
}

export function unhidePerson(id: number): Promise<Person> {
  return request(`/persons/${id}/unhide`, { method: "POST" });
}

export function getPerson(id: number, album?: number): Promise<Person> {
  return request(`/persons/${id}${album != null ? `?album=${album}` : ""}`);
}

// A page of a photo listing (person/cluster photos) plus the total count, so the
// grids can page the server (limit/offset) instead of fetching every photo.
export interface PhotoPage {
  total: number;
  items: Photo[];
}

export function getPersonPhotos(
  id: number,
  album?: number,
  limit = 200,
  offset = 0,
): Promise<PhotoPage> {
  const qs = new URLSearchParams();
  if (album != null) qs.set("album", String(album));
  qs.set("limit", String(limit));
  qs.set("offset", String(offset));
  return request(`/persons/${id}/photos?${qs.toString()}`);
}

export function getPersonFaces(id: number, album?: number, limit = 200): Promise<Face[]> {
  const qs = new URLSearchParams();
  if (album != null) qs.set("album", String(album));
  qs.set("limit", String(limit));
  return request(`/persons/${id}/faces?${qs.toString()}`);
}

// Download a single face crop (the person's current cover face) to disk.
// The crop is served same-origin via the gateway, so the fetch→blob save works.
export async function downloadFaceCrop(
  faceId: number,
  name?: string | null,
): Promise<void> {
  const src = faceThumbUrl(faceId);
  const safe = (name || `face-${faceId}`).replace(/[^a-zA-Z0-9-_]/g, "_");
  try {
    const res = await fetch(src, { referrerPolicy: "no-referrer" });
    if (res.ok) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safe}-face.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return;
    }
  } catch {
    // Fall through to opening the crop in a new tab.
  }
  window.open(src, "_blank", "noopener");
}

export function setPersonCover(id: number, faceId: number): Promise<Person> {
  return request(`/persons/${id}/cover`, {
    method: "POST",
    body: JSON.stringify({ face_id: faceId }),
  });
}

export function renamePerson(id: number, name: string): Promise<Person> {
  return request(`/persons/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export function mergePersons(ids: number[]): Promise<Person> {
  return request("/persons/merge", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export function moveFaces(
  faceIds: number[],
  personId: number | null,
): Promise<FaceMoveResult> {
  return request("/faces/move", {
    method: "POST",
    body: JSON.stringify({ face_ids: faceIds, person_id: personId }),
  });
}

// ---- Similarity ----------------------------------------------------------

export function getSimClusters(album?: number): Promise<SimCluster[]> {
  return request(`/sim-clusters${album != null ? `?album=${album}` : ""}`);
}

export function getSimClusterPhotos(
  id: number,
  album?: number,
  limit = 200,
  offset = 0,
): Promise<PhotoPage> {
  const qs = new URLSearchParams();
  if (album != null) qs.set("album", String(album));
  qs.set("limit", String(limit));
  qs.set("offset", String(offset));
  return request(`/sim-clusters/${id}/photos?${qs.toString()}`);
}

export function getSimilar(photoId: number, k = 50, album?: number): Promise<SimilarPhoto[]> {
  const al = album != null ? `&album=${album}` : "";
  return request(`/photos/${photoId}/similar?k=${k}${al}`);
}

// ---- All Photos (flat library) ------------------------------------------

export interface PhotoPerson {
  id: number;
  name: string | null;
}

export interface PhotoListItem {
  id: number;
  path: string;
  width: number | null;
  height: number | null;
  taken_at: string | null;
  drive_file_id?: string | null;
  face_count: number;
  person_count: number;
  persons: PhotoPerson[];
  favorite?: boolean;
  hidden?: boolean;
}

export interface PhotoListPage {
  total: number;
  items: PhotoListItem[];
}

export type PhotoOrder = "newest" | "oldest";

export function getPhotoPersons(photoId: number): Promise<PhotoPerson[]> {
  return request(`/photos/${photoId}/persons`);
}

// A single photo's basics (path, drive_file_id) — used to render a deep link to
// a photo that isn't in the currently loaded page/list. With `neighbors: true`
// (plus the same order/filter as getPhotos) the response also carries the
// photos immediately before/after it, so a standalone deep-linked lightbox gets
// a small sliding window and prev/next work even when the photo isn't loaded.
// Either neighbor is null at the edge of the list; both are absent without the
// flag (a plain detail fetch).
export interface PhotoDetail extends Photo {
  prev?: Photo | null;
  next?: Photo | null;
}
export function getPhoto(
  id: number,
  opts: { neighbors?: boolean; order?: PhotoOrder; q?: string; album?: number; favorites?: boolean; includeHidden?: boolean; hiddenOnly?: boolean } = {},
): Promise<PhotoDetail> {
  const qs = new URLSearchParams();
  if (opts.neighbors) qs.set("neighbors", "true");
  if (opts.order) qs.set("order", opts.order);
  if (opts.q && opts.q.trim()) qs.set("q", opts.q.trim());
  if (opts.album != null) qs.set("album", String(opts.album));
  if (opts.favorites) qs.set("favorites", "true");
  if (opts.includeHidden) qs.set("include_hidden", "true");
  if (opts.hiddenOnly) qs.set("hidden_only", "true");
  const s = qs.toString();
  return request(`/photos/${id}${s ? `?${s}` : ""}`);
}

// One detected face box in a photo. `bbox` is [x1,y1,x2,y2] in the photo's
// original pixel coords (measured against PhotoFaces.width/height), so the
// viewer can place it as a percentage over the displayed image. `person_id`
// is set only for faces that clustered into a non-hidden person (clickable).
export interface PhotoFace {
  id: number;
  bbox: number[];
  person_id: number | null;
  person_name: string | null;
}

export interface PhotoFaces {
  width: number | null;
  height: number | null;
  faces: PhotoFace[];
}

// Face boxes for one photo, for position tags in the lightbox.
export function getPhotoFaces(photoId: number): Promise<PhotoFaces> {
  return request(`/photos/${photoId}/faces`);
}

// Detach faces from whatever person they're on (mis-tag correction): the faces
// become unassigned, not moved to a new person.
export function detachFaces(faceIds: number[]): Promise<{ detached: number }> {
  return request(`/faces/detach`, {
    method: "POST",
    body: JSON.stringify({ face_ids: faceIds }),
  });
}

// Star a photo (the lightbox seeds the current state from the photo detail
// fetch, and toggles it with this setter).
export function setPhotoFavorite(
  photoId: number,
  favorite: boolean,
): Promise<{ id: number; favorite: boolean }> {
  return request(`/photos/${photoId}/favorite`, {
    method: "PUT",
    body: JSON.stringify({ favorite }),
  });
}

export function getPhotos(
  limit = 120,
  offset = 0,
  order: PhotoOrder = "newest",
  q = "",
  album?: number,
  favorites = false,
  opts: { includeHidden?: boolean; hiddenOnly?: boolean } = {},
): Promise<PhotoListPage> {
  const qs = q.trim() ? `&q=${encodeURIComponent(q.trim())}` : "";
  const al = album != null ? `&album=${album}` : "";
  const fav = favorites ? `&favorites=true` : "";
  const inc = opts.includeHidden ? `&include_hidden=true` : "";
  const hid = opts.hiddenOnly ? `&hidden_only=true` : "";
  return request(`/photos?limit=${limit}&offset=${offset}&order=${order}${qs}${al}${fav}${inc}${hid}`);
}

// Admin soft-hide (reversible): a hidden photo drops out of the default
// library/album listings but stays in the DB. Unhide restores it.
export function hidePhoto(id: number): Promise<{ id: number; hidden: boolean }> {
  return request(`/photos/${id}/hide`, { method: "POST" });
}

export function unhidePhoto(id: number): Promise<{ id: number; hidden: boolean }> {
  return request(`/photos/${id}/unhide`, { method: "POST" });
}

// ---- Albums --------------------------------------------------------------

export interface Album {
  id: number;
  name: string;
  photo_count: number;
  cover_photo_id: number | null;
  cover_drive_file_id?: string | null;
}

export function getAlbums(): Promise<Album[]> {
  return request("/albums");
}

// A single album's metadata (name/count/cover) — for the detail header, so it
// shows instantly without waiting on the full album list.
export function getAlbum(id: number): Promise<Album> {
  return request(`/albums/${id}`);
}

// Albums a single photo currently belongs to (for membership toggles).
export function getPhotoAlbums(photoId: number): Promise<Album[]> {
  return request(`/photos/${photoId}/albums`);
}

export function createAlbum(name: string): Promise<Album> {
  return request("/albums", { method: "POST", body: JSON.stringify({ name }) });
}

export function renameAlbum(id: number, name: string): Promise<Album> {
  return request(`/albums/${id}`, { method: "PATCH", body: JSON.stringify({ name }) });
}

export function deleteAlbum(id: number): Promise<{ deleted: boolean }> {
  return request(`/albums/${id}`, { method: "DELETE" });
}

export function addPhotosToAlbum(id: number, photoIds: number[]): Promise<Album> {
  return request(`/albums/${id}/photos`, {
    method: "POST",
    body: JSON.stringify({ photo_ids: photoIds }),
  });
}

export function removePhotosFromAlbum(id: number, photoIds: number[]): Promise<Album> {
  return request(`/albums/${id}/photos`, {
    method: "DELETE",
    body: JSON.stringify({ photo_ids: photoIds }),
  });
}

// Set the album cover. Pass a photoId to use that exact (member) photo, or null
// to let the server pick a random member.
export function setAlbumCover(id: number, photoId: number | null): Promise<Album> {
  return request(`/albums/${id}/cover`, {
    method: "PUT",
    body: JSON.stringify({ photo_id: photoId }),
  });
}
