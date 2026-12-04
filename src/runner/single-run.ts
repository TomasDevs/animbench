import type { Page } from "playwright";
import {
  CONTRACT_KEYS,
  validateBenchResult,
  type BenchPageError,
  type BenchResult,
} from "../types/contract.js";
import type { TimingConfig } from "../types/config.js";
import { DEFAULT_TIMING } from "../types/config.js";
import type { CpuSample, DiscardReason, RunTrace } from "../types/record.js";
import { CpuSampler } from "./cpu-sampler.js";
import { FrameTracer, type TraceCapture } from "./frame-tracer.js";
import { ANCHOR_MARK, TRACE_CATEGORIES } from "../trace/compositor-frames.js";
import type { GpuUsageReader } from "../diagnostics/gpu-usage.js";
import {
  IDLE_BASELINE_SOURCE,
  UNIVERSAL_KEYS,
  UNIVERSAL_PROBE_SOURCE,
  probeCapacity,
  type ProbeKeys,
  type UniversalProbeConfig,
  type UniversalSettings,
} from "../probe/universal.js";

export interface PageViewport {
  width: number;
  height: number;
  devicePixelRatio: number | null;
  /** As the page sees it: emulated on a desktop, the real screen on a phone. */
  screen: { width: number; height: number };
}

export interface SingleRunSuccess {
  ok: true;
  result: BenchResult;
  viewport: PageViewport;
  cpuSamples?: CpuSample[];
  /** Median GPU utilisation, in percent, with the scene built but not moving. */
  gpuIdleUtilization?: number | null;
  trace?: RunTrace;
}

export interface SingleRunFailure {
  ok: false;
  reason: DiscardReason;
  detail: string;
}

export type SingleRunOutcome = SingleRunSuccess | SingleRunFailure;

export class ContractError extends Error {
  constructor(
    message: string,
    readonly reason: DiscardReason,
  ) {
    super(message);
    this.name = "ContractError";
  }
}

async function readPageError(page: Page, keys: ProbeKeys): Promise<BenchPageError | null> {
  return page.evaluate((key) => {
    const value = (window as unknown as Record<string, unknown>)[key];
    if (!value) return null;
    if (typeof value === "string") return { message: value };
    const error = value as { message?: unknown; stack?: unknown };
    return {
      message: typeof error.message === "string" ? error.message : JSON.stringify(value),
      ...(typeof error.stack === "string" ? { stack: error.stack } : {}),
    };
  }, keys.error);
}

async function waitForReady(page: Page, keys: ProbeKeys, timeoutMs: number): Promise<void> {
  try {
    await page.waitForFunction(
      (keys) => {
        const scope = window as unknown as Record<string, unknown>;
        return scope[keys.ready] === true || scope[keys.error] !== undefined;
      },
      keys,
      { timeout: timeoutMs },
    );
  } catch {
    throw new ContractError(
      `page did not set ${keys.ready} within ${timeoutMs} ms`,
      "timeout",
    );
  }
}

/**
 * Starts the run. With `anchor` set, a performance mark is placed in the same
 * call just before the start, and its time on the page clock is returned: the
 * same mark appears in the trace, which ties the two clocks together.
 */
async function startRun(page: Page, keys: ProbeKeys, anchor?: string): Promise<number | null> {
  const started = await page.evaluate(
    ({ key, anchor }) => {
      const start = (window as unknown as Record<string, unknown>)[key];
      if (typeof start !== "function") return { status: typeof start, anchorMs: null };
      const anchorMs = anchor ? performance.mark(anchor).startTime : null;
      (start as () => void)();
      return { status: "started", anchorMs };
    },
    { key: keys.start, anchor: anchor ?? null },
  );

  if (started.status === "started") return started.anchorMs;

  // A page that announces readiness but exposes no way to start it is almost
  // always a build predating the start hook, served by a stale process. Saying
  // so beats a generic contract violation, because the fix is to rebuild or
  // restart the server, not to change the adapter.
  throw new ContractError(
    `page set ${keys.ready} but exposes no ${keys.start}() function ` +
      `(found ${started.status}); the served build may predate the start hook`,
    "stale-build",
  );
}

async function waitForDone(page: Page, keys: ProbeKeys, timeoutMs: number): Promise<void> {
  try {
    await page.waitForFunction(
      (keys) => {
        const scope = window as unknown as Record<string, unknown>;
        return scope[keys.done] === true || scope[keys.error] !== undefined;
      },
      keys,
      { timeout: timeoutMs },
    );
  } catch {
    throw new ContractError(
      `page did not set ${keys.done} within ${timeoutMs} ms`,
      "timeout",
    );
  }
}

const IDLE_GPU_READINGS = 3;

/**
 * Taken between ready and start, when the scene is on screen but still. On a
 * system-wide reading it is the reference that separates the animation's load
 * from whatever else the machine draws at that moment.
 */
async function readIdleGpu(reader: GpuUsageReader): Promise<number | null> {
  const readings: number[] = [];
  for (let index = 0; index < IDLE_GPU_READINGS; index++) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    const reading = await reader.read();
    if (reading !== null) readings.push(reading);
  }
  if (readings.length === 0) return null;
  readings.sort((a, b) => a - b);
  return readings[Math.floor(readings.length / 2)] as number;
}

