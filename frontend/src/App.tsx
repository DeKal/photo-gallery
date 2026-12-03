import { useEffect, useState } from "react";
import { Helmet } from "react-helmet-async";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Analytics } from "@vercel/analytics/react";
import AppShell, { type NavKey, type Counts } from "./components/AppShell";
import ScanBar from "./components/ScanBar";
import PeopleGrid from "./components/PeopleGrid";
import SimilarGrid from "./components/SimilarGrid";
import AllPhotosGrid from "./components/AllPhotosGrid";
import AlbumsGrid from "./components/AlbumsGrid";
import Icon from "./components/Icon";
import { getPersons, getSimClusters, getPhotos, getAlbums, pickFolder } from "./api";
import { useCan } from "./auth";
import { useIsDesktop } from "./useIsDesktop";

// Prod deploys (e.g. Vercel) have no ML worker, so scanning and folder import
// are unavailable. VITE_NO_WORKER=1 hides that UI; browsing + curation (which
// hit the DB-only API and still write) stay available. Beyond that, the
// scan/import surface is also admin-only (worker functions are gated).
const NO_WORKER = import.meta.env.VITE_NO_WORKER === "1";

// Map the current hash path to a top-nav key for AppShell highlighting.
function navForPath(pathname: string): NavKey {
  if (pathname.startsWith("/people")) return "people";
  if (pathname.startsWith("/hidden")) return "hidden";
  if (pathname.startsWith("/similar")) return "similar";
  if (pathname.startsWith("/albums")) return "albums";
  return "all";
}

