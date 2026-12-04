import { readSteadyStateWindow } from "../types/contract.js";
import type { RunRecord } from "../types/record.js";
import { frameOutcome, type FrameOutcome } from "../trace/compositor-frames.js";
import { frameIntervals, percentile } from "./statistics.js";

/**
 * Frame metrics from the frames that moved the picture on the display, read
 * from the trace. Same formulas as the probe's metrics, from different times:
 * the begin (vsync) time of every moved frame rather than the main thread's
 * requestAnimationFrame callbacks. Begin times are used rather than
 * presentation times, which add a latency that varies from frame to frame.
 *
 * A frame that was not moved (stale, dropped or with no update) is not
 * counted, so it shows up in the formulas as a longer interval between moved
 * frames. Its count is reported separately.
 */
export interface CompositorMetrics {
  /** Frames that moved the picture inside the measured span. */
  movedFrameCount: number;
  /** Presented, but only a partial update without a compositor animation. */
  staleFrames: number;
  droppedFrames: number;
  noUpdateFrames: number;
  /** All display frames the compositor began inside the span. */
  displayFrameCount: number;
  movedMeanFps: number;
  /** Achieved against achievable rate, from moved frames. */
  movedRefreshRatio: number;
  movedFramesOverBudget: number;
  movedFramesOverBudgetRatio: number;
  movedP5Fps: number;
  movedP1Fps: number;
  movedMaxIntervalMs: number;
  /** Median time from vsync to the presentation that moved the picture. */
  movedLatencyMs: number;
  /** Swaps of the whole display inside the span; a cross-check, not a metric. */
  displaySwapCount: number;
}

const EMPTY: CompositorMetrics = {
  movedFrameCount: Number.NaN,
  staleFrames: Number.NaN,
  droppedFrames: Number.NaN,
  noUpdateFrames: Number.NaN,
  displayFrameCount: Number.NaN,
  movedMeanFps: Number.NaN,
  movedRefreshRatio: Number.NaN,
  movedFramesOverBudget: Number.NaN,
  movedFramesOverBudgetRatio: Number.NaN,
  movedP5Fps: Number.NaN,
  movedP1Fps: Number.NaN,
  movedMaxIntervalMs: Number.NaN,
  movedLatencyMs: Number.NaN,
  displaySwapCount: Number.NaN,
};

/**
 * The span the metrics cover: the window the page declared, or the run as the
 * page timed it. The trace runs on past the end of the run, until the tool
 * stops it, so without a window it still has to be cut at the run's end.
 */
function measuredSpan(record: RunRecord): { fromMs: number; toMs: number } | null {
  const window = readSteadyStateWindow(record.meta);
  if (window) return window;
  if (typeof record.startTime === "number" && typeof record.endTime === "number") {
    return { fromMs: record.startTime, toMs: record.endTime };
  }
  return null;
}

/** NaN for every metric when the run has no trace. */
export function computeCompositorMetrics(
  record: RunRecord,
  budgetMs: number,
  refreshRateHz: number,
): CompositorMetrics {
  const trace = record.trace;
  const span = measuredSpan(record);
  if (!trace || !span) return EMPTY;

  const { frames } = trace;
  const counts: Record<FrameOutcome, number> = { moved: 0, stale: 0, dropped: 0, "no-update": 0 };
  const moved: number[] = [];
  const latencies: number[] = [];

  frames.begin.forEach((begin, index) => {
    if (begin < span.fromMs || begin > span.toMs) return;
    const outcome = frameOutcome(frames, index);
    counts[outcome]++;
    if (outcome !== "moved") return;
    moved.push(begin);
    const latency = frames.movedAfterMs[index];
    if (typeof latency === "number") latencies.push(latency);
  });

  const displaySwapCount = trace.displaySwaps.filter((t) => t >= span.fromMs && t <= span.toMs).length;
  const displayFrameCount = counts.moved + counts.stale + counts.dropped + counts["no-update"];
  const base = {
    ...EMPTY,
    movedFrameCount: counts.moved,
    staleFrames: counts.stale,
    droppedFrames: counts.dropped,
    noUpdateFrames: counts["no-update"],
    displayFrameCount,
    displaySwapCount,
  };
  if (moved.length < 2) return base;

  const intervals = frameIntervals(moved);
  const sorted = [...intervals].sort((a, b) => a - b);
  const meanInterval = (moved[moved.length - 1]! - moved[0]!) / intervals.length;
  const overBudget = intervals.filter((value) => value > budgetMs * 1.5).length;
  const movedMeanFps = 1000 / meanInterval;
  const p95 = percentile(sorted, 0.95);
  const p99 = percentile(sorted, 0.99);

  return {
    ...base,
    movedMeanFps,
    movedRefreshRatio: movedMeanFps / refreshRateHz,
    movedFramesOverBudget: overBudget,
    movedFramesOverBudgetRatio: overBudget / intervals.length,
    movedP5Fps: 1000 / p95,
    movedP1Fps: 1000 / p99,
    movedMaxIntervalMs: sorted[sorted.length - 1] as number,
    movedLatencyMs: latencies.length ? percentile([...latencies].sort((a, b) => a - b), 0.5) : Number.NaN,
  };
}
