import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRunMetrics } from "../src/analysis/metrics.js";
import { FLAG_COMPOSITOR_ANIMATION, FLAG_MAIN_ANIMATION } from "../src/trace/compositor-frames.js";
import type { RunRecord } from "../src/types/record.js";

const FRAME = 1000 / 60;

/**
 * A run whose display frames come from a string of outcomes, one per vsync:
 * m = moved (whole update), s = stale (partial, main thread only),
 * d = dropped, n = no update.
 */
function tracedRecord(pattern: string, meta: Record<string, unknown> = {}): RunRecord {
  const count = pattern.length;
  const begin = Array.from({ length: count }, (_, index) => Number((index * FRAME).toFixed(3)));
  const code = { m: "A", s: "P", d: "D", n: "N" } as const;
  const flags = { m: FLAG_MAIN_ANIMATION, s: FLAG_MAIN_ANIMATION, d: 0, n: 0 } as const;
  const kinds = [...pattern] as (keyof typeof code)[];
  return {
    schema: 1,
    runId: "r",
    batchId: "b",
    recordedAt: "2026-12-04T00:00:00.000Z",
    url: "http://example/",
    combination: {},
    repetition: 0,
    sequence: 0,
    valid: true,
    // The probe's own frames are not what these tests measure; it saw every vsync.
    timestamps: begin,
    baseline: { frameIntervalMs: FRAME, refreshRateHz: 60 },
    meta,
    startTime: 0,
    endTime: begin[count - 1] as number,
    environment: {
      browser: null,
      operatingSystem: null,
      renderer: null,
      hardwareAccelerated: true,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 1,
    },
    traceFrames: true,
    trace: {
      categories: [],
      bytes: 0,
      clockOffsetMs: 0,
      rendererPid: 1,
      extraReporters: 0,
      frames: {
        sequence: begin.map((_, index) => index),
        begin,
        movedAfterMs: kinds.map((kind) => (kind === "m" ? 50 : null)),
        regular: kinds.map((kind) => code[kind]).join(""),
        forked: "-".repeat(count),
        regularFlags: kinds.map((kind) => String(flags[kind])).join(""),
        forkedFlags: "0".repeat(count),
        otherStates: [],
      },
      displaySwaps: begin.filter((_, index) => kinds[index] === "m" || kinds[index] === "s"),
    },
  };
}

test("a run where every frame moved sits at the refresh rate", () => {
  const metrics = computeRunMetrics(tracedRecord("m".repeat(121)));
  assert.ok(metrics);
  assert.equal(metrics.movedFrameCount, 121);
  assert.ok(Math.abs(metrics.movedRefreshRatio - 1) < 1e-9);
  assert.equal(metrics.movedFramesOverBudget, 0);
  assert.equal(metrics.movedLatencyMs, 50);
  assert.equal(metrics.displaySwapCount, 121);
});

test("stale, dropped and still frames are counted apart and lengthen the intervals", () => {
  // Every other vsync did not move the picture: half the refresh rate.
  const metrics = computeRunMetrics(tracedRecord("msmdmnms".repeat(15) + "m"));
  assert.ok(metrics);
  assert.equal(metrics.movedFrameCount, 61);
  assert.equal(metrics.staleFrames, 30);
  assert.equal(metrics.droppedFrames, 15);
  assert.equal(metrics.noUpdateFrames, 15);
  assert.equal(metrics.displayFrameCount, 121);
  assert.ok(Math.abs(metrics.movedRefreshRatio - 0.5) < 1e-9);
  assert.equal(metrics.movedFramesOverBudget, 60);
  // Begin times are kept to the microsecond, so intervals differ in the third decimal.
  assert.ok(Math.abs(metrics.movedP1Fps - 30) < 1e-2);
});

test("a stale frame does not count even though the display swapped", () => {
  const metrics = computeRunMetrics(tracedRecord("ms".repeat(60) + "m"));
  assert.ok(metrics);
  assert.equal(metrics.displaySwapCount, 121, "the display swapped every vsync");
  assert.ok(Math.abs(metrics.movedRefreshRatio - 0.5) < 1e-9, "but the picture moved every other one");
});

test("a partial update that advanced a compositor animation counts as moved", () => {
  const record = tracedRecord("s".repeat(61));
  const frames = record.trace!.frames;
  frames.regularFlags = String(FLAG_COMPOSITOR_ANIMATION + FLAG_MAIN_ANIMATION).repeat(61);
  const metrics = computeRunMetrics(record);
  assert.equal(metrics?.movedFrameCount, 61);
  assert.equal(metrics?.staleFrames, 0);
});

test("only frames inside the steady-state window are measured", () => {
  // The ramp is a run of dropped frames outside the window.
  const pattern = "d".repeat(30) + "m".repeat(61) + "d".repeat(30);
  const metrics = computeRunMetrics(
    tracedRecord(pattern, { steadyStateFromMs: 30 * FRAME - 1, steadyStateToMs: 90 * FRAME + 1 }),
  );
  assert.equal(metrics?.movedFrameCount, 61);
  assert.equal(metrics?.droppedFrames, 0);
  assert.ok(Math.abs((metrics?.movedRefreshRatio ?? 0) - 1) < 1e-9);
});

test("frames recorded after the run ended are left out when no window is declared", () => {
  const record = tracedRecord("m".repeat(61) + "d".repeat(20));
  record.endTime = 60 * FRAME;
  const metrics = computeRunMetrics(record);
  assert.equal(metrics?.movedFrameCount, 61);
  assert.equal(metrics?.droppedFrames, 0);
});

test("a run without a trace has no display metrics", () => {
  const record = tracedRecord("m".repeat(61));
  delete record.trace;
  const metrics = computeRunMetrics(record);
  assert.ok(metrics);
  assert.ok(Number.isNaN(metrics.movedRefreshRatio));
  assert.ok(Number.isNaN(metrics.movedFrameCount));
  assert.ok(Math.abs(metrics.refreshRatio - 1) < 1e-9, "the probe's metrics are unaffected");
});
