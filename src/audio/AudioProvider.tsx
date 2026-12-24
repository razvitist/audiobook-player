import * as React from "react";
import { useLibrary, currentBook } from "@/store/useLibrary";
import { isDuration } from "@/lib/progress";
import { getBlob } from "@/lib/db";
import { currentChapterIndex } from "@/lib/chapters";
import { useWakeLock } from "@/hooks/useWakeLock";

interface AudioController {
  audioRef: React.RefObject<HTMLAudioElement>;
  togglePlay: () => void;
  play: () => void;
  pause: () => void;
  /** Seek to an absolute time (seconds) in the current track. */
  seekTo: (seconds: number) => void;
  /** Skip relative to the current position (seconds, may be negative). */
  skip: (delta: number) => void;
  /** Chapter navigation (works across files and within an .m4b). */
  nextChapter: () => void;
  prevChapter: () => void;
  goToChapter: (index: number) => void;
}

const AudioContext = React.createContext<AudioController | null>(null);

// eslint-disable-next-line react-refresh/only-export-components
export function useAudio(): AudioController {
  const ctx = React.useContext(AudioContext);
  if (!ctx) throw new Error("useAudio must be used within <AudioProvider>");
  return ctx;
}

function playAudio(audio: HTMLAudioElement) {
  const src = audio.src;
  void audio.play().catch(() => {
    if (audio.src !== src || !audio.paused) return;
    const st = useLibrary.getState();
    st.setPlaying(false);
    st.setBuffering(false);
  });
}

