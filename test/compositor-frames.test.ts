import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ANCHOR_MARK,
  FLAG_COMPOSITOR_ANIMATION,
  FLAG_MAIN_ANIMATION,
  OTHER_STATE,
  TraceLineFilter,
  frameOutcome,
  type CompositorFrames,
} from "../src/trace/compositor-frames.js";
import { parseConfig } from "../src/config/load.js";
import { aggregateRuns } from "../src/analysis/aggregate.js";
import { buildCsv } from "../src/output/csv.js";
import type { RunRecord } from "../src/types/record.js";

const RENDERER = 200;
const OTHER = 300;

/** Trace clock in microseconds; the page clock sits 1 000 000 µs behind it. */
const OFFSET_US = 1_000_000;

function anchor(pageMs: number, pid = RENDERER): object {
  return { name: ANCHOR_MARK, cat: "blink.user_timing", ph: "R", pid, tid: 1, ts: pageMs * 1000 + OFFSET_US };
}

function reporter(
  ph: "b" | "e",
  pageMs: number,
  id: string,
  options: {
    pid?: number;
    state?: string;
    frameType?: string;
    sequence?: number;
    compositor?: boolean;
    main?: boolean;
  } = {},
): object {
  return {
    name: "PipelineReporter",
    cat: "benchmark",
    ph,
    pid: options.pid ?? RENDERER,
    tid: 2,
    ts: pageMs * 1000 + OFFSET_US,
    id2: { local: id },
    args:
      ph === "b"
        ? {
            frame_reporter: {
              state: options.state ?? "STATE_PRESENTED_ALL",
              frame_type: options.frameType ?? "REGULAR",
              frame_source: 1,
              // One frame per 16.667 ms of page time unless a test pairs twins.
              frame_sequence: options.sequence ?? Math.round(pageMs / 16.667),
              has_compositor_animation: options.compositor ?? false,
              has_main_animation: options.main ?? true,
            },
          }
        : {},
  };
}

/** Lays events out the way Chrome's JSON writer does: one per line, comma after each. */
function traceText(events: object[]): string {
  return `{"traceEvents":[\n${events.map((event) => JSON.stringify(event)).join(",\n")}\n]}\n`;
}

function filterOf(events: object[], chunkSize = Infinity): TraceLineFilter {
  const filter = new TraceLineFilter();
  const text = traceText(events);
  for (let index = 0; index < text.length; index += Math.min(chunkSize, text.length)) {
    filter.push(text.slice(index, index + chunkSize));
  }
  filter.end();
  return filter;
}

test("frames are put on the page clock through the anchor", () => {
  const extracted = filterOf([
    anchor(100),
    reporter("b", 116.667, "0x1"),
    reporter("e", 150, "0x1"),
  ]).extract(100);
  assert.ok(extracted);
  assert.equal(extracted.clockOffsetMs, OFFSET_US / 1000);
  assert.deepEqual(extracted.frames.begin, [116.667]);
  assert.deepEqual(extracted.frames.movedAfterMs, [33.333]);
});

test("only the anchor's renderer counts, and only from the anchor on", () => {
  const extracted = filterOf([
    reporter("b", 90, "0x1"),
    anchor(100),
    reporter("b", 110, "0x2"),
    reporter("b", 111, "0x3", { pid: OTHER }),
  ]).extract(100);
  assert.deepEqual(extracted?.frames.begin, [110]);
  assert.equal(extracted?.rendererPid, RENDERER);
});

test("an end pairs with the earliest open begin of the same id", () => {
  // Chrome reuses reporter ids; pairing by id alone gave every frame the
  // latest end and latencies of seconds.
  const extracted = filterOf([
    anchor(0),
    reporter("b", 10, "0xa", { sequence: 1 }),
    reporter("b", 20, "0xa", { sequence: 2 }),
    reporter("e", 40, "0xa"),
    reporter("e", 50, "0xa"),
    reporter("b", 60, "0xa", { sequence: 3 }),
  ]).extract(0);
  assert.deepEqual(extracted?.frames.movedAfterMs, [30, 30, null]);
});

