import { useEffect, useRef, useState } from "react";
import { startScan, continueScan, getScan, getActiveScan, cluster, pickFolder, getAlbums, type Scan, type Album } from "../api";
import Icon from "./Icon";

interface Props {
  // Called once a scan has completed AND clustering has finished, so the
  // active view can refresh its data.
  onClustered: () => void;
  // Controlled folder path (so the sidebar Import Folder can populate it).
  path: string;
  onPathChange: (path: string) => void;
}

type Phase = "idle" | "scanning" | "clustering" | "done" | "error";

// Remember the in-flight scan id so a page refresh re-attaches to it (the scan
// itself keeps running on the backend). Single scan at a time.
const STORAGE_KEY = "photocluster.activeScanId";

// A running scan whose progress hasn't advanced for this long is treated as
// dead (the native worker crashed or was killed) — the UI stops waiting and
// re-enables Scan so the user can restart. Generous enough to cover slow
// per-image work and the initial folder listing/Drive download.
const STALL_MS = 90_000;

export default function ScanBar({ onClustered, path, onPathChange }: Props) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  // The id of a failed/stalled scan that can be continued (resumed in place).
  // Set whenever we land in the error phase from a known scan; drives the
  // "Continue scan" affordance and gives onContinue its target.
  const [resumableId, setResumableId] = useState<number | null>(null);
  // Optional album to ingest the scanned folder into (created on demand).
  // `albumSel` is the dropdown value: "" = none, an existing album name, or the
  // "__new__" sentinel which reveals a text box for a brand-new name.
  const [albums, setAlbums] = useState<Album[]>([]);
  const [albumSel, setAlbumSel] = useState("");
  const [newAlbum, setNewAlbum] = useState("");
  const albumName = albumSel === "__new__" ? newAlbum : albumSel;
  // Optional public Drive folder: maps local scan files to Drive ids by
  // basename so matched photos serve from Drive (no download). Ignored unless a
  // local folder is scanned.
  const [driveUrl, setDriveUrl] = useState("");
  const pollRef = useRef<number | null>(null);
  // Stall detection: the last `done` we saw and when it last changed. If `done`
  // stops advancing for STALL_MS while the scan still reports "running", the
  // worker is presumed dead.
  const lastDoneRef = useRef<number>(-1);
  const lastProgressAtRef = useRef<number>(Date.now());

  function resetProgress() {
    lastDoneRef.current = -1;
    lastProgressAtRef.current = Date.now();
  }

  // Load existing albums for the picker (refreshed after a scan completes).
  useEffect(() => {
    getAlbums()
      .then(setAlbums)
      .catch(() => setAlbums([]));
  }, []);

  useEffect(() => {
    return () => {
      if (pollRef.current !== null) window.clearTimeout(pollRef.current);
    };
  }, []);

  // On mount, re-attach to an in-flight scan: prefer the id this browser saved,
  // otherwise ask the backend for any active scan (started elsewhere, e.g.
  // another tab or the API) so it still shows here.
  useEffect(() => {
    function attach(s: Scan) {
      setScan(s);
      if (s.status === "completed") {
        // Finished while away — run the clustering the prior session missed.
        void runClustering().finally(() => localStorage.removeItem(STORAGE_KEY));
      } else if (s.status === "failed") {
        // Keep `s` in state so its id stays available for Continue; drop the
        // localStorage pointer (nothing is in flight) but remember it's
        // resumable.
        setPhase("error");
        setError("Previous scan failed.");
        setResumableId(s.id);
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, String(s.id));
        setPhase("scanning");
        resetProgress();
        poll(s.id);
      }
    }

    const saved = localStorage.getItem(STORAGE_KEY);
    const id = saved !== null ? Number(saved) : NaN;
    if (saved !== null && Number.isFinite(id)) {
      getScan(id)
        .then(attach)
        .catch(() => localStorage.removeItem(STORAGE_KEY));
      return;
    }
    if (saved !== null) localStorage.removeItem(STORAGE_KEY);
    // No local id — pick up any active scan the backend knows about.
    getActiveScan()
      .then((s) => {
        if (s) attach(s);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const busy = phase === "scanning" || phase === "clustering";

  // The Drive-folder mapping only applies to a local filesystem scan: it maps
  // local files to Drive ids by basename. So the optional input is shown only
  // when a local path is entered — not when the field is empty or already a
  // Drive folder URL (which downloads + carries ids on its own).
  const isLocalPath = path.trim() !== "" && !/drive\.google\.com/i.test(path);

  async function runClustering() {
    setPhase("clustering");
    try {
      // Incremental faces (fold in the scan's new faces) + rebuild Similar sets
      // so the new photos show up under /similar too.
      await cluster({ images: true });
      setPhase("done");
      onClustered();
    } catch (e) {
      setPhase("error");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function poll(id: number) {
    getScan(id)
      .then((s) => {
        setScan(s);
        if (s.status === "completed") {
          localStorage.removeItem(STORAGE_KEY);
          void runClustering();
        } else if (s.status === "failed") {
          localStorage.removeItem(STORAGE_KEY);
          setPhase("error");
          setError("Scan failed.");
          setResumableId(id);
        } else {
          // Still running — watch for a stall (dead worker). Advancing `done`
          // resets the timer; no movement for STALL_MS means it's dead.
          if (s.done !== lastDoneRef.current) {
            lastDoneRef.current = s.done;
            lastProgressAtRef.current = Date.now();
          } else if (Date.now() - lastProgressAtRef.current > STALL_MS) {
            localStorage.removeItem(STORAGE_KEY);
            setPhase("error");
            setError(
              "Scan stopped responding — the worker may have crashed. You can start it again.",
            );
            // A stalled worker left the same id mid-scan; continuing that id
            // resumes it (already-indexed photos are skipped).
            setResumableId(id);
            return;
          }
          pollRef.current = window.setTimeout(() => poll(id), 3000);
        }
      })
      .catch((e) => {
        setPhase("error");
        setError(e instanceof Error ? e.message : String(e));
      });
  }

  async function onScan() {
    if (!path.trim()) return;
    setError(null);
    setResumableId(null);
    setScan(null);
    setPhase("scanning");
    try {
      const { scan_id } = await startScan(path.trim(), albumName.trim() || undefined, driveUrl.trim() || undefined);
      localStorage.setItem(STORAGE_KEY, String(scan_id));
      resetProgress();
      poll(scan_id);
    } catch (e) {
      setPhase("error");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // Resume a failed/stalled scan in place (same id). The backend re-runs the
  // idempotent pipeline on that scan row; we just re-attach the poller.
  async function onContinue() {
    if (resumableId === null) return;
    const id = resumableId;
    setError(null);
    setPhase("scanning");
    try {
      await continueScan(id);
      setResumableId(null);
      resetProgress();
      localStorage.setItem(STORAGE_KEY, String(id));
      poll(id);
    } catch (e) {
      setPhase("error");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function onBrowse() {
    setError(null);
    try {
      const { path: picked } = await pickFolder();
      if (picked) onPathChange(picked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const total = scan?.total ?? 0;
  const done = scan?.done ?? 0;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const status = phase === "clustering" ? "clustering" : scan?.status ?? "";
  const completed = status === "completed";
  const failed = status === "failed";

  return (
    <div>
      {/* Scan bar input cluster */}
      <div className="flex flex-col lg:flex-row items-stretch lg:items-center gap-space-md mb-space-lg">
        <div className="flex-1 flex items-center bg-[#171922] border border-[#232736] rounded-xl px-3 py-2 shadow-inner focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
          <Icon name="folder" className="text-outline mr-2 text-[20px]" />
          <input
            type="text"
            data-testid="scan-input"
            className="w-full bg-transparent text-on-surface text-body-sm font-body-sm outline-none border-none p-0 focus:ring-0 placeholder:text-outline"
            placeholder="/path/to/your/photos or Google Drive folder link"
            value={path}
            onChange={(e) => onPathChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy) void onScan();
            }}
            disabled={busy}
          />
          {path && !busy && (
            <button className="ml-2 text-outline hover:text-on-surface" title="Clear path" onClick={() => onPathChange("")}>
              <Icon name="close" className="text-base" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-space-sm">
          <div className="relative flex items-center bg-[#171922] border border-[#232736] rounded-xl pl-3 pr-2 py-2 shadow-inner focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
            <Icon name="collections_bookmark" className="text-outline mr-2 text-[18px]" />
            <select
              data-testid="scan-album-select"
              className="w-40 bg-transparent text-on-surface text-body-sm font-body-sm outline-none border-none p-0 pr-5 focus:ring-0 appearance-none cursor-pointer disabled:cursor-not-allowed [&>option]:bg-[#171922]"
              value={albumSel}
              onChange={(e) => setAlbumSel(e.target.value)}
              disabled={busy}
            >
              <option value="">No album</option>
              {albums.map((a) => (
                <option key={a.id} value={a.name}>{a.name}</option>
              ))}
              <option value="__new__">＋ New album…</option>
            </select>
            <Icon name="expand_more" className="text-[16px] text-outline absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          {albumSel === "__new__" && (
            <div className="flex items-center bg-[#171922] border border-[#232736] rounded-xl px-3 py-2 shadow-inner focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
              <input
                type="text"
                data-testid="scan-album-input"
                autoFocus
                className="w-40 bg-transparent text-on-surface text-body-sm font-body-sm outline-none border-none p-0 focus:ring-0 placeholder:text-outline"
                placeholder="New album name…"
                value={newAlbum}
                onChange={(e) => setNewAlbum(e.target.value)}
                disabled={busy}
              />
            </div>
          )}
          <button
            data-testid="browse-btn"
            onClick={() => void onBrowse()}
            disabled={busy}
            className="px-space-lg py-2 rounded-xl bg-[#171922] border border-[#232736] hover:bg-surface-container hover:border-outline-variant text-on-surface text-label-md font-label-md active:scale-[0.98] transition-all flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <Icon name="travel_explore" className="text-base" />
            Browse…
          </button>
          <button
            data-testid="scan-btn"
            onClick={() => void onScan()}
            disabled={busy || !path.trim()}
            className="px-space-xl py-2 rounded-xl bg-gradient-to-r from-indigo-500 via-indigo-600 to-violet-600 hover:opacity-90 text-white font-label-md text-label-md shadow-lg shadow-indigo-500/25 active:scale-[0.98] transition-all flex items-center gap-2 disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <Icon name={busy ? "progress_activity" : "play_arrow"} className={`text-base ${busy ? "animate-spin" : ""}`} />
            {phase === "scanning" ? (scan?.status === "downloading" ? "Downloading…" : "Scanning…") : phase === "clustering" ? "Clustering…" : "Scan"}
          </button>
        </div>
      </div>

      {/* Optional: map a local scan folder to a public Drive folder by filename
          so matched photos are served straight from Drive (no download). Only
          relevant for a local path, so hidden until one is entered. */}
      {isLocalPath && (
      <div className="flex items-center bg-[#171922] border border-[#232736] rounded-xl px-3 py-2 mb-space-lg shadow-inner focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 transition-all">
        <Icon name="link" className="text-outline mr-2 text-[18px]" />
        <input
          type="text"
          data-testid="scan-drive-url-input"
          className="w-full bg-transparent text-on-surface text-body-sm font-body-sm outline-none border-none p-0 focus:ring-0 placeholder:text-outline"
          placeholder="Optional: Google Drive folder link to serve local photos from Drive"
          value={driveUrl}
          onChange={(e) => setDriveUrl(e.target.value)}
          disabled={busy}
        />
        {driveUrl && !busy && (
          <button className="ml-2 text-outline hover:text-on-surface" title="Clear Drive link" onClick={() => setDriveUrl("")}>
            <Icon name="close" className="text-base" />
          </button>
        )}
      </div>
      )}

      {/* Progress & indexing row */}
      {(scan || phase === "clustering") && (
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-space-md pb-space-xs">
          <div className="flex items-center gap-space-md">
            <div
              data-testid="scan-status"
              className={`flex items-center gap-2 px-2.5 py-1 rounded-full border text-label-sm font-label-sm ${
                completed
                  ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-400"
                  : failed
                    ? "bg-error/10 border-error/30 text-error"
                    : "bg-indigo-500/10 border-indigo-500/25 text-indigo-300"
              }`}
            >
              <span className="w-2 h-2 rounded-full bg-current animate-pulse" />
              {status}
            </div>
            {scan && (
              <span className="text-body-sm font-body-sm text-on-surface-variant font-medium">
                {done} / {total} {status === "downloading" ? "files downloaded" : "images indexed"}
              </span>
            )}
          </div>
          <div className="w-full sm:w-64 flex items-center gap-3">
            <div className="flex-1 h-1.5 bg-surface-container rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-indigo-500 to-violet-500 rounded-full transition-all duration-300"
                style={{ width: `${phase === "clustering" ? 100 : pct}%` }}
              />
            </div>
            <span className="text-label-sm font-label-sm text-outline">{phase === "clustering" ? "…" : `${pct}%`}</span>
          </div>
        </div>
      )}

      {error && (
        <div className="pt-space-xs flex items-center gap-space-md flex-wrap">
          <div className="text-body-sm text-error flex items-center gap-1.5">
            <Icon name="error" className="text-base" />
            {error}
          </div>
          {resumableId !== null && !busy && (
            <button
              data-testid="continue-scan-btn"
              onClick={() => void onContinue()}
              className="px-space-lg py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 via-indigo-600 to-violet-600 hover:opacity-90 text-white font-label-md text-label-sm shadow-lg shadow-indigo-500/25 active:scale-[0.98] transition-all flex items-center gap-1.5"
            >
              <Icon name="resume" className="text-base" />
              Continue scan
            </button>
          )}
        </div>
      )}
    </div>
  );
}
