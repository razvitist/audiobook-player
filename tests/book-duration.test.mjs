import assert from "node:assert/strict";
import test from "node:test";
import { createLibrary, progress } from "./helpers.mjs";

function bookWithDurations(...durations) {
  return {
    id: "book",
    tracks: durations.map((duration, i) => ({ id: String(i), duration })),
    chapters: [{}],
    currentTrackIndex: 1,
    positions: { "0": 0, "1": 15, "2": 20 },
  };
}

test("book time counts previous files once and uses only the current position", () => {
  const book = bookWithDurations(3600.5, 60, 39.5);
  const saved = progress.bookProgress(book);
  assert.equal(saved.total, 3700);
  assert.equal(saved.elapsed, 3615.5);
  assert.equal(saved.fraction, 3615.5 / 3700);
  assert.equal(progress.bookProgress(book, 0).elapsed, 3600.5);
  assert.equal(progress.bookProgress(book, 35).elapsed, 3635.5);
});

test("unknown or invalid durations never produce a partial total", () => {
  for (const missing of [undefined, null, NaN, Infinity, 0, -1]) {
    const book = bookWithDurations(30, 60, missing);
    const { total, fraction } = progress.bookProgress(book);
    assert.equal(total, 0);
    assert.equal(fraction, 1.25 / 3);
  }
});

test("rehydration measures only missing files and preserves resume state", async () => {
  const reads = [];
  const { useLibrary } = createLibrary({
    getBlob: async (id) => { reads.push(id); return { seconds: 90 }; },
  }, { "@/lib/metadata": { readDuration: async (blob) => blob.seconds } });
  const book = bookWithDurations(30, 60, undefined);
  useLibrary.setState({ books: [book], currentBookId: book.id });
  await useLibrary.getState().hydrate();
  await useLibrary.getState().hydrate();
  const restored = useLibrary.getState().books[0];
  assert.deepEqual(reads, ["2"]);
  assert.equal(progress.bookProgress(restored).total, 180);
  assert.equal(progress.bookProgress(restored).elapsed, 45);
  assert.equal(restored.positions, book.positions);
});

test("imports inspect unplayed files even if an earlier file cannot be read", async () => {
  const book = bookWithDurations(undefined, undefined, undefined);
  const blobs = new Map([["0", 25], ["1", 50], ["2", 75]]);
  const { useLibrary } = createLibrary({
    putBlob: async () => {},
    getBlob: async (id) => blobs.get(id),
  }, {
    "@/lib/import": { parseImport: async () => [{ book, blobs }] },
    "@/lib/metadata": { readDuration: async (seconds) => {
      if (seconds === 50) throw new Error("Unreadable");
      return seconds;
    } },
  });
  await useLibrary.getState().importFiles([]);
  await new Promise((resolve) => setImmediate(resolve));
  const scanned = useLibrary.getState().books[0];
  assert.equal(scanned.tracks[0].duration, 25);
  assert.equal(scanned.tracks[2].duration, 75);
  assert.equal(progress.bookProgress(scanned).total, 0);
  useLibrary.getState().setTrackDuration("1", 50);
  assert.equal(progress.bookProgress(useLibrary.getState().books[0]).total, 150);
});
