import { useCallback, useEffect, useRef, useState } from "react";

// Server-paged list with infinite scroll, extracted from the All-Photos grid so
// the person and cluster photo grids share one implementation. The caller gives
// a `fetchPage(limit, offset)` returning `{ total, items }`; the hook loads the
// first page, appends more as a sentinel scrolls into view, and exposes the
// state the grids need (items/total/loading/error/hasMore) plus the sentinel ref
// and a manual `loadMore` fallback.
//
// `fetchPage` MUST be a stable useCallback in the caller: the hook keys its reset
// (clear items, load offset 0 as a replace) on `fetchPage`'s identity, mirroring
// how AllPhotosGrid's effect keys on its `loadPage`. Whenever the caller's deps
// change it should produce a new `fetchPage`, which reloads from the top.
//
// `setItems`/`setTotal` are exposed so callers can do optimistic mutations
// (e.g. remove or hide a tile and decrement the total) without a refetch.
export function usePagedList<T>(
  fetchPage: (limit: number, offset: number) => Promise<{ total: number; items: T[] }>,
  pageSize = 200,
): {
  items: T[];
  total: number;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  sentinelRef: React.RefObject<HTMLDivElement>;
  loadMore: () => void;
  setItems: React.Dispatch<React.SetStateAction<T[]>>;
  setTotal: React.Dispatch<React.SetStateAction<number>>;
} {
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const loadPage = useCallback(
    (offset: number, replace: boolean) => {
      setLoading(true);
      fetchPage(pageSize, offset)
        .then((page) => {
          setTotal(page.total);
          setItems((prev) => (replace ? page.items : [...prev, ...page.items]));
          setError(null);
        })
        .catch((e) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setLoading(false));
    },
    [fetchPage, pageSize],
  );

  // Reset and reload from the top whenever the fetcher identity changes (the
  // caller rebuilds `fetchPage` when its scope — person/cluster/filters —
  // changes). Mirrors AllPhotosGrid's reset effect keyed on `loadPage`.
  useEffect(() => {
    setItems([]);
    loadPage(0, true);
  }, [loadPage]);

  const hasMore = items.length < total;

  // Infinite scroll: when the sentinel below the grid scrolls into view, fetch
  // the next page. The manual "Load more" button stays as a fallback.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadPage(items.length, false);
        }
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, items.length, loadPage]);

  const loadMore = useCallback(() => loadPage(items.length, false), [loadPage, items.length]);

  return {
    items,
    total,
    loading,
    error,
    hasMore,
    sentinelRef,
    loadMore,
    setItems,
    setTotal,
  };
}
