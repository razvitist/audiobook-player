import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Book } from "@/types";
import { parseImport } from "@/lib/import";
import { readDuration } from "@/lib/metadata";
import { isDuration } from "@/lib/progress";
import { buildChapters } from "@/lib/chapters";
import { putBlob, getBlob, deleteBlob } from "@/lib/db";

interface LibraryState {
  books: Book[];
  currentBookId: string | null;

  // Persisted player preferences.
  volume: number;
  playbackRate: number;
  muted: boolean;

  // Transient playback state (driven by the <audio> element).
  isPlaying: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  sleepTimerEndsAt: number | null;
  sleepAtChapterEnd: boolean;
  playbackError: string | null;

  // Import / library management.
  importFiles: (files: FileList | File[]) => Promise<number>;
  removeBook: (bookId: string) => Promise<void>;
  openBook: (bookId: string) => void;
  hydrate: () => Promise<void>;

  // Navigation within the current book.
  setTrackIndex: (index: number, start?: number) => void;
  nextTrack: () => void;
  prevTrack: () => void;

  // Progress + preferences.
  savePosition: (trackId: string, seconds: number) => void;
  setVolume: (v: number) => void;
  toggleMuted: () => void;
  setPlaybackRate: (r: number) => void;

  // Setters used by the audio engine.
  setPlaying: (playing: boolean) => void;
  setBuffering: (buffering: boolean) => void;
  setCurrentTime: (t: number) => void;
  setDuration: (d: number) => void;
  setTrackDuration: (trackId: string, d: number) => void;
  setPlaybackError: (message: string | null) => void;

  // Sleep timer.
  setSleepTimer: (minutesFromNow: number | null) => void;
  setSleepChapterEnd: (enabled: boolean) => void;
}

