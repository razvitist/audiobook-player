import assert from "node:assert/strict";
import test from "node:test";
import { createLibrary, evaluate, progress } from "./helpers.mjs";

async function setup({ finalTrack = false, sleep = false } = {}) {
  // Use the real store actions; only browser storage and React hooks are stubbed.
  const db = { getBlob: async () => new Blob(["audio"]) };
  const { useLibrary, currentBook } = createLibrary(db);
  useLibrary.setState({
    currentBookId: "book",
    books: [{
      id: "book", title: "Folder book", positions: {}, chapters: [],
      tracks: [{ id: "first" }, { id: "second" }],
      currentTrackIndex: finalTrack ? 1 : 0,
    }],
  });

  class Audio extends EventTarget {
    currentTime = 0;
    duration = 10;
    paused = true;
    playCalls = 0;
    removeAttribute(name) { delete this[name]; }
    load() {
      this.paused = true;
      this.currentTime = 0;
      if (this.src) queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
    }
    async play() {
      this.playCalls++;
      this.paused = false;
      this.dispatchEvent(new Event("play"));
    }
    pause() {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  }
  const audio = new Audio();
  let effects = [];
  let cleanups = [];
  const storeHook = (selector) => selector(useLibrary.getState());
  storeHook.getState = useLibrary.getState;
  const { AudioProvider } = evaluate("../src/audio/AudioProvider.tsx", {
    react: {
      createContext: () => ({ Provider: "provider" }),
      useRef: () => ({ current: audio }),
      useEffect: (effect) => effects.push(effect),
      useCallback: (callback) => callback,
      useMemo: (factory) => factory(),
    },
    "@/store/useLibrary": { useLibrary: storeHook, currentBook },
    "@/lib/db": db,
    "@/lib/chapters": evaluate("../src/lib/chapters.ts"),
    "@/lib/progress": progress,
    "@/hooks/useWakeLock": { useWakeLock() {} },
  });
  async function render() {
    cleanups.forEach((cleanup) => cleanup?.());
    effects = [];
    AudioProvider({ children: null });
    cleanups = effects.map((effect) => effect());
    // Flush the IndexedDB read and the metadata event.
    await new Promise((resolve) => setImmediate(resolve));
  }
  await render();
  await audio.play();
  useLibrary.getState().setSleepChapterEnd(sleep);
  return { audio, useLibrary, render, db, cleanup: () => cleanups.forEach((fn) => fn?.()) };
}

test("a folder book plays the next file after pause then ended", async () => {
  const { audio, useLibrary, render, cleanup } = await setup();
  try {
    audio.pause(); // Native end-of-file event ordering.
    assert.equal(useLibrary.getState().isPlaying, false);
    audio.dispatchEvent(new Event("ended"));
    assert.equal(useLibrary.getState().books[0].currentTrackIndex, 1);
    await render();
    assert.equal(audio.playCalls, 2);
    assert.equal(audio.paused, false);
    assert.equal(useLibrary.getState().isPlaying, true);
  } finally { cleanup(); }
});

for (const [name, options] of [
  ["the last file stops playback", { finalTrack: true }],
  ["end-of-chapter sleep stops without advancing", { sleep: true }],
]) {
  test(name, async () => {
    const { audio, useLibrary, cleanup } = await setup(options);
    try {
      audio.pause();
      audio.dispatchEvent(new Event("ended"));
      const state = useLibrary.getState();
      assert.equal(state.books[0].currentTrackIndex, options.finalTrack ? 1 : 0);
      assert.equal(state.isPlaying, false);
      assert.equal(state.sleepAtChapterEnd, false);
      assert.equal(audio.playCalls, 1);
    } finally { cleanup(); }
  });
}

function addOtherBook(useLibrary) {
  useLibrary.setState(({ books }) => ({
    books: [...books, {
      id: "other", title: "Other", positions: { third: 3 }, chapters: [],
      tracks: [{ id: "third", duration: 10 }], currentTrackIndex: 0,
    }],
  }));
}

test("switching books saves the outgoing file even before a periodic save", async () => {
  const { audio, useLibrary, render, cleanup } = await setup({ finalTrack: true });
  try {
    addOtherBook(useLibrary);
    audio.currentTime = 7.25;
    useLibrary.getState().openBook("other");
    assert.equal(useLibrary.getState().currentTime, 3);
    await render();
    assert.equal(audio.currentTime, 3);
    assert.equal(audio.paused, false);
    assert.equal(useLibrary.getState().books[0].positions.second, 7.25);
    assert.equal(useLibrary.getState().books[1].positions.second, undefined);
    audio.currentTime = 5;
    audio.pause();
    assert.equal(useLibrary.getState().books[1].positions.third, 5);
    audio.currentTime = 6;
    audio.dispatchEvent(new Event("seeked"));
    assert.equal(useLibrary.getState().books[1].positions.third, 6);
    useLibrary.getState().openBook("book");
    assert.equal(useLibrary.getState().currentTime, 7.25);
    await render();
    assert.equal(audio.currentTime, 7.25);
    assert.equal(audio.paused, true);
    assert.equal(useLibrary.getState().books[0].currentTrackIndex, 1);
  } finally { cleanup(); }
});

test("autoplay starts previously visited files at zero and keeps the selected speed", async () => {
  const { audio, useLibrary, render, cleanup } = await setup();
  try {
    useLibrary.getState().setPlaybackRate(1.5);
    useLibrary.getState().savePosition("second", 8);
    audio.currentTime = 10;
    audio.pause();
    audio.dispatchEvent(new Event("ended"));
    await render();
    assert.equal(audio.currentTime, 0);
    assert.equal(audio.playbackRate, 1.5);
    assert.equal(audio.paused, false);
    assert.equal(useLibrary.getState().books[0].positions.second, 0);
  } finally { cleanup(); }
});

test("sleep stops at an embedded chapter boundary crossed between ticks", async () => {
  const { audio, useLibrary, cleanup } = await setup({ sleep: true });
  try {
    useLibrary.setState(({ books }) => ({
      books: [{ ...books[0], chapters: [
        { start: 0, trackIndex: 0 }, { start: 5, trackIndex: 0 },
      ] }],
      currentTime: 4.8,
    }));
    audio.currentTime = 5.2;
    audio.dispatchEvent(new Event("timeupdate"));
    assert.equal(audio.paused, true);
    assert.equal(audio.currentTime, 5);
    assert.equal(useLibrary.getState().sleepAtChapterEnd, false);
  } finally { cleanup(); }
});

test("a late file load cannot overwrite another book's resume position", async () => {
  const { audio, useLibrary, render, db, cleanup } = await setup();
  try {
    addOtherBook(useLibrary);
    audio.currentTime = 4.5;
    let resolveOther;
    const pending = new Promise((resolve) => { resolveOther = resolve; });
    db.getBlob = async (id) => id === "third" ? pending : new Blob(["audio"]);
    useLibrary.getState().openBook("other");
    await render();
    useLibrary.getState().openBook("book");
    await render();
    const src = audio.src;
    resolveOther(new Blob(["late"]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(audio.src, src);
    assert.equal(audio.currentTime, 4.5);
    assert.equal(useLibrary.getState().books[1].positions.third, 3);
  } finally { cleanup(); }
});

test("a missing file stops the old audio and leaves saved progress intact", async () => {
  const { audio, useLibrary, render, db, cleanup } = await setup();
  try {
    addOtherBook(useLibrary);
    db.getBlob = async () => undefined;
    useLibrary.getState().openBook("other");
    await render();
    const st = useLibrary.getState();
    assert.equal(audio.src, undefined);
    assert.equal(st.isPlaying, false);
    assert.equal(st.isBuffering, false);
    assert.ok(st.playbackError);
    assert.equal(st.books[1].positions.third, 3);
  } finally { cleanup(); }
});
