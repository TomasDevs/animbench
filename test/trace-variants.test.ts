import { test } from "node:test";
import assert from "node:assert/strict";
import { planBatch } from "../src/runner/batch.js";
import { parseConfig } from "../src/config/load.js";
import { aggregateRuns } from "../src/analysis/aggregate.js";
import { buildCsv } from "../src/output/csv.js";
import { throttlingFromArgs } from "../src/cli/universal-args.js";
import type { BenchConfig } from "../src/types/config.js";
import type { RunRecord } from "../src/types/record.js";

const MINIMAL = { target: { url: "http://localhost/" }, output: { ndjsonPath: "runs.ndjson" } };

function makeConfig(traceFrames: boolean | "both" | undefined): BenchConfig {
  return {
    target: { url: "http://example/bench", matrix: { technique: ["raf", "css"] } },
    timing: { readyTimeoutMs: 1000, runTimeoutMs: 1000, cooldownMs: 0, ...(traceFrames === undefined ? {} : { traceFrames }) },
    batch: { repetitions: 10, warmupRuns: 1, shuffle: true, seed: 2026120403 },
    browser: { headless: false, viewport: { width: 800, height: 600 }, requireHardwareAcceleration: true, target: "desktop" },
    output: { ndjsonPath: "out.ndjson" },
  };
}

test('traceFrames accepts true, false and "both", and nothing else', () => {
  assert.equal(parseConfig({ ...MINIMAL, timing: { traceFrames: "both" } }).timing.traceFrames, "both");
  assert.equal(parseConfig({ ...MINIMAL, timing: { traceFrames: true } }).timing.traceFrames, true);
  assert.equal(parseConfig({ ...MINIMAL, timing: { traceFrames: false } }).timing.traceFrames, undefined);
  assert.throws(() => parseConfig({ ...MINIMAL, timing: { traceFrames: "yes" } }), /true, false or "both"/);
});

test('"both" plans every combination with and without a trace, each with its own warm-up', () => {
  const { runs } = planBatch(makeConfig("both"));
  assert.equal(runs.length, 2 * 2 * (10 + 1), "2 techniques x 2 variants x (10 runs + 1 warm-up)");

  const warmups = runs.filter((run) => run.warmup);
  assert.equal(warmups.length, 4);
  assert.ok(runs.slice(0, 4).every((run) => run.warmup), "warm-ups still come first");
  const key = (run: (typeof runs)[number]) => `${run.combination["technique"]}:${run.traceFrames}`;
  assert.deepEqual(new Set(warmups.map(key)).size, 4, "one warm-up per technique and variant");

  const measured = runs.filter((run) => !run.warmup);
  const counts = new Map<string, number>();
  for (const run of measured) counts.set(key(run), (counts.get(key(run)) ?? 0) + 1);
  assert.deepEqual([...counts.values()], [10, 10, 10, 10]);
});

test('"both" interleaves the variants rather than running one after the other', () => {
  const measured = planBatch(makeConfig("both")).runs.filter((run) => !run.warmup);
  const firstHalf = measured.slice(0, measured.length / 2).filter((run) => run.traceFrames).length;
  assert.ok(firstHalf > 5 && firstHalf < 15, `${firstHalf} traced runs of 20 in the first half`);
  const switches = measured.slice(1).filter((run, index) => run.traceFrames !== measured[index]!.traceFrames);
  assert.ok(switches.length > 10, `${switches.length} switches between variants`);
});

test("a single setting plans one variant", () => {
  assert.ok(planBatch(makeConfig(true)).runs.every((run) => run.traceFrames));
  assert.ok(planBatch(makeConfig(undefined)).runs.every((run) => !run.traceFrames));
  assert.equal(planBatch(makeConfig(true)).runs.length, 22);
});

test("CPU throttling is a rate of at least 1, and 1 means none", () => {
  const browser = (cpuThrottlingRate: unknown) => ({ ...MINIMAL, browser: { cpuThrottlingRate } });
  assert.equal(parseConfig(browser(4)).browser.cpuThrottlingRate, 4);
  assert.equal(parseConfig(browser(1)).browser.cpuThrottlingRate, undefined);
  assert.equal(parseConfig(MINIMAL).browser.cpuThrottlingRate, undefined);
  assert.throws(() => parseConfig(browser(0.5)), /at least 1/);
  assert.throws(() => parseConfig(browser("4")), /must be a number/);
});

test("--cpu-throttle takes a rate", () => {
  assert.equal(throttlingFromArgs(["page.html"]), undefined);
  assert.equal(throttlingFromArgs(["page.html", "--cpu-throttle", "4"]), 4);
  assert.equal(throttlingFromArgs(["--cpu-throttle", "1"]), undefined);
  assert.equal(typeof throttlingFromArgs(["--cpu-throttle"]), "string");
  assert.equal(typeof throttlingFromArgs(["--cpu-throttle", "0.5"]), "string");
});

function record(cpuThrottlingRate?: number): RunRecord {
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
    ...(cpuThrottlingRate ? { cpuThrottlingRate } : {}),
  };
}

test("throttled runs are never grouped with runs at full speed", () => {
  const groups = aggregateRuns([record(), record(4), record(4)]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((group) => group.cpuThrottlingRate === 4)?.runsValid, 2);
  const [header, ...rows] = buildCsv(groups).trim().split("\n");
  const column = (header as string).split(",").indexOf("cpuThrottlingRate");
  assert.deepEqual(rows.map((row) => row.split(",")[column]).sort(), ["", "4"]);
});
