import { useEffect, useState } from "react";
import { Helmet } from "react-helmet-async";
import { baseName, driveImageUrl, type Photo } from "../api";
import Lightbox from "./Lightbox";
import NotFoundPanel from "./NotFoundPanel";
import LoadingPill from "./LoadingPill";

interface Props {
  // The photo id currently open (from ?photo), or null when the viewer is shut.
  open: number | null;
  onOpenChange: (id: number | null) => void;
  // The host's loaded list: ids + per-id Drive file ids + per-id filenames.
  ids: number[];
  driveIds: Record<number, string | null>;
  names: Record<number, string>;
  // Per-id favorite state from the host's loaded list, so the lightbox seeds the
  // star synchronously (no per-photo detail fetch while paging in-list).
  favoriteById?: Record<number, boolean>;
  // Per-id hidden state from the host's loaded list, so reopening an in-place
  // toggled photo seeds the right Hide/Unhide label.
  hiddenById?: Record<number, boolean>;
  // Fetch a standalone (deep-linked) photo plus its prev/next window, for when
  // `open` isn't in `ids`. The host decides whether prev/next are populated.
  // `current` may carry `favorite` (from the detail fetch) so the lightbox can
  // seed the star without its own round-trip.
  loadWindow: (id: number) => Promise<{ current: Photo & { favorite?: boolean }; prev: Photo | null; next: Photo | null }>;
  // In-list paging past the last loaded image (host fetches the next page).
  canLoadMore?: boolean;
  onLoadMore?: () => void;
  onOpenPerson?: (id: number) => void;
  onOpenSimilar?: (id: number) => void;
  canHide?: boolean;
  hiddenView?: boolean;
  // Bubbled up from the lightbox star/hide so the host can update its loaded
  // list and the grid reflects the change on return (without a refetch).
  onFavoriteChange?: (id: number, favorite: boolean) => void;
  onHiddenChange?: (id: number, hidden: boolean) => void;
}

