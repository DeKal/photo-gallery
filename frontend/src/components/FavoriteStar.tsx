import Icon from "./Icon";

// A small filled star badge pinned to the top-left of a photo thumbnail,
// shown only when the photo is starred. Decorative + non-interactive (the tile
// itself handles clicks), so it never swallows taps. Shared by every photo grid
// so the favorite marker looks identical across All Photos, People and Similar.
export default function FavoriteStar({ show }: { show?: boolean | null }) {
  if (!show) return null;
  return (
    <div
      className="absolute top-1.5 left-1.5 z-20 pointer-events-none w-8 h-8 rounded-full bg-black/55 backdrop-blur-sm flex items-center justify-center shadow-md ring-1 ring-white/10"
      title="Favorite"
      aria-label="Favorite"
    >
      <Icon name="star" className="text-[20px] text-amber-400" style={{ fontVariationSettings: "'FILL' 1" }} />
    </div>
  );
}