export const useLibrary = create<LibraryState>()(
  persist(
    (set, get) => ({
      books: [],
      currentBookId: null,
      volume: 1,
      playbackRate: 1,
      muted: false,
      isPlaying: false,
      isBuffering: false,
      currentTime: 0,
      duration: 0,
      sleepTimerEndsAt: null,
      sleepAtChapterEnd: false,
      playbackError: null,

      importFiles: async (files) => {
        const parsed = await parseImport(files);
        for (const { book, blobs, coverBlob } of parsed) {
          for (const [trackId, file] of blobs) {
            await putBlob(trackId, file);
          }
          if (coverBlob && book.coverKey) {
            await putBlob(book.coverKey, coverBlob);
            book.cover = URL.createObjectURL(coverBlob);
          }
        }
        const newBooks = parsed.map((p) => p.book);
        set((s) => ({ books: [...newBooks, ...s.books] }));
        // Auto-open the first freshly imported book if nothing is playing.
        if (!get().currentBookId && newBooks[0]) {
          get().openBook(newBooks[0].id);
        }
        void fillMissingDurations(newBooks);
        return newBooks.length;
      },

      removeBook: async (bookId) => {
        const book = get().books.find((b) => b.id === bookId);
        if (book) {
          for (const t of book.tracks) await deleteBlob(t.id);
          if (book.coverKey) await deleteBlob(book.coverKey);
          if (book.cover) URL.revokeObjectURL(book.cover);
        }
        set((s) => ({
          books: s.books.filter((b) => b.id !== bookId),
          currentBookId: s.currentBookId === bookId ? null : s.currentBookId,
          isPlaying: s.currentBookId === bookId ? false : s.isPlaying,
        }));
      },

      openBook: (bookId) => {
        const book = get().books.find((b) => b.id === bookId);
        if (!book || get().currentBookId === bookId) return;
        set({ currentBookId: bookId, ...resumeTime(book), playbackError: null });
      },

      hydrate: async () => {
        const active = currentBook(get());
        if (active) set(resumeTime(active));
        // 1) Backfill chapters for books persisted before chapter support.
        set((s) => ({
          books: s.books.map((b) =>
            b.chapters && b.chapters.length
              ? b
              : { ...b, chapters: buildChapters(b.tracks) },
          ),
        }));
        // 2) Rebuild cover object-URLs from IndexedDB after a reload.
        const updates: Record<string, string> = {};
        for (const book of get().books) {
          if (book.coverKey && !book.cover) {
            const blob = await getBlob(book.coverKey);
            if (blob) updates[book.id] = URL.createObjectURL(blob);
          }
        }
        if (Object.keys(updates).length) {
          set((s) => ({
            books: s.books.map((b) =>
              updates[b.id] ? { ...b, cover: updates[b.id] } : b,
            ),
          }));
        }
        await fillMissingDurations(get().books);
      },

      // Explicit chapter changes and automatic advances start at the chapter
      // boundary. Only opening a book should resume a previously visited file.
      setTrackIndex: (index, start = 0) => {
        const book = currentBook(get());
        const track = book?.tracks[index];
        if (!book || !track || index === book.currentTrackIndex) return;
        set((s) => ({
          books: s.books.map((b) =>
            b.id === book.id
              ? { ...b, currentTrackIndex: index, positions: { ...b.positions, [track.id]: start } }
              : b,
          ),
          currentTime: start,
          duration: track.duration ?? 0,
          playbackError: null,
        }));
      },

      nextTrack: () => {
        const book = currentBook(get());
        if (!book) return;
        if (book.currentTrackIndex < book.tracks.length - 1) {
          get().setTrackIndex(book.currentTrackIndex + 1);
        } else {
          set({ isPlaying: false });
        }
      },

      prevTrack: () => {
        const book = currentBook(get());
        if (!book) return;
        get().setTrackIndex(Math.max(0, book.currentTrackIndex - 1));
      },

      savePosition: (trackId, seconds) => {
        if (!Number.isFinite(seconds) || seconds < 0) return;
        // Cleanup may run after a different book is selected. Always write
        // to the owner of the outgoing file, never to the new selection.
        const owner = get().books.find((b) => b.tracks.some((t) => t.id === trackId));
        if (!owner || owner.positions[trackId] === seconds) return;
        set((s) => ({
          books: s.books.map((b) =>
            b.id === owner.id
              ? { ...b, positions: { ...b.positions, [trackId]: seconds } }
              : b,
          ),
        }));
      },

      setVolume: (v) => set({ volume: clamp(v, 0, 1), muted: v === 0 ? get().muted : false }),
      toggleMuted: () => set((s) => ({ muted: !s.muted })),
      setPlaybackRate: (r) => set({ playbackRate: r }),

      setPlaying: (playing) => set({ isPlaying: playing }),
      setBuffering: (buffering) => set({ isBuffering: buffering }),
      setCurrentTime: (t) => set({ currentTime: t }),
      setDuration: (d) => set({ duration: d }),
      setPlaybackError: (message) => set({ playbackError: message }),

      setTrackDuration: (trackId, d) => {
        if (!isDuration(d)) return;
        set((s) => ({
          books: s.books.map((b) => {
            const index = b.tracks.findIndex((t) => t.id === trackId);
            if (index < 0 || isDuration(b.tracks[index].duration)) return b;
            const tracks = b.tracks.slice();
            tracks[index] = { ...tracks[index], duration: d };
            return { ...b, tracks };
          }),
        }));
      },

      setSleepTimer: (minutesFromNow) =>
        set({
          sleepTimerEndsAt:
            minutesFromNow == null ? null : Date.now() + minutesFromNow * 60_000,
          sleepAtChapterEnd: false,
        }),

      setSleepChapterEnd: (enabled) =>
        set({ sleepAtChapterEnd: enabled, sleepTimerEndsAt: null }),
    }),
    {
      name: "audiobook-player:library",
      storage: createJSONStorage(() => localStorage),
      // Only persist metadata + preferences. Blobs live in IndexedDB, and the
      // runtime `cover` object-URLs / transient playback state are excluded.
      partialize: (s) => ({
        books: s.books.map(({ cover: _cover, ...rest }) => rest),
        currentBookId: s.currentBookId,
        volume: s.volume,
        playbackRate: s.playbackRate,
        muted: s.muted,
      }),
    },
  ),
);

// Scan one file at a time so large folders don't load every blob at once.
// Hydration can run twice in StrictMode, or overlap a fresh import.
const scanning = new Set<string>();
async function fillMissingDurations(books: Book[]) {
  for (const book of books) {
    if (book.tracks.length < 2 || scanning.has(book.id)) continue;
    scanning.add(book.id);
    try {
      for (const track of book.tracks) {
        if (isDuration(track.duration)) continue;
        if (!useLibrary.getState().books.some((b) => b.id === book.id)) break;
        try {
          const blob = await getBlob(track.id);
          const duration = blob && await readDuration(blob);
          if (isDuration(duration)) useLibrary.getState().setTrackDuration(track.id, duration);
        } catch {
          // A missing or unreadable file shouldn't prevent scanning later files.
        }
      }
    } finally {
      scanning.delete(book.id);
    }
  }
}

function resumeTime(book: Book) {
  const track = book.tracks[book.currentTrackIndex];
  return { currentTime: book.positions[track.id] ?? 0, duration: track.duration ?? 0 };
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

export function currentBook(s: LibraryState): Book | undefined {
  return s.books.find((b) => b.id === s.currentBookId);
}

export function useCurrentBook(): Book | undefined {
  return useLibrary((s) => s.books.find((b) => b.id === s.currentBookId));
}
