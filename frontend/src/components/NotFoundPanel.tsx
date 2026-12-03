import Icon from "./Icon";

// Large, centered "not found" state shown when a deep-linked photo can't be
// loaded (missing, or hidden from a non-admin). Shared by the lightbox and the
// grids' standalone deep-link path so the message looks the same everywhere.
export default function NotFoundPanel({
  title = "Photo not found",
  hint = "It may have been removed, or you don't have access to it.",
  actionLabel = "Back to library",
  onAction,
}: {
  title?: string;
  hint?: string;
  actionLabel?: string;
  onAction: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-space-lg text-center px-8 py-10 max-w-md rounded-3xl bg-surface-container/95 border border-outline-variant/50 shadow-2xl shadow-black/40 backdrop-blur-xl">
      <div className="flex items-center justify-center w-24 h-24 rounded-full bg-surface-container-high border border-outline-variant/50">
        <Icon name="broken_image" className="text-[56px] text-outline" />
      </div>
      <div className="flex flex-col gap-space-xs">
        <h2 className="text-headline-lg font-headline-lg font-semibold text-on-surface">{title}</h2>
        <p className="text-body-lg font-body-lg text-on-surface-variant">{hint}</p>
      </div>
      <button
        onClick={onAction}
        className="h-11 px-6 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-600 hover:opacity-90 text-white text-label-lg font-label-lg shadow-lg shadow-indigo-500/25 active:scale-[0.98] transition-all"
      >
        {actionLabel}
      </button>
    </div>
  );
}
