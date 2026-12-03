import { useEffect, useRef, useState, type ReactNode } from "react";

// How many times to retry the whole source list after every candidate has
// failed, before giving up and showing the placeholder.
const MAX_RETRIES = 4;

interface Props {
  // Candidate URLs tried in order; the first that loads wins. On error the
  // next is tried, and when all fail the placeholder is shown instead. This
  // makes a failed/reset image (e.g. a dropped connection under a burst of
  // concurrent requests) degrade gracefully instead of showing a broken icon.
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
  // burst, which surfaces as onError. Rather than fall straight to the
  // placeholder, back off and retry the whole candidate list a few times — the
  // 429 clears within a second or two, so the image eventually appears.
  const [retry, setRetry] = useState(0);
  const [dead, setDead] = useState(false);
  // Whether the current <img> has painted. Until then we keep the placeholder
  // over it and the image transparent, so a slow Drive load shows a neutral
  // tile instead of the browser's broken-image glyph + alt (the full path).
  const [loaded, setLoaded] = useState(false);
  const timer = useRef<number | null>(null);

  // Reset when the candidate list changes (new photo rendered into this slot).
  const key = sources.join("|");
  useEffect(() => {
    setIdx(0);
    setRetry(0);
    setDead(false);
    setLoaded(false);
  }, [key]);

  // Drop any pending retry timer on unmount.
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  if (sources.length === 0 || dead) {
    return <>{placeholder}</>;
  }

  const base = sources[idx];
  // Cache-bust on retry so the browser re-requests instead of replaying the
  // cached 429/error response.
  const src =
    retry > 0 ? `${base}${base.includes("?") ? "&" : "?"}retry=${retry}` : base;

  // The backoff-retry only makes sense for Google Drive URLs, which 429 under a
  // burst and recover a second later. A failing same-origin /api URL is a hard
  // 404 (missing/hidden) that will never succeed, so retrying it just spins —
  // go straight to the placeholder instead.
  const hasDriveSource = sources.some((s) => /googleusercontent\.com|drive\.google\.com/.test(s));

  const onError = () => {
    setLoaded(false);
    if (idx < sources.length - 1) {
      setIdx((i) => i + 1); // try the next candidate (e.g. local/thumb fallback)
      return;
    }
    if (hasDriveSource && retry < MAX_RETRIES) {
      // Exponential backoff with jitter: 0.5s, 1s, 2s, 4s (+ up to 0.4s).
      const delay = Math.min(8000, 500 * 2 ** retry) + Math.random() * 400;
      timer.current = window.setTimeout(() => {
        setRetry((r) => r + 1);
        setIdx(0);
      }, delay);
    } else {
      setDead(true);
    }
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
