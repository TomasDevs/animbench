import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { GroupAggregate } from "../analysis/aggregate.js";

/** Metrics reported per group, and the aggregate shown for each. */
const REPORTED = [
  ["meanIntervalMs", "mean"],
  ["medianIntervalMs", "mean"],
  ["p95IntervalMs", "mean"],
  ["p99IntervalMs", "mean"],
  ["maxIntervalMs", "max"],
  ["meanFps", "mean"],
  ["p5Fps", "mean"],
  ["p1Fps", "mean"],
  ["framesOverBudget", "mean"],
  ["framesOverBudgetRatio", "mean"],
  ["refreshRatio", "mean"],
  ["budgetMs", "median"],
  ["refreshRateHz", "median"],
  ["frameCount", "mean"],
  // Shown so a narrowed measurement is never mistaken for a whole run.
  ["recordedFrameCount", "mean"],
  ["trimmedRatio", "mean"],
  // Empty when the batch ran without CPU sampling.
  ["mainThreadBusyRatio", "mean"],
  ["mainThreadScriptRatio", "mean"],
  ["mainThreadStyleRatio", "mean"],
  ["mainThreadLayoutRatio", "mean"],
  ["mainThreadOtherRatio", "mean"],
  ["rendererCpuRatio", "mean"],
  ["gpuProcessCpuRatio", "mean"],
  ["gpuBusyRatio", "mean"],
  ["gpuIdleRatio", "mean"],
  ["gpuExtraRatio", "mean"],
  ["cpuSampleCount", "mean"],
  // Empty when the batch ran without a trace. From the frames that moved the
  // picture on the display, where the columns above are the main thread's.
  ["movedRefreshRatio", "mean"],
  ["movedMeanFps", "mean"],
  ["movedFramesOverBudget", "mean"],
  ["movedFramesOverBudgetRatio", "mean"],
  ["movedP5Fps", "mean"],
  ["movedP1Fps", "mean"],
  ["movedMaxIntervalMs", "max"],
  ["movedLatencyMs", "median"],
  ["movedFrameCount", "mean"],
  ["staleFrames", "mean"],
  ["droppedFrames", "mean"],
  ["noUpdateFrames", "mean"],
  ["displayFrameCount", "mean"],
  ["displaySwapCount", "mean"],
] as const;

function escapeCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  return Number(value.toFixed(4)).toString();
}

/**
 * Column names come from the data, so a matrix of any shape produces a table
 * without the tool knowing what the parameters mean.
 */
function collectParameterNames(aggregates: readonly GroupAggregate[]): string[] {
  const names = new Set<string>();
  for (const aggregate of aggregates) {
    for (const name of Object.keys(aggregate.combination)) names.add(name);
  }
  return [...names].sort();
}

export function buildCsv(aggregates: readonly GroupAggregate[]): string {
  const parameterNames = collectParameterNames(aggregates);

  const header = [
    // The measuring device and its power come first: they say which
    // conditions a row describes, before any parameter does.
    "deviceModel",
    "deviceCpu",
    "deviceOs",
    "powerSource",
    "lowPowerMode",
    "powerPlan",
    "powerPlanName",
    "display",
    "batteryMin",
    "batteryMax",
    "toolVersion",
    "cpuSampleIntervalMs",
    "traceFrames",
    "cpuThrottlingRate",
    "probe",
    "probeDurationMs",
    "probeSettleMs",
    "page",
    ...parameterNames,
    "runsValid",
    "runsDiscarded",
    "runsWarmup",
    "discardReasons",
    ...REPORTED.map(([metric, aggregate]) => `${metric}_${aggregate}`),
    // Spread across repetitions of the same combination: if this is comparable
    // to the spread between combinations, the comparison means nothing.
    "meanIntervalMs_stdDev",
    "meanFps_min",
    "meanFps_max",
  ];

  const rows = aggregates.map((aggregate) => {
    const discardSummary = Object.entries(aggregate.discardReasons)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");

    return [
      aggregate.device.model,
      aggregate.device.cpu,
      aggregate.device.os,
      aggregate.device.power,
      aggregate.device.lowPowerMode === null ? "" : String(aggregate.device.lowPowerMode),
      aggregate.device.powerPlan ?? "",
      aggregate.powerPlanName ?? "",
      aggregate.device.display,
      aggregate.batteryPercent ? String(aggregate.batteryPercent.min) : "",
      aggregate.batteryPercent ? String(aggregate.batteryPercent.max) : "",
      aggregate.toolVersions.join(" "),
      aggregate.cpuSampleIntervalMs === null ? "" : String(aggregate.cpuSampleIntervalMs),
      aggregate.traceFrames ? "true" : "false",
      aggregate.cpuThrottlingRate === null ? "" : String(aggregate.cpuThrottlingRate),
      aggregate.universal ? "universal" : "built-in",
      aggregate.universal ? String(aggregate.universal.durationMs) : "",
      aggregate.universal ? String(aggregate.universal.settleMs) : "",
      aggregate.page ?? "",
      ...parameterNames.map((name) => aggregate.combination[name] ?? ""),
      String(aggregate.runsValid),
      String(aggregate.runsDiscarded),
      String(aggregate.runsWarmup),
      discardSummary,
      ...REPORTED.map(([metric, aggregate_]) => formatNumber(aggregate.metrics[metric][aggregate_])),
      formatNumber(aggregate.metrics.meanIntervalMs.stdDev),
      formatNumber(aggregate.metrics.meanFps.min),
      formatNumber(aggregate.metrics.meanFps.max),
    ];
  });

  return [header, ...rows].map((row) => row.map(escapeCell).join(",")).join("\n") + "\n";
}

export async function writeCsv(path: string, aggregates: readonly GroupAggregate[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buildCsv(aggregates), "utf8");
}
