import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IDLE_BASELINE_SOURCE,
  UNIVERSAL_KEYS,
  UNIVERSAL_PROBE_SOURCE,
  probeCapacity,
  type UniversalProbeConfig,
} from "../src/probe/universal.js";
import { validateBenchResult } from "../src/types/contract.js";
import { universalFromArgs } from "../src/cli/universal-args.js";
import { aggregateRuns } from "../src/analysis/aggregate.js";
import { buildCsv } from "../src/output/csv.js";
import type { RunRecord } from "../src/types/record.js";

type Callback = (now: number) => void;

/**
 * A page reduced to what the scripts touch: a clock that moves one frame at a
 * time, a requestAnimationFrame queue, timers and the load event. The scripts
 * are compiled with these names as parameters, so they run in this realm and
 * never see the real globals.
 */
class FakePage {
  now = 0;
  readonly window: Record<string, unknown> & { top?: unknown } = {};
  readonly document: { readyState: string };
  #frames: Callback[] = [];
  #timers: { at: number; run: () => void }[] = [];
  #listeners = new Map<string, () => void>();

  constructor(
    readonly frameMs: number,
    readyState = "loading",
    isTop = true,
  ) {
    this.document = { readyState };
    this.window.top = isTop ? this.window : {};
    this.window["addEventListener"] = (type: string, listener: () => void) => {
      this.#listeners.set(type, listener);
    };
  }

  compile(source: string): (arg: unknown) => unknown {
    const factory = new Function(
      "window",
      "document",
      "performance",
      "requestAnimationFrame",
      "setTimeout",
      `return (${source});`,
    );
    return factory(
      this.window,
      this.document,
      { now: () => this.now },
      (callback: Callback) => this.#frames.push(callback),
      (run: () => void, delay: number) => this.#timers.push({ at: this.now + delay, run }),
    );
  }

  load(): void {
    this.document.readyState = "complete";
    this.#listeners.get("load")?.();
  }

  frame(): void {
    this.now += this.frameMs;
    const due = this.#timers.filter((timer) => timer.at <= this.now);
    this.#timers = this.#timers.filter((timer) => timer.at > this.now);
    for (const timer of due) timer.run();
    const frames = this.#frames;
    this.#frames = [];
    for (const callback of frames) callback(this.now);
  }

  framesFor(ms: number): void {
    const end = this.now + ms;
    while (this.now < end) this.frame();
  }
}

const BASELINE = { frameIntervalMs: 1000 / 60, refreshRateHz: 60 };

function probeConfig(overrides: Partial<UniversalProbeConfig> = {}): UniversalProbeConfig {
  return {
    durationMs: 1000,
    settleMs: 500,
    keys: UNIVERSAL_KEYS,
    baseline: BASELINE,
    capacity: probeCapacity(1000),
    ...overrides,
  };
}

function key(page: FakePage, name: keyof typeof UNIVERSAL_KEYS): unknown {
  return page.window[UNIVERSAL_KEYS[name]];
}

test("the probe is ready only once the page has loaded and settled", () => {
  const page = new FakePage(1000 / 60);
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig());

  assert.equal(key(page, "ready"), false);
  page.framesFor(2000);
  assert.equal(key(page, "ready"), false, "not ready before the load event");

  page.load();
  page.framesFor(400);
  assert.equal(key(page, "ready"), false, "not ready while settling");
  page.framesFor(200);
  assert.equal(key(page, "ready"), true);
});

test("a probe inserted after load still waits out the settle time", () => {
  const page = new FakePage(1000 / 60, "complete");
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig());
  page.framesFor(400);
  assert.equal(key(page, "ready"), false);
  page.framesFor(200);
  assert.equal(key(page, "ready"), true);
});

test("a run records frames for its duration and meets the contract", () => {
  const page = new FakePage(1000 / 60, "complete");
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig({ settleMs: 0 }));
  page.frame();

  (key(page, "start") as () => void)();
  page.framesFor(900);
  assert.equal(key(page, "done"), false, "still recording");
  page.framesFor(200);
  assert.equal(key(page, "done"), true);

  const result = key(page, "result") as Record<string, unknown>;
  assert.deepEqual(validateBenchResult(result), []);
  const timestamps = result["timestamps"] as number[];
  assert.ok(timestamps.length >= 59 && timestamps.length <= 62, `${timestamps.length} frames in 1 s at 60 Hz`);
  assert.equal(result["overflowed"], false);
  assert.deepEqual(result["baseline"], BASELINE);
  assert.deepEqual(result["meta"], { probe: "universal", durationMs: 1000, settleMs: 0 });
});

test("starting twice does not run two recording loops", () => {
  const page = new FakePage(1000 / 60, "complete");
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig({ settleMs: 0 }));
  const start = key(page, "start") as () => void;
  start();
  start();
  page.framesFor(1100);
  const timestamps = (key(page, "result") as { timestamps: number[] }).timestamps;
  assert.ok(timestamps.length <= 62, `${timestamps.length} frames: each frame recorded once`);
});

test("frames beyond the buffer mark the run as overflowed", () => {
  const page = new FakePage(1000 / 60, "complete");
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig({ settleMs: 0, capacity: 10 }));
  (key(page, "start") as () => void)();
  page.framesFor(1100);
  const result = key(page, "result") as { timestamps: number[]; overflowed: boolean };
  assert.equal(result.timestamps.length, 10);
  assert.equal(result.overflowed, true);
});

