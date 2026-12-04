import type { Page } from "playwright";
import {
  CONTRACT_KEYS,
  validateBenchResult,
  type BenchPageError,
  type BenchResult,
} from "../types/contract.js";
import type { TimingConfig } from "../types/config.js";
import { DEFAULT_TIMING } from "../types/config.js";
import type { CpuSample, DiscardReason } from "../types/record.js";
import { CpuSampler } from "./cpu-sampler.js";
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

async function startRun(page: Page, keys: ProbeKeys): Promise<void> {
  const started = await page.evaluate((key) => {
    const start = (window as unknown as Record<string, unknown>)[key];
    if (typeof start !== "function") return typeof start;
    (start as () => void)();
    return "started";
  }, keys.start);

  if (started === "started") return;

  // A page that announces readiness but exposes no way to start it is almost
  // always a build predating the start hook, served by a stale process. Saying
  // so beats a generic contract violation, because the fix is to rebuild or
  // restart the server, not to change the adapter.
  throw new ContractError(
    `page set ${keys.ready} but exposes no ${keys.start}() function ` +
      `(found ${started}); the served build may predate the start hook`,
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

    let cpuSamples: CpuSample[] | undefined;
    try {
      await sampler?.start();
      await startRun(page, keys);
      await waitForDone(page, keys, timing.runTimeoutMs);
    } finally {
      cpuSamples = await sampler?.stop().catch(() => undefined);
    }

    const runError = await readPageError(page, keys);
    if (runError) {
      throw new ContractError(`page reported: ${runError.message}`, "page-error");
    }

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