test("a forked twin is merged into its frame, each with its own state and flags", () => {
  // The regular reporter waits for the main thread and ends with no update;
  // the forked one carries the compositor's update and presents first. This
  // is what css-keyframes produced in 38 of 239 frames.
  const extracted = filterOf([
    anchor(0),
    reporter("b", 10, "0x1", { sequence: 7, state: "STATE_NO_UPDATE_DESIRED", main: false }),
    reporter("b", 10, "0x2", { sequence: 7, state: "STATE_PRESENTED_ALL", frameType: "FORKED", compositor: true, main: false }),
    reporter("e", 40, "0x2"),
    reporter("e", 60, "0x1"),
  ]).extract(0);
  assert.ok(extracted);
  const { frames } = extracted;
  assert.deepEqual(frames.sequence, [7]);
  assert.equal(frames.regular, "N");
  assert.equal(frames.forked, "A");
  assert.equal(frames.regularFlags, "0");
  assert.equal(frames.forkedFlags, String(FLAG_COMPOSITOR_ANIMATION));
  assert.deepEqual(frames.movedAfterMs, [30]);
  assert.equal(frameOutcome(frames, 0), "moved");
  assert.equal(extracted.extraReporters, 0);
});

test("latency is taken from the earliest presentation that moved the picture", () => {
  // The forked reporter presents first, but only a partial update without a
  // compositor animation: the picture did not move until the regular one.
  const extracted = filterOf([
    anchor(0),
    reporter("b", 10, "0x1", { sequence: 1, state: "STATE_PRESENTED_ALL" }),
    reporter("b", 10, "0x2", { sequence: 1, state: "STATE_PRESENTED_PARTIAL", frameType: "FORKED" }),
    reporter("e", 30, "0x2"),
    reporter("e", 80, "0x1"),
  ]).extract(0);
  assert.deepEqual(extracted?.frames.movedAfterMs, [70]);
});

test("a third reporter for one frame is counted rather than merged", () => {
  const extracted = filterOf([
    anchor(0),
    reporter("b", 10, "0x1", { sequence: 1 }),
    reporter("b", 10, "0x2", { sequence: 1 }),
  ]).extract(0);
  assert.equal(extracted?.extraReporters, 1);
  assert.equal(extracted?.frames.sequence.length, 1);
});

test("an unknown state is coded and named, not lost", () => {
  const extracted = filterOf([anchor(0), reporter("b", 10, "0x1", { state: "STATE_SOMETHING_NEW" })]).extract(0);
  assert.equal(extracted?.frames.regular, OTHER_STATE);
  assert.deepEqual(extracted?.frames.otherStates, ["STATE_SOMETHING_NEW"]);
});

function oneFrame(regular: string, forked: string, regularFlags = 0, forkedFlags = 0): CompositorFrames {
  return {
    sequence: [1],
    begin: [0],
    movedAfterMs: [null],
    regular,
    forked,
    regularFlags: String(regularFlags),
    forkedFlags: String(forkedFlags),
    otherStates: [],
  };
}

test("outcome: moved needs a whole update or a partial one that advanced a compositor animation", () => {
  const C = FLAG_COMPOSITOR_ANIMATION;
  const M = FLAG_MAIN_ANIMATION;
  assert.equal(frameOutcome(oneFrame("A", "-"), 0), "moved");
  assert.equal(frameOutcome(oneFrame("N", "A", 0, C), 0), "moved", "css-keyframes: forked twin moved it");
  assert.equal(frameOutcome(oneFrame("P", "-", C + M), 0), "moved", "css-transition: compositor moved it");
  // raf: the main thread missed, the display swapped but showed old positions.
  assert.equal(frameOutcome(oneFrame("D", "P", M, M), 0), "stale");
  assert.equal(frameOutcome(oneFrame("P", "-", M), 0), "stale");
  assert.equal(frameOutcome(oneFrame("D", "-"), 0), "dropped");
  assert.equal(frameOutcome(oneFrame("N", "D"), 0), "dropped");
  assert.equal(frameOutcome(oneFrame("N", "-"), 0), "no-update");
  assert.equal(frameOutcome(oneFrame("-", "A"), 0), "moved");
});

