import { useCallback, useEffect, useMemo, useState } from "react";
import { getPhotos, getPhoto, getAlbums, setAlbumCover, hidePhoto, unhidePhoto, thumbSources, baseName, type Album, type PhotoListItem, type PhotoOrder } from "../api";
import { usePagedList } from "../usePagedList";
import { usePhotoParam } from "../useRouteState";
import ImgWithFallback from "./ImgWithFallback";
import FavoriteStar from "./FavoriteStar";
import PhotoViewer from "./PhotoViewer";
import LoadingPill from "./LoadingPill";
import Icon from "./Icon";
import { useCan } from "../auth";

const PAGE = 120;

const photoPlaceholder = (
  <div className="w-full h-full flex items-center justify-center bg-gradient-to-b from-surface-container to-surface text-outline-variant" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="w-[30%] h-[30%]">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M4 17l5-5 4 4 3-3 4 4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </div>
);

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

type DateGran = "day" | "month" | "year";

// Pick the header granularity from how wide the loaded photos span in time, so a
// single-event album (everything inside one month) gets day headers while a
// multi-year library rolls up to month, and a very long one to year. Recomputed
// as more pages load — a bounded album stays stable; the global library may
// coarsen from day to month as older pages extend the span.
function pickGranularity(items: PhotoListItem[]): DateGran {
  let min = Infinity;
  let max = -Infinity;
  for (const p of items) {
    if (!p.taken_at) continue;
    const t = new Date(p.taken_at).getTime();
    if (Number.isNaN(t)) continue;
    if (t < min) min = t;
    if (t > max) max = t;
  }
  if (!Number.isFinite(min)) return "month"; // no dated photos loaded yet
  const days = (max - min) / 86_400_000;
  if (days <= 45) return "day";
  if (days <= 3 * 365) return "month";
  return "year";
}