export default function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const nav = navForPath(location.pathname);
  const canScan = useCan("scan");
  const canShowHidden = useCan("personShowHidden");
  const isDesktop = useIsDesktop();

  // Worker-backed actions (scan, folder import) require both a deployed worker
  // and the matching permission.
  const showWorker = !NO_WORKER && canScan;
  // ScanBar is desktop-only (the scan UI is hidden on mobile). Gate on the
  // viewport so it isn't *mounted* on phones — a CSS-hidden mount would still
  // fire its scan-status API calls.
  const showScanBar = showWorker && isDesktop;

  const [refreshKey, setRefreshKey] = useState(0);
  const [scanPath, setScanPath] = useState("");
  const [counts, setCounts] = useState<Counts>({ all: null, people: null, similar: null, hidden: null, albums: null });

  // Cross-view navigation now goes through the URL so any landing spot is a
  // shareable link: open a person, or jump to a photo's "More like this".
  const openPerson = (id: number) => navigate(`/people/${id}`);
  const openSimilar = (photoId: number) => navigate(`/similar/photo/${photoId}`);
  const onNav = (key: NavKey) => navigate(key === "all" ? "/all" : `/${key}`);

  // Public counts — fire once per refresh. Deliberately NOT gated on
  // `canShowHidden`: that flips false→true when `/me` auth resolves, and
  // including it here would re-run the whole block, refetching every count a
  // second time. The hidden count (which does depend on it) lives on its own.
  useEffect(() => {
    getPersons({ limit: 1 })
      .then((p) => setCounts((c) => ({ ...c, people: p.total })))
      .catch(() => {});
    getSimClusters()
      .then((s) => setCounts((c) => ({ ...c, similar: s.length })))
      .catch(() => {});
    getPhotos(1, 0, "newest")
      .then((page) => setCounts((c) => ({ ...c, all: page.total })))
      .catch(() => {});
    getAlbums()
      .then((a) => setCounts((c) => ({ ...c, albums: a.length })))
      .catch(() => {});
  }, [refreshKey]);

  // Hidden count — admin-only, so it waits on the auth result and refetches if
  // the permission arrives (or changes) without dragging the public counts along.
  useEffect(() => {
    if (!canShowHidden) return;
    getPersons({ hiddenOnly: true, limit: 1 })
      .then((p) => setCounts((c) => ({ ...c, hidden: p.total })))
      .catch(() => {});
  }, [refreshKey, canShowHidden]);

  const importFolder = async () => {
    try {
      const { path } = await pickFolder();
      if (path) {
        setScanPath(path);
        if (nav !== "people" && nav !== "similar" && nav !== "hidden") navigate("/people");
      }
    } catch {
      // Picker cancelled or unavailable — ignore.
    }
  };

  const reload = () => setRefreshKey((k) => k + 1);

  const peopleActive = nav === "people" || nav === "hidden";
  const showScanHeader = nav === "people" || nav === "similar" || nav === "hidden";

  return (
    <>
      <Analytics />
      <AppShell nav={nav} onNav={onNav} onImportFolder={showWorker ? importFolder : undefined} counts={counts}>
      {/* Default header/SEO. A per-person/-album <Helmet> overrides this while
          mounted; navigating back to a top view unmounts it, so this reasserts
          the default title. Keep in sync with index.html. */}
      <Helmet>
        <title>PhotoCluster</title>
        <meta property="og:title" content="PhotoCluster" />
        <meta name="twitter:title" content="PhotoCluster" />
      </Helmet>
      {showScanHeader && (
        <section className="p-space-lg lg:px-margin-lg lg:pt-space-xl border-b border-outline-variant/60 bg-[#111318]/70 backdrop-blur-md">
          {showScanBar && (
            <div className="hidden md:block">
              <ScanBar onClustered={reload} path={scanPath} onPathChange={setScanPath} />
            </div>
          )}

          {/* Segmented mode switch: People vs Similar */}
          <div className={`flex items-center justify-between ${showWorker ? "md:mt-space-lg md:border-t md:border-outline-variant/40 md:pt-space-md" : ""}`}>
            <div className="flex items-center gap-space-md">
              {peopleActive && (
                <>
                  <h1 className="text-headline-sm md:text-headline-md font-headline-md font-semibold text-on-surface tracking-tight">People</h1>
                  {counts.people != null && (
                    <span className="px-space-sm py-0.5 rounded-full bg-surface-container-high border border-outline-variant/40 text-on-surface-variant text-label-sm font-label-sm">
                      {counts.people} people
                    </span>
                  )}
                </>
              )}
              {nav === "similar" && (
                <>
                  <h1 className="text-headline-sm md:text-headline-md font-headline-md font-semibold text-on-surface tracking-tight">Similar</h1>
                  {counts.similar != null && (
                    <span className="px-space-sm py-0.5 rounded-full bg-surface-container-high border border-outline-variant/40 text-on-surface-variant text-label-sm font-label-sm">
                      {counts.similar} sets
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="hidden md:flex items-center gap-2 text-outline text-body-sm font-body-sm">
              <Icon name="auto_awesome" className="text-sm" />
              <span>Clustered by CLIP + InsightFace on-device</span>
            </div>
          </div>
        </section>
      )}

      {nav === "all" && showScanBar && (
        <section className="hidden md:block p-space-lg lg:px-margin-lg lg:pt-space-xl border-b border-outline-variant/60 bg-[#111318]/70 backdrop-blur-md">
          <ScanBar onClustered={reload} path={scanPath} onPathChange={setScanPath} />
        </section>
      )}

      <Routes>
        <Route path="/" element={<Navigate to="/all" replace />} />
        <Route
          path="/all"
          element={<AllPhotosGrid key={`all-${refreshKey}`} onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/people/*"
          element={<PeopleGrid key={`people-${refreshKey}`} routed onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/hidden"
          element={
            canShowHidden ? (
              <PeopleGrid key={`hidden-${refreshKey}`} routed hiddenOnly initialShowHidden onOpenPerson={openPerson} onOpenSimilar={openSimilar} />
            ) : (
              <Navigate to="/people" replace />
            )
          }
        />
        <Route
          path="/similar"
          element={<SimilarGrid key={`similar-${refreshKey}`} routed onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/similar/cluster/:clusterId"
          element={<SimilarGrid key={`similar-${refreshKey}`} routed onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/similar/photo/:photoId"
          element={<SimilarGrid key={`similar-${refreshKey}`} routed onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/albums"
          element={<AlbumsGrid key={`albums-${refreshKey}`} onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route
          path="/albums/:albumId"
          element={<AlbumsGrid key={`albums-${refreshKey}`} onOpenPerson={openPerson} onOpenSimilar={openSimilar} />}
        />
        <Route path="*" element={<Navigate to="/all" replace />} />
      </Routes>
    </AppShell>
    </>
  );
}