export function AudioProvider({ children }: { children: React.ReactNode }) {
  const audioRef = React.useRef<HTMLAudioElement>(null);

  // Select the id of the track that should currently be loaded. Changing book
  // or track re-runs the load effect below.
  const activeTrackId = useLibrary((s) => {
    const b = currentBook(s);
    return b?.tracks[b.currentTrackIndex]?.id ?? null;
  });

  const volume = useLibrary((s) => s.volume);
  const muted = useLibrary((s) => s.muted);
  const playbackRate = useLibrary((s) => s.playbackRate);

  // Keep the screen awake while audio is playing.
  const isPlaying = useLibrary((s) => s.isPlaying);
  useWakeLock(isPlaying);

  // Each source owns its listeners and its last save. In particular, load()
  // can emit timeupdate at zero before the new resume position is applied.
  React.useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !activeTrackId) return;

    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    let loaded = false;
    let lastSave = 0;
    const selected = () => {
      const book = currentBook(useLibrary.getState());
      return !signal.aborted && book?.tracks[book.currentTrackIndex]?.id === activeTrackId;
    };
    const save = () => {
      if (!loaded) return;
      useLibrary.getState().savePosition(activeTrackId, audio.currentTime);
      lastSave = performance.now();
    };
    const fail = () => {
      if (!selected()) return;
      const st = useLibrary.getState();
      st.setPlaying(false);
      st.setBuffering(false);
      st.setPlaybackError("This audio file is missing or can’t be played. Try importing it again.");
    };
    const onDuration = () => {
      if (!selected() || !isDuration(audio.duration)) return;
      const st = useLibrary.getState();
      st.setDuration(audio.duration);
      st.setTrackDuration(activeTrackId, audio.duration);
    };
    const onLoaded = () => {
      if (!selected()) return;
      const st = useLibrary.getState();
      const saved = currentBook(st)?.positions[activeTrackId] ?? 0;
      if (saved > 0) audio.currentTime = Math.min(saved, audio.duration || Infinity);
      audio.playbackRate = st.playbackRate;
      loaded = true;
      st.setCurrentTime(audio.currentTime);
      onDuration();
      st.setBuffering(false);
      if (st.isPlaying) playAudio(audio);
    };
    const onTime = () => {
      if (!loaded || !selected()) return;
      const st = useLibrary.getState();
      const t = audio.currentTime;
      const book = currentBook(st);
      if (st.sleepAtChapterEnd && book && !audio.seeking) {
        // Check the previous playhead so a tick crossing a marker can't skip it.
        const idx = currentChapterIndex(book, book.currentTrackIndex, st.currentTime);
        const chapter = book.chapters[idx];
        const next = book.chapters[idx + 1];
        const end = chapter?.end ?? (next?.trackIndex === book.currentTrackIndex ? next.start : undefined);
        if (end != null && t >= end && end < audio.duration) {
          st.setSleepChapterEnd(false);
          audio.pause();
          audio.currentTime = end;
        }
      }
      st.setCurrentTime(audio.currentTime);
      if (performance.now() - lastSave >= 4000) save();
    };
    const onEnded = () => {
      if (!loaded || !selected()) return;
      save();
      const st = useLibrary.getState();
      if (st.sleepAtChapterEnd) {
        st.setSleepChapterEnd(false);
        st.setPlaying(false);
        return;
      }
      // Browsers fire pause before ended. Carry playback into the next file.
      st.setPlaying(true);
      st.nextTrack();
    };

    const load = async () => {
      const st = useLibrary.getState();
      st.setBuffering(true);
      st.setPlaybackError(null);
      const blob = await getBlob(activeTrackId);
      if (!selected()) return;
      if (!blob) return fail();
      objectUrl = URL.createObjectURL(blob);
      audio.addEventListener("loadedmetadata", onLoaded, { signal, once: true });
      audio.addEventListener("durationchange", onDuration, { signal });
      audio.addEventListener("timeupdate", onTime, { signal });
      audio.addEventListener("seeked", () => {
        if (!loaded || !selected()) return;
        st.setCurrentTime(audio.currentTime);
        save();
      }, { signal });
      audio.addEventListener("ended", onEnded, { signal });
      audio.addEventListener("error", fail, { signal });
      audio.addEventListener("play", () => {
        if (loaded && selected()) st.setPlaying(true);
      }, { signal });
      audio.addEventListener("pause", () => {
        if (!loaded || !selected()) return;
        save();
        st.setPlaying(false);
      }, { signal });
      audio.addEventListener("waiting", () => st.setBuffering(true), { signal });
      audio.addEventListener("playing", () => st.setBuffering(false), { signal });
      audio.addEventListener("canplay", () => st.setBuffering(false), { signal });
      window.addEventListener("pagehide", save, { signal });
      window.addEventListener("beforeunload", save, { signal });
      document.addEventListener("visibilitychange", save, { signal });
      audio.src = objectUrl;
      audio.load();
    };
    void load().catch(fail);

    return () => {
      controller.abort();
      save();
      if (objectUrl) {
        audio.removeAttribute("src");
        audio.load();
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [activeTrackId]);

  // --- Keep element properties in sync with persisted preferences. ---
  React.useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);
  React.useEffect(() => {
    if (audioRef.current) audioRef.current.muted = muted;
  }, [muted]);
  React.useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.defaultPlaybackRate = playbackRate;
    audio.playbackRate = playbackRate;
  }, [playbackRate]);

  // --- Sleep timer: pause when the deadline passes. ---
  const sleepTimerEndsAt = useLibrary((s) => s.sleepTimerEndsAt);
  React.useEffect(() => {
    if (!sleepTimerEndsAt) return;
    const id = window.setInterval(() => {
      if (Date.now() >= sleepTimerEndsAt) {
        audioRef.current?.pause();
        useLibrary.getState().setPlaying(false);
        useLibrary.getState().setSleepTimer(null);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [sleepTimerEndsAt]);

  // --- Chapter navigation helpers (stable). ---
  const seekToChapter = React.useCallback((index: number, autoplay: boolean) => {
    const st = useLibrary.getState();
    const book = currentBook(st);
    const ch = book?.chapters[index];
    if (!book || !ch) return;
    if (ch.trackIndex === book.currentTrackIndex) {
      const audio = audioRef.current;
      if (audio) {
        audio.currentTime = ch.start;
        st.setCurrentTime(ch.start);
        st.savePosition(book.tracks[ch.trackIndex].id, ch.start);
        if (autoplay) playAudio(audio);
      }
    } else {
      if (autoplay) st.setPlaying(true);
      st.setTrackIndex(ch.trackIndex, ch.start);
    }
  }, []);

  const currentIdx = React.useCallback(() => {
    const st = useLibrary.getState();
    const book = currentBook(st);
    if (!book) return { book: null as typeof book | null, idx: 0 };
    const t = audioRef.current?.currentTime ?? st.currentTime;
    return { book, idx: currentChapterIndex(book, book.currentTrackIndex, t) };
  }, []);

  const nextChapter = React.useCallback(() => {
    const { book, idx } = currentIdx();
    if (!book) return;
    if (idx < book.chapters.length - 1) {
      seekToChapter(idx + 1, !audioRef.current?.paused);
    }
  }, [currentIdx, seekToChapter]);

  const prevChapter = React.useCallback(() => {
    const { book, idx } = currentIdx();
    if (!book) return;
    const ch = book.chapters[idx];
    const audio = audioRef.current;
    const t = audio?.currentTime ?? 0;
    // More than 2s in: restart the current chapter; otherwise go back one.
    if (ch && t - ch.start > 2) {
      seekToChapter(idx, !audio?.paused);
    } else if (idx > 0) {
      seekToChapter(idx - 1, !audio?.paused);
    } else {
      seekToChapter(0, !audio?.paused);
    }
  }, [currentIdx, seekToChapter]);

  const goToChapter = React.useCallback(
    (index: number) => seekToChapter(index, true),
    [seekToChapter],
  );

  // --- Media Session: OS media keys / lock-screen controls. ---
  const bookTitle = useLibrary((s) => currentBook(s)?.title);
  const bookAuthor = useLibrary((s) => currentBook(s)?.author);
  const cover = useLibrary((s) => currentBook(s)?.cover);
  React.useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    if (!bookTitle) {
      navigator.mediaSession.metadata = null;
      return;
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: bookTitle,
      artist: bookAuthor || "Audiobook",
      album: bookTitle,
      artwork: cover ? [{ src: cover, sizes: "512x512" }] : [],
    });
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => audioRef.current && playAudio(audioRef.current));
    ms.setActionHandler("pause", () => audioRef.current?.pause());
    ms.setActionHandler("seekbackward", () => {
      if (audioRef.current) audioRef.current.currentTime -= 15;
    });
    ms.setActionHandler("seekforward", () => {
      if (audioRef.current) audioRef.current.currentTime += 30;
    });
    ms.setActionHandler("previoustrack", prevChapter);
    ms.setActionHandler("nexttrack", nextChapter);
  }, [bookTitle, bookAuthor, cover, prevChapter, nextChapter]);

  const controller = React.useMemo<AudioController>(
    () => ({
      audioRef,
      play: () => audioRef.current && playAudio(audioRef.current),
      pause: () => audioRef.current?.pause(),
      togglePlay: () => {
        const audio = audioRef.current;
        if (!audio || !audio.src) return;
        if (audio.paused) playAudio(audio);
        else audio.pause();
      },
      seekTo: (seconds) => {
        const audio = audioRef.current;
        if (!audio) return;
        audio.currentTime = Math.max(0, Math.min(seconds, audio.duration || seconds));
        useLibrary.getState().setCurrentTime(audio.currentTime);
      },
      skip: (delta) => {
        const audio = audioRef.current;
        if (!audio) return;
        audio.currentTime = Math.max(
          0,
          Math.min(audio.currentTime + delta, audio.duration || Infinity),
        );
        useLibrary.getState().setCurrentTime(audio.currentTime);
      },
      nextChapter,
      prevChapter,
      goToChapter,
    }),
    [nextChapter, prevChapter, goToChapter],
  );

  return (
    <AudioContext.Provider value={controller}>
      {children}
      {/* The single <audio> element that powers the whole player. */}
      <audio ref={audioRef} preload="metadata" />
    </AudioContext.Provider>
  );
}