// Shared wrapper around the dumb <Lightbox>. Owns the in-list vs standalone
// (deep-link) decision so All Photos, People and Similar don't each re-implement
// it: when `open` is one of the host's loaded `ids`, the host list drives paging;
// otherwise it fetches a small [prev, current, next] window via `loadWindow` and
// feeds that to the lightbox instead.
export default function PhotoViewer({
  open,
  onOpenChange,
  ids,
  driveIds,
  names,
  favoriteById,
  hiddenById,
  loadWindow,
  canLoadMore,
  onLoadMore,
  onOpenPerson,
  onOpenSimilar,
  canHide,
  hiddenView,
  onFavoriteChange,
  onHiddenChange,
}: Props) {
  // The resolved standalone window + any fetch error. Only used in CASE 2.
  const [win, setWin] = useState<{ current: Photo & { favorite?: boolean }; prev: Photo | null; next: Photo | null } | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const inList = open != null && ids.includes(open);

  // Resolve a standalone deep link. Key on `open` and `inList` — `inList` matters
  // because a photo can leave the host list while its viewer is open (e.g. hiding
  // it drops the tile): that flips inList true->false with `open` unchanged, and
  // we must then fetch the standalone window instead of spinning forever.
  // Deliberately NOT keyed on the resolved window/error: depending on those would
  // let setWin re-run this effect, whose cleanup flips `live` false, and a window
  // resolving after that would be dropped (the known race). Reset state at the top
  // so a new `open` starts clean. Harmless no-op while in-list.
  useEffect(() => {
    if (open == null || inList) return;
    let live = true;
    setWin(null);
    setErr(null);
    loadWindow(open)
      .then((w) => {
        if (live) setWin(w);
      })
      .catch((e) => {
        if (live) setErr(e);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, inList]);

  if (open == null) return null;

  // Per-photo social/head metadata for the deep link (?photo=<id>). The open
  // photo's Drive id + filename drive og:/twitter: image+title so a shared
  // lightbox URL previews that photo instead of the generic site card. Resolved
  // from the host list (in-list) or the standalone window (deep link, once it
  // loads). NOTE: client-rendered via Helmet — same pattern as AlbumView/
  // PersonDetail; it updates the live document but non-JS social crawlers won't
  // execute it (would need server-rendered tags for those).
  const openDriveId = inList ? driveIds[open] ?? null : win?.current.drive_file_id ?? null;
  const openName = inList ? names[open] ?? "" : win ? baseName(win.current.path) : "";
  const ogImg = openDriveId ? driveImageUrl(openDriveId, 1200) : null;
  const head = ogImg ? (
    <Helmet>
      {openName && <title>{openName}</title>}
      {openName && <meta property="og:title" content={openName} />}
      {openName && <meta name="twitter:title" content={openName} />}
      <meta property="og:image" content={ogImg} />
      {openName && <meta property="og:image:alt" content={openName} />}
      <meta name="twitter:image" content={ogImg} />
      {openName && <meta name="twitter:image:alt" content={openName} />}
    </Helmet>
  ) : null;

  // Shared across both cases — the lightbox id list the handlers close over is
  // passed in, so stepping to a neighbor writes the right id back to the host.
  //
  // Opening a person/similar navigates to a new route, which drops `?photo` from
  // the new URL and unmounts this viewer on its own. We deliberately do NOT clear
  // the param first: that clear is a `replace`, so it would rewrite the current
  // history entry (e.g. `/all?photo=6140` → `/all`) before the push — and browser
  // Back would then land on `/all` without the photo instead of reopening it.
  const makeHandlers = (lbIds: number[]) => ({
    onIndexChange: (i: number) => onOpenChange(lbIds[i] ?? null),
    onClose: () => onOpenChange(null),
    onOpenPerson,
    onOpenSimilar,
  });

  // CASE 1: the open photo is in the host's loaded list — the host list drives
  // ids + paging (including "load the next page" at the end).
  if (inList) {
    return (
      <>
        {head}
        <Lightbox
          ids={ids}
          index={ids.indexOf(open)}
          driveIds={driveIds}
          names={names}
          favoriteById={favoriteById}
          hiddenById={hiddenById}
          canLoadMore={canLoadMore}
          onLoadMore={onLoadMore}
          canHide={canHide}
          hiddenView={hiddenView}
          onFavoriteChange={onFavoriteChange}
          onHiddenChange={onHiddenChange}
          {...makeHandlers(ids)}
        />
      </>
    );
  }

  // CASE 2: standalone deep link. While the window is resolving show a spinner;
  // on ANY error show the not-found panel (the photo can't be displayed).
  if (!win) {
    return (
      <>
        {head}
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90">
          {err ? (
            <NotFoundPanel actionLabel="Close" onAction={() => onOpenChange(null)} />
          ) : (
            <LoadingPill />
          )}
        </div>
      </>
    );
  }

  // Window ready: build a small [prev, current, next] window for the lightbox.
  // Stepping to a neighbor calls onOpenChange(neighborId); that id isn't in the
  // host `ids`, so the effect re-runs on the new `open` and re-centres the window.
  const w = [win.prev, win.current, win.next].filter(Boolean) as Photo[];
  const lbIds = w.map((p) => p.id);
  const lbIndex = Math.max(0, lbIds.indexOf(open));
  const lbDriveIds = Object.fromEntries(w.map((p) => [p.id, p.drive_file_id ?? null]));
  const lbNames = Object.fromEntries(w.map((p) => [p.id, baseName(p.path)]));
  // Window photos carry favorite (from the detail fetch), so the star seeds
  // synchronously for the centre and either neighbour.
  const lbFavorites = Object.fromEntries(
    w.map((p) => [p.id, !!(p as Photo & { favorite?: boolean }).favorite]),
  );
  const lbHidden = Object.fromEntries(w.map((p) => [p.id, !!p.hidden]));
  return (
    <>
      {head}
      <Lightbox
        ids={lbIds}
        index={lbIndex}
        driveIds={lbDriveIds}
        names={lbNames}
        favoriteById={lbFavorites}
        hiddenById={lbHidden}
        canHide={canHide}
        hiddenView={hiddenView}
        onFavoriteChange={onFavoriteChange}
        onHiddenChange={onHiddenChange}
        {...makeHandlers(lbIds)}
      />
    </>
  );
}
