import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

function evaluate(path, overrides) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (name) => overrides[name] ?? require(name),
    URL, performance, navigator: {},
    window: new EventTarget(), document: new EventTarget(),
  });
  return exports;
}

async function setup({ finalTrack = false, sleep = false } = {}) {
  // Use the real store actions; only browser storage and React hooks are stubbed.
  const db = { getBlob: async () => new Blob(["audio"]) };
  const { useLibrary, currentBook } = evaluate("../src/store/useLibrary.ts", {
    "zustand/middleware": {
      persist: (config) => config,
      createJSONStorage: () => undefined,
    },
    "@/lib/import": {}, "@/lib/chapters": {}, "@/lib/db": db,
  });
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
    load() { queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata"))); }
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
    "@/lib/chapters": {},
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
  return { audio, useLibrary, render, cleanup: () => cleanups.forEach((fn) => fn?.()) };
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