/** Turns a finished trace into the frames kept with the run, or rejects the run. */
function readTrace(capture: TraceCapture | undefined, anchorMs: number | null): RunTrace {
  if (!capture) throw new ContractError("the trace could not be read back from the browser", "trace-incomplete");
  if (capture.dataLoss) {
    throw new ContractError(
      "the trace buffer filled up and Chrome dropped events; the frame record is incomplete",
      "trace-data-loss",
    );
  }
  const extracted = anchorMs === null ? null : capture.filter.extract(anchorMs);
  if (!extracted) {
    throw new ContractError(`the trace holds no ${ANCHOR_MARK} mark to align its clock`, "trace-incomplete");
  }
  if (extracted.frames.begin.length === 0) {
    throw new ContractError("the trace holds no compositor frames for the measured page", "trace-incomplete");
  }
  return {
    categories: [...TRACE_CATEGORIES],
    bytes: capture.filter.bytes,
    clockOffsetMs: extracted.clockOffsetMs,
    rendererPid: extracted.rendererPid,
    extraReporters: extracted.extraReporters,
    frames: extracted.frames,
    displaySwaps: extracted.displaySwaps,
  };
}

const IDLE_BASELINE_MS = 1_000;

/**
 * Measures the idle refresh rate on a blank document, then registers the probe
 * so it runs in the measured page before the page's own scripts. Returns the
 * handle that removes the probe again, so it never leaks into the next run.
 */
async function insertUniversalProbe(
  page: Page,
  settings: UniversalSettings,
): Promise<{ dispose(): Promise<void> }> {
  await page.goto("about:blank");
  const baseline = (await page.evaluate(
    `(${IDLE_BASELINE_SOURCE})(${IDLE_BASELINE_MS})`,
  )) as BenchResult["baseline"];

  const config: UniversalProbeConfig = {
    ...settings,
    keys: UNIVERSAL_KEYS,
    baseline,
    capacity: probeCapacity(settings.durationMs),
  };
  return page.addInitScript({ content: `(${UNIVERSAL_PROBE_SOURCE})(${JSON.stringify(config)});` });
}

export interface MeasureOptions {
  /** Inserts the tool's own probe instead of relying on the page's contract. */
  universal?: UniversalSettings;
}

/**
 * Reads the raw result and nothing else. All derived figures are computed in
 * Node, so the measured thread only ever hands over an array.
 */
export async function measureOnce(
  page: Page,
  url: string,
  timing: TimingConfig = DEFAULT_TIMING,
  gpuUsage: GpuUsageReader | null = null,
  options: MeasureOptions = {},
): Promise<SingleRunOutcome> {
  const keys: ProbeKeys = options.universal ? UNIVERSAL_KEYS : CONTRACT_KEYS;
  let probe: { dispose(): Promise<void> } | undefined;

  try {
    if (options.universal) probe = await insertUniversalProbe(page, options.universal);

    try {
      await page.goto(url, { waitUntil: "load", timeout: timing.readyTimeoutMs });
    } catch (cause) {
      throw new ContractError(
        `navigation to ${url} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        "navigation-error",
      );
    }

    await waitForReady(page, keys, timing.readyTimeoutMs);

    const readyError = await readPageError(page, keys);
    if (readyError) {
      throw new ContractError(`page reported: ${readyError.message}`, "page-error");
    }

    const gpuIdleUtilization = gpuUsage ? await readIdleGpu(gpuUsage) : undefined;

    const sampler = timing.cpuSampleIntervalMs
      ? await CpuSampler.attach(page, timing.cpuSampleIntervalMs, gpuUsage)
      : undefined;

    const tracer = timing.traceFrames === true ? await FrameTracer.start(page) : undefined;

    let cpuSamples: CpuSample[] | undefined;
    let anchorMs: number | null = null;
    let capture: TraceCapture | undefined;
    try {
      await sampler?.start();
      anchorMs = await startRun(page, keys, tracer ? ANCHOR_MARK : undefined);
      await waitForDone(page, keys, timing.runTimeoutMs);
    } finally {
      cpuSamples = await sampler?.stop().catch(() => undefined);
      // Stopped on failure too, or Chrome would keep tracing into the next run.
      // A failure to stop must not hide the error that ended the run.
      capture = await tracer?.stop().catch(() => undefined);
    }

    const runError = await readPageError(page, keys);
    if (runError) {
      throw new ContractError(`page reported: ${runError.message}`, "page-error");
    }

    const trace = tracer ? readTrace(capture, anchorMs) : undefined;

    const raw = await page.evaluate(
      (key) => (window as unknown as Record<string, unknown>)[key],
      keys.result,
    );

    const violations = validateBenchResult(raw);
    if (violations.length > 0) {
      const summary = violations.map((v) => `${v.path || "<root>"}: ${v.problem}`).join("; ");
      throw new ContractError(summary, "contract-violation");
    }

    const result = raw as BenchResult;
    if (result.overflowed) {
      throw new ContractError("page reported a timestamp buffer overflow", "overflowed");
    }

    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      screen: { width: window.screen.width, height: window.screen.height },
    }));
    return {
      ok: true,
      result,
      viewport,
      ...(cpuSamples ? { cpuSamples } : {}),
      ...(gpuIdleUtilization !== undefined ? { gpuIdleUtilization } : {}),
      ...(trace ? { trace } : {}),
    };
  } catch (error) {
    if (error instanceof ContractError) {
      return { ok: false, reason: error.reason, detail: error.message };
    }
    throw error;
  } finally {
    await probe?.dispose().catch(() => undefined);
  }
}
