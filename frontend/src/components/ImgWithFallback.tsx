import { useEffect, useRef, useState, type ReactNode } from "react";

interface Props {
  // Candidate URLs tried in order; the first that loads wins. On error the
  // next is tried, and when all fail we keep retrying the list (with backoff)
  // rather than giving up — a Drive thumbnail that 429s under a burst recovers
  // a moment later, so persistent retry fills the tile in instead of leaving a
  // permanent placeholder. The placeholder shows only until the first paint.
  sources: string[];
  alt: string;
  className?: string;
  placeholder: ReactNode;
  "data-testid"?: string;
}

export default function ImgWithFallback({
  sources,
  alt,
  className,
  placeholder,
  ...rest
}: Props) {
  const [idx, setIdx] = useState(0);
  // Retry cycle count. Google Drive rate-limits (HTTP 429) image loads under a
  // burst, which surfaces as onError. We back off and retry the whole candidate
  // list — indefinitely (capped delay) for Drive URLs — so the image appears as
  // soon as Drive lets it through, instead of sticking on the placeholder.
  const [retry, setRetry] = useState(0);
  // Whether the current <img> has painted. Until then we keep the placeholder
  // over it and the image transparent, so a slow Drive load shows a neutral
  // tile instead of the browser's broken-image glyph + alt (the full path).
  const [loaded, setLoaded] = useState(false);
  const timer = useRef<number | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  // Reset when the candidate list changes (new photo rendered into this slot).
  const key = sources.join("|");
  useEffect(() => {
    setIdx(0);
    setRetry(0);
    setLoaded(false);
  }, [key]);

  // Catch images that were already in the browser's memory cache: Chrome can
  // complete such a load *synchronously*, before React attaches onLoad, so the
  // event never fires and the tile would stay hidden (opacity 0) behind the
  // placeholder. After each commit, if the <img> is already complete with real
  // pixels, mark it loaded ourselves.
  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) setLoaded(true);
  });

  // Drop any pending retry timer on unmount.
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  if (sources.length === 0) {
    return <>{placeholder}</>;
  }

  const base = sources[idx];
  // Cache-bust on retry so the browser re-requests instead of replaying the
  // cached 429/error response.
  const src =
    retry > 0 ? `${base}${base.includes("?") ? "&" : "?"}retry=${retry}` : base;

  const onError = () => {
    setLoaded(false);
    if (idx < sources.length - 1) {
      setIdx((i) => i + 1); // try the next candidate
      return;
    }
    // All candidates failed this cycle. Back off and retry the whole list:
    // exponential up to 8s, then steady — never permanently give up, so a
    // throttled Drive thumbnail eventually loads once the 429 clears.
    const delay = Math.min(8000, 500 * 2 ** Math.min(retry, 4)) + Math.random() * 400;
    timer.current = window.setTimeout(() => {
      setRetry((r) => r + 1);
      setIdx(0);
    }, delay);
  };

  return (
    <span className="relative block w-full h-full">
      {/* Neutral tile shown over the slot until the image paints, so a slow
          Drive load never flashes the broken-image glyph or the alt text. The
          wrapper is relative so this anchors to the image box, not the card. */}
      {!loaded && <span className="absolute inset-0">{placeholder}</span>}
      <img
        className={className}
        src={src}
        alt={alt}
        ref={imgRef}
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={() => setLoaded(true)}
        onError={onError}
        {...rest}
        // Keep the image invisible (not just un-painted) until it loads, so the
        // broken-image glyph and alt text never show through while loading.
        style={{ opacity: loaded ? undefined : 0 }}
      />
    </span>
  );
}