test("the default capacity holds a run at 500 Hz", () => {
  const page = new FakePage(2, "complete");
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig({ settleMs: 0, capacity: probeCapacity(1000) }));
  (key(page, "start") as () => void)();
  page.framesFor(1100);
  assert.equal((key(page, "result") as { overflowed: boolean }).overflowed, false);
});

test("the probe leaves frames other than the top document alone", () => {
  const page = new FakePage(1000 / 60, "complete", false);
  page.compile(UNIVERSAL_PROBE_SOURCE)(probeConfig());
  for (const name of Object.values(UNIVERSAL_KEYS)) {
    assert.equal(page.window[name], undefined, `${name} must not be set in an iframe`);
  }
});

test("the probe's keys differ from the built-in contract's", () => {
  // A page implementing the contract itself must not overwrite the probe.
  for (const name of Object.values(UNIVERSAL_KEYS)) assert.ok(!name.startsWith("__bench"), name);
});

async function idleBaseline(frameMs: number): Promise<Record<string, number>> {
  const page = new FakePage(frameMs, "complete");
  const pending = page.compile(IDLE_BASELINE_SOURCE)(1000) as Promise<Record<string, number>>;
  page.framesFor(1100);
  return pending;
}

test("the idle baseline snaps a near rate to the display rate", async () => {
  const baseline = await idleBaseline(1000 / 59.9);
  assert.equal(baseline["refreshRateHz"], 60);
  assert.equal(baseline["frameIntervalMs"], 1000 / 60);
  assert.ok(Math.abs((baseline["measuredRefreshHz"] as number) - 59.9) < 0.01);
});

test("the idle baseline keeps an unusual rate as measured", async () => {
  const baseline = await idleBaseline(1000 / 37);
  assert.ok(Math.abs((baseline["refreshRateHz"] as number) - 37) < 0.01);
});

test("--universal takes defaults and validated overrides", () => {
  assert.equal(universalFromArgs(["page.html"]), undefined);
  assert.deepEqual(universalFromArgs(["page.html", "--universal"]), { durationMs: 10_000, settleMs: 1_000 });
  assert.deepEqual(universalFromArgs(["--universal", "--duration", "5000", "--settle", "0"]), {
    durationMs: 5000,
    settleMs: 0,
  });
  assert.equal(typeof universalFromArgs(["--universal", "--duration", "abc"]), "string");
  assert.equal(typeof universalFromArgs(["--universal", "--duration", "500"]), "string");
  assert.equal(typeof universalFromArgs(["--universal", "--settle"]), "string");
  assert.equal(typeof universalFromArgs(["--duration", "5000"]), "string", "--duration alone is a mistake");
});

function record(universal?: { durationMs: number; settleMs: number }, url = "http://example/"): RunRecord {
  const timestamps = Array.from({ length: 31 }, (_, index) => (index * 1000) / 60);
  return {
    schema: 1,
    runId: Math.random().toString(36).slice(2),
    batchId: "batch-1",
    recordedAt: "2026-12-04T00:00:00.000Z",
    url,
    combination: {},
    repetition: 0,
    sequence: 0,
    valid: true,
    timestamps,
    baseline: BASELINE,
    environment: {
      browser: null,
      operatingSystem: null,
      renderer: null,
      hardwareAccelerated: true,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 1,
    },
    ...(universal ? { universal } : {}),
  };
}

test("universal runs are never grouped with built-in runs or with other lengths", () => {
  const groups = aggregateRuns([
    record(),
    record({ durationMs: 10_000, settleMs: 1_000 }),
    record({ durationMs: 10_000, settleMs: 1_000 }),
    record({ durationMs: 5_000, settleMs: 1_000 }),
  ]);
  assert.equal(groups.length, 3);
  assert.equal(groups.find((group) => group.universal === null)?.runsValid, 1);
  assert.equal(groups.find((group) => group.universal?.durationMs === 10_000)?.runsValid, 2);
});

test("universal runs of different pages stay apart even without parameters", () => {
  const settings = { durationMs: 10_000, settleMs: 1_000 };
  const groups = aggregateRuns([
    record(settings, "https://one.example/"),
    record(settings, "https://one.example/?utm=x"),
    record(settings, "https://two.example/"),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((group) => group.page === "https://one.example/")?.runsValid, 2);
});

test("built-in runs keep grouping by parameters alone, whatever host served them", () => {
  const groups = aggregateRuns([record(undefined, "http://localhost:4173/"), record(undefined, "http://10.0.0.2:4173/")]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.page, null);
});

test("the CSV says which probe measured each row", () => {
  const [header, builtIn, universal] = buildCsv(
    aggregateRuns([record(), record({ durationMs: 10_000, settleMs: 1_000 })]),
  ).split("\n");
  const columns = (header as string).split(",");
  const cell = (row: string | undefined, name: string) => (row as string).split(",")[columns.indexOf(name)];
  assert.equal(cell(builtIn, "probe"), "built-in");
  assert.equal(cell(builtIn, "probeDurationMs"), "");
  assert.equal(cell(universal, "probe"), "universal");
  assert.equal(cell(universal, "probeDurationMs"), "10000");
  assert.equal(cell(universal, "probeSettleMs"), "1000");
  assert.equal(cell(universal, "page"), "http://example/");
  assert.equal(cell(builtIn, "page"), "");
});
