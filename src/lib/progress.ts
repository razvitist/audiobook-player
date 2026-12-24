import type { Book } from "@/types";

export function isDuration(value: number | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

/** Use the live playhead in the player, or the saved position in the library. */
export function bookProgress(book: Book, currentTime?: number) {
  const { tracks, currentTrackIndex: index } = book;
  const current = tracks[index];
  const position = Math.max(0, currentTime ?? book.positions[current?.id] ?? 0);
  let total = 0;
  let elapsed = 0;
  for (const [i, track] of tracks.entries()) {
    if (!isDuration(track.duration)) {
      // A partial sum is never a book length. Estimate progress by file count.
      const within = isDuration(current?.duration) ? Math.min(1, position / current.duration) : 0;
      return { fraction: (index + within) / tracks.length, total: 0, elapsed: 0 };
    }
    total += track.duration;
    if (i < index) elapsed += track.duration;
    if (i === index) elapsed += Math.min(position, track.duration);
  }
  return { fraction: total ? elapsed / total : 0, total, elapsed };
}