function dateLabel(takenAt: string | null, gran: DateGran): string {
  if (!takenAt) return "Undated";
  const d = new Date(takenAt);
  if (Number.isNaN(d.getTime())) return "Undated";
  if (gran === "day") {
    const wd = d.toLocaleDateString(undefined, { weekday: "short" });
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${wd} - ${dd}/${mm}/${d.getFullYear()}`;
  }
  if (gran === "year") return d.toLocaleDateString(undefined, { year: "numeric" });
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

export default function AllPhotosGrid({
  onOpenPerson,
  onOpenSimilar,
  album,
  onBack,
  onAlbumChanged,
  embedded = false,
}: {
  onOpenPerson?: (id: number) => void;
  onOpenSimilar?: (id: number) => void;
  // When set, the grid shows only this album's photos, with a back button and a
  // per-photo remove-from-album action. `coverPhotoId` marks the current cover.
  album?: { id: number; name: string; coverPhotoId?: number | null };
  onBack?: () => void;
  // Fired after the album's cover changes, so the parent can refresh its card.
  onAlbumChanged?: () => void;
  // When embedded in the album-detail tabs, the owning view already renders the
  // Back button + album title, so the grid drops its own (keeps count + search).
  embedded?: boolean;
}) {
  const canSetCover = useCan("albumCover");
  const canHide = useCan("photoHide");
  const canShowHidden = useCan("photoShowHidden");
  const [order, setOrder] = useState<PhotoOrder>("newest");
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  // Errors from the per-tile actions below (remove-from-album / hide); load
  // errors come from the paging hook.
  const [actionError, setActionError] = useState<string | null>(null);
  // The open photo lives in the `?photo=<id>` query so it's part of the URL.
  const [openPhoto, setOpenPhoto] = usePhotoParam();
  // In the global library view, let the user narrow to a single album. When the
  // grid is already pinned to an album (album-detail), this picker is hidden and
  // the pinned album wins.
  const [albums, setAlbums] = useState<Album[]>([]);
  const [albumFilter, setAlbumFilter] = useState<number | null>(null);
  // Narrow the grid to starred photos only.
  const [favorites, setFavorites] = useState(false);
  // Admin-only review view: list only hidden photos (so they can be unhidden).
  const [showHidden, setShowHidden] = useState(false);

  const albumId = album?.id ?? albumFilter ?? undefined;
  // Stable page fetcher for the paging hook; a new identity (when order, search,
  // album, favorites or the hidden view change) resets the grid and reloads from
  // the top. All Photos keeps its 120-per-page size (only the person/cluster
  // grids use 200).
  const fetchPage = useCallback(
    (limit: number, offset: number) =>
      getPhotos(limit, offset, order, debounced, albumId, favorites, { hiddenOnly: showHidden }),
    [order, debounced, albumId, favorites, showHidden],
  );
  const { items, total, loading, error: loadError, hasMore, sentinelRef, loadMore, setItems } =
    usePagedList<PhotoListItem>(fetchPage, PAGE);
  const error = loadError ?? actionError;

  // Album options for the library-view filter (not needed when album-pinned).
  useEffect(() => {
    if (album) return;
    getAlbums()
      .then(setAlbums)
      .catch(() => setAlbums([]));
  }, [album]);

  // Admin hide/unhide. Flip the photo's flag in place (based on its current
  // state, not the view) and keep the tile — the hide/unhide icon updates so the
  // grid matches the lightbox. The view reconciles (drops/adds) on its next load.
  const toggleHidden = async (photo: PhotoListItem) => {
    const next = !photo.hidden;
    try {
      if (next) await hidePhoto(photo.id);
      else await unhidePhoto(photo.id);
      setItems((prev) => prev.map((p) => (p.id === photo.id ? { ...p, hidden: next } : p)));
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };

  // Which member photo is the album cover (highlighted star). Seeded from the
  // album prop, updated optimistically when the user picks a new one.
  const [coverId, setCoverId] = useState<number | null | undefined>(album?.coverPhotoId);
  // The album detail renders before its name/cover load (straight from the URL),
  // so keep the highlighted cover in sync when that info arrives.
  useEffect(() => {
    setCoverId(album?.coverPhotoId);
  }, [album?.coverPhotoId]);
  const setCover = async (photoId: number) => {
    if (!album) return;
    try {
      await setAlbumCover(album.id, photoId);
      setCoverId(photoId);
      onAlbumChanged?.();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };

  // Debounce the search box so each keystroke doesn't hit the API.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  const groups = useMemo(() => {
    const gran = pickGranularity(items);
    const out: { label: string; photos: PhotoListItem[] }[] = [];
    for (const p of items) {
      const label = dateLabel(p.taken_at, gran);
      const last = out[out.length - 1];
      if (last && last.label === label) last.photos.push(p);
      else out.push({ label, photos: [p] });
    }
    return out;
  }, [items]);

  const ids = useMemo(() => items.map((p) => p.id), [items]);

  // Per-id Drive file id so the lightbox can show the Drive image (fallback: local).
  const driveIds = useMemo(() => {
    const m: Record<number, string | null> = {};
    for (const p of items) m[p.id] = p.drive_file_id ?? null;
    return m;
  }, [items]);
  // Per-id original filename (from path) so a download saves under the real name.
  const names = useMemo(() => {
    const m: Record<number, string> = {};
    for (const p of items) m[p.id] = baseName(p.path);
    return m;
  }, [items]);
  // Per-id favorite so the lightbox star renders synchronously (no per-photo fetch).
  const favoriteById = useMemo(() => {
    const m: Record<number, boolean> = {};
    for (const p of items) m[p.id] = !!p.favorite;
    return m;
  }, [items]);

  // Per-id hidden so reopening an in-place hidden photo seeds the right label.
  const hiddenById = useMemo(() => {
    const m: Record<number, boolean> = {};
    for (const p of items) m[p.id] = !!p.hidden;
    return m;
  }, [items]);

  return (
    <section className="flex flex-col flex-1">
      {/* Toolbar row */}
      <div className="px-margin-md lg:px-margin-lg pt-space-lg pb-space-md border-b border-outline-variant/40 flex flex-wrap items-center justify-between gap-space-md bg-surface/50 backdrop-blur-sm">
        <div className="flex items-center gap-space-md">
          {!embedded && album && onBack && (
            <button
              onClick={onBack}
              className="px-space-md py-1.5 rounded-xl bg-surface-container border border-outline-variant hover:border-outline text-on-surface text-label-md font-label-md flex items-center gap-1.5 hover:bg-surface-container-high transition-colors"
            >
              <Icon name="arrow_back" className="text-base" />
              Back
            </button>
          )}
          {!embedded && (
            <h1 className="text-headline-sm md:text-headline-md font-headline-md font-semibold text-on-surface tracking-tight">{album ? album.name : "All Photos"}</h1>
          )}
          <span className="px-space-sm py-0.5 rounded-full bg-surface-container-high border border-outline-variant/40 text-on-surface-variant text-label-sm font-label-sm">
            {total} photos{album || albumFilter != null ? " in album" : " indexed"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-space-sm w-full md:w-auto">
          {album ? (
            // Album-pinned: same dropdown slot as All Photos, but locked to this
            // album so the toolbar matches the global view.
            <div className="relative flex-1 min-w-[9rem] md:flex-none">
              <Icon name="collections_bookmark" className="text-[16px] text-outline absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                data-testid="album-filter"
                disabled
                value="pinned"
                aria-label={`Album: ${album.name}`}
                className="w-full h-11 pl-9 pr-8 appearance-none rounded-xl bg-surface-container border border-outline-variant/60 text-on-surface text-label-md font-label-md opacity-90 cursor-not-allowed focus:outline-none"
              >
                <option value="pinned">{album.name}</option>
              </select>
              <Icon name="expand_more" className="text-[16px] text-outline absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          ) : (
            <div className="relative flex-1 min-w-[9rem] md:flex-none">
              <Icon name="collections_bookmark" className="text-[16px] text-outline absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                data-testid="album-filter"
                value={albumFilter ?? ""}
                onChange={(e) => setAlbumFilter(e.target.value ? Number(e.target.value) : null)}
                className="w-full h-11 pl-9 pr-8 appearance-none rounded-xl bg-surface-container border border-outline-variant/60 text-on-surface text-label-md font-label-md hover:bg-surface-container-high focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all cursor-pointer"
              >
                <option value="">All albums</option>
                {albums.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
              <Icon name="expand_more" className="text-[16px] text-outline absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          )}
          <button
            onClick={() => setFavorites((f) => !f)}
            data-testid="favorites-filter"
            aria-pressed={favorites}
            title={favorites ? "Showing starred only" : "Show starred only"}
            className={`h-11 w-11 sm:w-auto px-0 sm:px-space-md rounded-xl border text-label-md font-label-md flex items-center justify-center gap-space-xs transition-colors ${
              favorites
                ? "bg-amber-400/15 border-amber-400/40 text-amber-400 hover:text-amber-300"
                : "bg-surface-container border-outline-variant/60 text-on-surface hover:bg-surface-container-high"
            }`}
          >
            <Icon name={favorites ? "star" : "star_border"} className="text-[16px]" />
            <span className="hidden sm:inline">Starred</span>
          </button>
          {canShowHidden && (
            <button
              onClick={() => setShowHidden((h) => !h)}
              data-testid="hidden-filter"
              aria-pressed={showHidden}
              title={showHidden ? "Showing hidden only" : "Show hidden photos"}
              className={`h-11 w-11 sm:w-auto px-0 sm:px-space-md rounded-xl border text-label-md font-label-md flex items-center justify-center gap-space-xs transition-colors ${
                showHidden
                  ? "bg-indigo-400/15 border-indigo-400/40 text-indigo-300 hover:text-indigo-200"
                  : "bg-surface-container border-outline-variant/60 text-on-surface hover:bg-surface-container-high"
              }`}
            >
              <Icon name={showHidden ? "visibility_off" : "visibility"} className="text-[16px]" />
              <span className="hidden sm:inline">Hidden</span>
            </button>
          )}
          <div className="relative w-full sm:w-80 order-last sm:order-none">
            <Icon name="search" className="text-[18px] text-outline absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by person name or file path…"
              className="w-full h-11 pl-9 pr-9 text-body-sm font-body-sm bg-surface-container border border-outline-variant/60 rounded-xl text-on-surface placeholder:text-outline focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all"
            />
            {query && (
              <button className="absolute right-2.5 top-1/2 -translate-y-1/2 text-outline hover:text-on-surface" onClick={() => setQuery("")}>
                <Icon name="close" className="text-base" />
              </button>
            )}
          </div>
          <button
            onClick={() => setOrder((o) => (o === "newest" ? "oldest" : "newest"))}
            title={order === "newest" ? "Newest first" : "Oldest first"}
            aria-label={order === "newest" ? "Sorted newest first" : "Sorted oldest first"}
            className="h-11 w-11 sm:w-auto px-0 sm:px-space-md rounded-xl bg-surface-container border border-outline-variant/60 text-on-surface text-label-md font-label-md flex items-center justify-center gap-space-xs hover:bg-surface-container-high transition-colors"
          >
            <Icon name={order === "newest" ? "arrow_downward" : "arrow_upward"} className="text-[16px] text-outline" />
            <span className="hidden sm:inline">{order === "newest" ? "Newest first" : "Oldest first"}</span>
          </button>
        </div>
      </div>

      {/* Scrollable media canvas */}
      <div className="px-margin-md lg:px-margin-lg py-space-md pb-32 flex-1">
        {error && (
          <div className="mb-4 text-body-sm text-error flex items-center gap-1.5">
            <Icon name="error" className="text-base" />
            {error}
          </div>
        )}
        {!loading && items.length === 0 && (
          <div className="text-outline py-12 text-center">
            {debounced
              ? `No photos match “${debounced}”.`
              : album
                ? "No photos in this album yet. Open a photo and use “Add to album”, or scan a folder into it."
                : "No photos yet. Scan a folder to get started."}
          </div>
        )}

        {groups.map((g) => (
          <div key={g.label} className="mb-space-xl">
            <div className="mb-space-md flex items-center justify-between">
              <div className="flex items-center gap-space-sm">
                <span className="text-label-md font-label-md font-semibold text-on-surface">{g.label}</span>
              </div>
              <div className="flex-1 h-[1px] bg-outline-variant/30 ml-space-md" />
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
              {g.photos.map((p) => (
                <div
                  key={p.id}
                  onClick={() => setOpenPhoto(p.id)}
                  className="relative group aspect-square rounded-2xl overflow-hidden bg-surface-container border border-outline-variant/40 hover:border-outline cursor-pointer transition-all duration-200"
                >
                  <ImgWithFallback
                    className={`w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 ${p.hidden ? "opacity-60" : ""}`}
                    sources={thumbSources(p.id, p.drive_file_id)}
                    alt={p.path}
                    placeholder={photoPlaceholder}
                  />
                  <FavoriteStar show={p.favorite} />
                  {album && canSetCover && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void setCover(p.id);
                      }}
                      title={coverId === p.id ? "Album cover" : "Set as album cover"}
                      className={`absolute top-1.5 ${p.favorite ? "left-10" : "left-1.5"} w-7 h-7 rounded-full flex items-center justify-center transition-all z-10 ${
                        coverId === p.id
                          ? "bg-primary text-on-primary opacity-100"
                          : "bg-black/60 hover:bg-primary hover:text-on-primary text-white opacity-0 group-hover:opacity-100"
                      }`}
                    >
                      <Icon name={coverId === p.id ? "check" : "wallpaper"} className="text-base" />
                    </button>
                  )}
                  {canHide && (
                    <button
                      data-testid="photo-hide"
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleHidden(p);
                      }}
                      title={p.hidden ? "Unhide photo" : "Hide photo"}
                      className={`absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/60 hover:bg-indigo-500 text-white flex items-center justify-center transition-all z-10 ${p.hidden ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
                    >
                      <Icon name={p.hidden ? "visibility" : "visibility_off"} className="text-base" />
                    </button>
                  )}
                  <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-surface-dim/95 via-surface-dim/60 to-transparent opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto transition-opacity flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[14px] font-mono text-on-surface">
                      <span className="truncate">{basename(p.path)}</span>
                      {p.width && p.height && <span className="text-primary font-sans shrink-0 ml-1">{p.width}×{p.height}</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}

        {hasMore && items.length > 0 && (
          <div ref={sentinelRef} className="flex justify-center pt-2">
            <button
              onClick={loadMore}
              disabled={loading}
              className="px-space-lg py-2 rounded-xl bg-surface-container border border-outline-variant hover:border-primary text-on-surface text-label-md font-label-md flex items-center gap-2 transition-colors disabled:opacity-45"
            >
              <Icon name={loading ? "progress_activity" : "expand_more"} className={`text-base ${loading ? "animate-spin" : ""}`} />
              {loading ? "Loading…" : `Load more (${items.length} / ${total})`}
            </button>
          </div>
        )}
        {loading && items.length === 0 && <LoadingPill />}
      </div>

      <PhotoViewer
        open={openPhoto}
        onOpenChange={setOpenPhoto}
        ids={ids}
        driveIds={driveIds}
        names={names}
        favoriteById={favoriteById}
        hiddenById={hiddenById}
        canLoadMore={hasMore && !loading}
        onLoadMore={loadMore}
        loadWindow={(id) =>
          getPhoto(id, { neighbors: true, order, q: debounced, album: albumId, favorites, hiddenOnly: showHidden })
            .then((p) => ({ current: p, prev: p.prev ?? null, next: p.next ?? null }))
        }
        canHide={canHide}
        hiddenView={showHidden}
        onFavoriteChange={(id, favorite) =>
          setItems((prev) => prev.map((p) => (p.id === id ? { ...p, favorite } : p)))
        }
        onHiddenChange={(id, hidden) =>
          // Flip the flag in place; don't drop the tile while the viewer is open
          // (that yanks the photo out from under the user). The grid reconciles
          // on its next load.
          setItems((prev) => prev.map((p) => (p.id === id ? { ...p, hidden } : p)))
        }
        onOpenPerson={onOpenPerson}
        onOpenSimilar={onOpenSimilar}
      />
    </section>
  );
}
