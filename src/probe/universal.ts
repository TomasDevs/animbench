import type { BenchBaseline } from "../types/contract.js";

/**
 * Universal mode: measures a page that knows nothing about the tool.
 *
 * The tool inserts a probe into the page before any of the page's own scripts
 * run. The probe implements the same contract a built-in probe does, under its
 * own keys, so everything after it (validation, records, metrics, aggregation)
 * is shared with the built-in mode. Its own keys keep it apart from a page that
 * happens to implement the contract itself.
 *
 * Both scripts below are kept as source text rather than functions. Playwright
 * serialises a function with toString(), and the esbuild transform behind tsx
 * and tsup wraps inner functions in a `__name` helper that does not exist in the
 * page, so a serialised function would fail there with a ReferenceError.
 */

export const UNIVERSAL_KEYS = {
  ready: "__animbenchReady",
  start: "__animbenchStart",
  result: "__animbenchResult",
  done: "__animbenchDone",
  error: "__animbenchError",
} as const;

export type ProbeKeys = { readonly [K in "ready" | "start" | "result" | "done" | "error"]: string };

export interface UniversalSettings {
  /** How long frames are recorded, in milliseconds. */
  durationMs: number;
  /**
   * Wait after the load event before recording, so the page's own start-up
   * work (fonts, images, hydration) does not count against its animations.
   */
  settleMs: number;
}

export const DEFAULT_UNIVERSAL: UniversalSettings = {
  durationMs: 10_000,
  settleMs: 1_000,
};

export interface UniversalProbeConfig extends UniversalSettings {
  keys: ProbeKeys;
  baseline: BenchBaseline;
  /** Frames the buffer holds; more are counted as an overflow, not stored. */
  capacity: number;
}

/**
 * Room for 500 Hz plus a margin. The buffer is allocated up front so the
 * recording loop never resizes it in the middle of a run.
 */
export function probeCapacity(durationMs: number): number {
  return Math.ceil(durationMs / 2) + 64;
}

/**
 * Runs in the page at document start with the config as its only argument.
 * Records `rAF` timestamps for a fixed duration and nothing else; like the
 * built-in probe it computes no statistics in the measured thread.
 */
export const UNIVERSAL_PROBE_SOURCE = String.raw`(config) => {
  // Init scripts run in every frame; only the top document is measured.
  if (window !== window.top) return;

  const scope = window;
  const keys = config.keys;
  scope[keys.ready] = false;
  scope[keys.done] = false;

  const buffer = new Float64Array(config.capacity);
  let count = 0;
  let overflowed = false;
  let started = false;

  const markReady = () => {
    setTimeout(() => { scope[keys.ready] = true; }, config.settleMs);
  };
  if (document.readyState === "complete") markReady();
  else window.addEventListener("load", markReady, { once: true });

  scope[keys.start] = () => {
    if (started) return;
    started = true;
    const startTime = performance.now();

    const tick = (now) => {
      if (count < buffer.length) buffer[count++] = now;
      else overflowed = true;

      if (now - startTime < config.durationMs) {
        requestAnimationFrame(tick);
        return;
      }

      const endTime = performance.now();
      scope[keys.result] = {
        timestamps: Array.from(buffer.subarray(0, count)),
        baseline: config.baseline,
        meta: { probe: "universal", durationMs: config.durationMs, settleMs: config.settleMs },
        startTime,
        endTime,
        overflowed,
      };
      scope[keys.done] = true;
    };
    requestAnimationFrame(tick);
  };
}`;

/**
 * Runs in a blank document, where nothing moves, and resolves to the idle
 * frame interval. Same method as the built-in probe of animbench-lab: the
 * median interval over one second, with the first interval dropped and the rate
 * snapped to a known display rate when it lies within 10 % of one.
 *
 * Measured on a blank document rather than on the page itself, because a page
 * in universal mode may start animating as soon as it loads, and an idle loop
 * running alongside its animations would not be idle.
 */
export const IDLE_BASELINE_SOURCE = String.raw`(durationMs) => new Promise((resolve) => {
  const KNOWN_RATES = [24, 30, 48, 50, 60, 75, 90, 100, 120, 144, 165, 240];
  const timestamps = [];
  let start = 0;

  const tick = (now) => {
    if (start === 0) start = now;
    timestamps.push(now);
    if (now - start < durationMs) {
      requestAnimationFrame(tick);
      return;
    }

    const deltas = timestamps.slice(1).map((t, i) => t - timestamps[i]);
    const settled = deltas.length > 1 ? deltas.slice(1) : deltas;
    const sorted = [...settled].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length === 0 ? 0
      : sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

    const measuredRefreshHz = median > 0 ? 1000 / median : 0;
    let refreshRateHz = measuredRefreshHz;
    if (measuredRefreshHz > 0) {
      let best = measuredRefreshHz;
      let bestDistance = Infinity;
      for (const rate of KNOWN_RATES) {
        const distance = Math.abs(rate - measuredRefreshHz);
        if (distance < bestDistance) { bestDistance = distance; best = rate; }
      }
      if (bestDistance / measuredRefreshHz <= 0.1) refreshRateHz = best;
    }

    resolve({
      frameIntervalMs: refreshRateHz > 0 ? 1000 / refreshRateHz : median,
      refreshRateHz,
      measuredRefreshHz,
      samples: settled,
    });
  };
  requestAnimationFrame(tick);
})`;
