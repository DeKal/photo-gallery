import { useEffect, useRef, useState } from "react";

// Progressive rendering for large in-memory lists. Renders `step` items, then
// grows by `step` each time a sentinel near the end scrolls into view. Keeps the
// DOM small so the browser doesn't evict/reload offscreen <img>s in a huge grid
// (a 700+ tile grid otherwise thrashes: tiles blank out and re-fetch on scroll).
//
// Returns the current visible count and a ref to attach to a sentinel element
// placed just after the rendered items. `total` resets the count when the list
// identity changes (e.g. navigating to another person).
export function useIncremental(
  total: number,
  step = 60,
): { count: number; sentinelRef: (el: HTMLElement | null) => void } {
  const [count, setCount] = useState(step);
  const nodeRef = useRef<HTMLElement | null>(null);
  const obsRef = useRef<IntersectionObserver | null>(null);

  // Reset when the underlying list changes size/identity.
  useEffect(() => {
    setCount(step);
  }, [total, step]);

  // Observe the sentinel; each time it appears, reveal another page. Guarded by
  // the functional update so we never exceed `total`.
  const sentinelRef = (el: HTMLElement | null) => {
    nodeRef.current = el;
    if (obsRef.current) {
      obsRef.current.disconnect();
      obsRef.current = null;
    }
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setCount((c) => Math.min(total, c + step));
        }
      },
      // Grow a bit before the sentinel is actually on-screen for a seamless feel.
      { rootMargin: "800px 0px" },
    );
    obs.observe(el);
    obsRef.current = obs;
  };

  useEffect(() => () => obsRef.current?.disconnect(), []);

  return { count, sentinelRef };
}