test("display swaps are kept on the page clock from the anchor on", () => {
  const swap = (pageMs: number, pid = 400) => ({
    name: "Graphics.Pipeline.DrawAndSwap",
    cat: "viz,benchmark,graphics.pipeline",
    ph: "b",
    pid,
    tid: 3,
    ts: pageMs * 1000 + OFFSET_US,
    id2: { global: "0x9" },
  });
  const extracted = filterOf([swap(5), anchor(10), reporter("b", 12, "0x1"), swap(20), swap(36.667)]).extract(10);
  assert.deepEqual(extracted?.displaySwaps, [20, 36.667]);
});

test("the first event, sharing its line with the document opening, is read", () => {
  const filter = new TraceLineFilter();
  filter.push(`{"traceEvents":[${JSON.stringify(anchor(0))},\n${JSON.stringify(reporter("b", 10, "0x1"))}\n]}`);
  filter.end();
  assert.equal(filter.extract(0)?.frames.begin.length, 1);
});

test("flags of each reporter are kept as digits", () => {
  const extracted = filterOf([
    anchor(0),
    reporter("b", 10, "0x1", { state: "STATE_PRESENTED_PARTIAL", compositor: true, main: true }),
    reporter("b", 27, "0x2", { state: "STATE_NO_UPDATE_DESIRED", compositor: false, main: false }),
  ]).extract(0);
  assert.equal(extracted?.frames.regular, "PN");
  assert.equal(extracted?.frames.regularFlags, `${FLAG_COMPOSITOR_ANIMATION + FLAG_MAIN_ANIMATION}0`);
  assert.equal(extracted?.frames.forked, "--");
});

test("events split across stream chunks are still read", () => {
  const events = [anchor(0), ...Array.from({ length: 50 }, (_, i) => reporter("b", 10 + i * 16.667, `0x${i}`))];
  const whole = filterOf(events).extract(0);
  const chunked = filterOf(events, 37).extract(0);
  assert.equal(chunked?.frames.begin.length, 50);
  assert.deepEqual(chunked, whole);
});

test("a trace without the anchor cannot be aligned", () => {
  assert.equal(filterOf([reporter("b", 10, "0x1")]).extract(0), null);
});

test("frames are returned in time order whatever order the trace wrote them", () => {
  const extracted = filterOf([anchor(0), reporter("b", 30, "0x2"), reporter("b", 10, "0x1")]).extract(0);
  assert.deepEqual(extracted?.frames.begin, [10, 30]);
});

test("tracing is off unless the config asks for it", () => {
  const minimal = { target: { url: "http://localhost/" }, output: { ndjsonPath: "runs.ndjson" } };
  assert.equal(parseConfig(minimal).timing.traceFrames, undefined);
  assert.equal(parseConfig({ ...minimal, timing: { traceFrames: true } }).timing.traceFrames, true);
  assert.throws(() => parseConfig({ ...minimal, timing: { traceFrames: "yes" } }), /true, false or "both"/);
});

function record(traceFrames: boolean): RunRecord {
  return {
    schema: 1,
    runId: Math.random().toString(36).slice(2),
    batchId: "batch-1",
    recordedAt: "2026-12-04T00:00:00.000Z",
    url: "http://example/",
    combination: { technique: "raf" },
    repetition: 0,
    sequence: 0,
    valid: true,
    timestamps: Array.from({ length: 31 }, (_, index) => (index * 1000) / 60),
    baseline: { frameIntervalMs: 1000 / 60, refreshRateHz: 60 },
    environment: {
      browser: null,
      operatingSystem: null,
      renderer: null,
      hardwareAccelerated: true,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 1,
    },
    ...(traceFrames ? { traceFrames: true } : {}),
  };
}

test("traced and untraced runs are never grouped together", () => {
  const groups = aggregateRuns([record(true), record(true), record(false)]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((group) => group.traceFrames)?.runsValid, 2);
  const [header, ...rows] = buildCsv(groups).trim().split("\n");
  const column = (header as string).split(",").indexOf("traceFrames");
  assert.deepEqual(rows.map((row) => row.split(",")[column]).sort(), ["false", "true"]);
});
