import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { readEnvironment } from "./diagnostics/environment.js";
import { openForBatch } from "./diagnostics/gpu-usage.js";
import { readGpuStatus, type GpuStatus } from "./diagnostics/gpu.js";
import { describeDisplay, describePowerPlan, type HostInfo, type PowerState } from "./diagnostics/host.js";
import { buildRunRecord } from "./runner/build-record.js";
import { measureOnce } from "./runner/single-run.js";
import { withTarget, type TargetOptions } from "./runner/target.js";
import { NdjsonWriter, installInterruptHandler, readNdjson } from "./output/ndjson.js";
import { aggregateRuns } from "./analysis/aggregate.js";
import { parseAggregateArgs } from "./cli/aggregate-args.js";
import { computeRunMetrics } from "./analysis/metrics.js";
import { ConfigError, loadConfig } from "./config/load.js";
import { runBatch } from "./runner/batch.js";
import { writeCsv } from "./output/csv.js";
import { DEFAULT_BROWSER, DEFAULT_TIMING } from "./types/config.js";
import type { UniversalSettings } from "./probe/universal.js";
import { throttlingFromArgs, universalFromArgs } from "./cli/universal-args.js";
import { throttleCpu } from "./runner/cpu-throttling.js";
import { installBrowser, isMissingBrowser, readOwnVersion, toolVersion } from "./cli/package-info.js";
import type { RunEnvironment, RunRecord } from "./types/record.js";

function printGpuStatus(status: GpuStatus): void {
  const { features, renderer, missing, accelerated } = status;

  console.log("Renderer: ", renderer ?? "unknown");
  console.log("");
  console.log("Graphics feature status");
  for (const [name, value] of Object.entries(features).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${/^enabled/.test(value) ? "[on]" : "[  ]"} ${name}: ${value}`);
  }
  console.log("");

  if (accelerated) {
    console.log("OK: compositing and rasterization run on the GPU.");
    return;
  }
  console.log(`FAILED: ${missing.join(", ")}`);
  console.log("Measurements taken in this browser are not comparable.");
}

/** The query parameters of a run become its grouping key during aggregation. */
function combinationFromUrl(url: string): Record<string, string> {
  const combination: Record<string, string> = {};
  for (const [name, value] of new URL(url).searchParams) combination[name] = value;
  return combination;
}

/**
 * Accepts an http(s) address or a path to a local file. A query string on a
 * file path is kept: pathToFileURL would escape the "?" into the filename.
 */
function resolveTarget(target: string): string {
  if (/^[a-z]+:\/\//i.test(target)) return target;

  const queryStart = target.indexOf("?");
  if (queryStart === -1) return pathToFileURL(target).toString();

  const fileUrl = pathToFileURL(target.slice(0, queryStart));
  fileUrl.search = target.slice(queryStart + 1);
  return fileUrl.toString();
}

/** Sampling interval used by `run --cpu`; a batch sets its own in the config. */
const RUN_CPU_SAMPLE_INTERVAL_MS = 1000;

/** `--android [--serial <id>]` switches a command from this machine to a phone. */
function targetFromArgs(args: string[]): TargetOptions {
  const serialIndex = args.indexOf("--serial");
  const serial = serialIndex === -1 ? undefined : args[serialIndex + 1];
  return {
    target: args.includes("--android") ? "android" : "desktop",
    ...(serial ? { deviceSerial: serial } : {}),
  };
}

async function commandRun(
  target: string,
  targetOptions: TargetOptions,
  ndjsonPath?: string,
  sampleCpu = false,
  universal?: UniversalSettings,
  traceFrames = false,
  cpuThrottlingRate?: number,
): Promise<void> {
  const url = resolveTarget(target);
  const batchId = randomUUID();
  console.log(`Running ${url}`);
  if (cpuThrottlingRate) console.log(`CPU slowed ${cpuThrottlingRate}x over DevTools (negative control)`);
  if (universal) {
    console.log(
      `Universal probe: ${universal.durationMs} ms recorded, ` +
        `${universal.settleMs} ms after the load event`,
    );
  }

  const writer = ndjsonPath ? new NdjsonWriter(ndjsonPath) : undefined;
  const removeInterruptHandler = writer ? installInterruptHandler(writer) : undefined;

  try {
    const outcome = await withTarget({ ...targetOptions, appUrl: url }, async (device) => {
      const { page } = device;
      const base = await readEnvironment(device, DEFAULT_BROWSER.viewport);
      const timing = {
        ...DEFAULT_TIMING,
        ...(sampleCpu ? { cpuSampleIntervalMs: RUN_CPU_SAMPLE_INTERVAL_MS } : {}),
        ...(traceFrames ? { traceFrames: true } : {}),
      };
      const gpu = await openForBatch(device.kind, sampleCpu, page.context().browser());
      const powerStart = await device.readPower();
      const throttling = cpuThrottlingRate ? await throttleCpu(page, cpuThrottlingRate) : null;
      const measured = await measureOnce(page, url, timing, gpu.reader, universal ? { universal } : {}).finally(
        async () => {
          gpu.reader?.close();
          await throttling?.release();
        },
      );
      const powerEnd = await device.readPower();

      const environment: RunEnvironment = {
        ...base,
        viewport: measured.ok
          ? { width: measured.viewport.width, height: measured.viewport.height }
          : DEFAULT_BROWSER.viewport,
        devicePixelRatio: measured.ok ? measured.viewport.devicePixelRatio : null,
        ...(measured.ok ? { screen: measured.viewport.screen } : {}),
        power: { start: powerStart, end: powerEnd },
        gpuUsageScope: gpu.available ? (gpu.reader?.scope ?? null) : null,
      };
      return { measured, environment, accelerated: base.hardwareAccelerated };
    });

    if (!outcome.accelerated) {
      console.log("WARNING: hardware acceleration not confirmed; results are not comparable.");
    }

    const record = buildRunRecord(
      {
        batchId,
        ...(sampleCpu ? { cpuSampleIntervalMs: RUN_CPU_SAMPLE_INTERVAL_MS } : {}),
        url,
        combination: combinationFromUrl(url),
        repetition: 0,
        sequence: 0,
        environment: outcome.environment,
        warmup: false,
        ...(universal ? { universal } : {}),
        ...(traceFrames ? { traceFrames: true } : {}),
        ...(cpuThrottlingRate ? { cpuThrottlingRate } : {}),
        recordedAt: new Date().toISOString(),
      },
      outcome.measured,
    );

    await writer?.write(record);

    if (!outcome.measured.ok) {
      console.log(`DISCARDED (${outcome.measured.reason}): ${outcome.measured.detail}`);
      process.exitCode = 1;
    } else {
      const { result } = outcome.measured;
      console.log("");
      console.log(`Frames:        ${result.timestamps.length}`);
      console.log(`Duration:      ${(result.endTime - result.startTime).toFixed(1)} ms`);
      console.log(
        `Baseline:      ${result.baseline.frameIntervalMs.toFixed(3)} ms ` +
          `(${result.baseline.refreshRateHz.toFixed(1)} Hz)`,
      );
      console.log(`Meta:          ${JSON.stringify(result.meta)}`);

      const trace = outcome.measured.trace;
      const metrics = trace ? computeRunMetrics(record) : null;
      if (trace && metrics) {
        const span = metrics.trimmed ? "steady-state window" : "whole run";
        console.log("");
        console.log(`Over the ${span}:`);
        console.log(
          `  main thread  ${metrics.meanFps.toFixed(1)} fps, refresh ratio ${metrics.refreshRatio.toFixed(3)} ` +
            `(probe, ${metrics.frameCount} frames)`,
        );
        console.log(
          `  display      ${metrics.movedMeanFps.toFixed(1)} fps, refresh ratio ${metrics.movedRefreshRatio.toFixed(3)} ` +
            `(trace, ${metrics.movedFrameCount} of ${metrics.displayFrameCount} frames moved, ` +
            `${metrics.displaySwapCount} display swaps)`,
        );
        console.log(
          `  not moved    ${metrics.staleFrames} stale, ${metrics.droppedFrames} dropped, ` +
            `${metrics.noUpdateFrames} without update; latency ${metrics.movedLatencyMs.toFixed(1)} ms; ` +
            `trace ${(trace.bytes / 1e6).toFixed(1)} MB`,
        );
      }

      const samples = outcome.measured.cpuSamples;
      if (samples && samples.length >= 2) {
        const first = samples[0]!;
        const last = samples[samples.length - 1]!;
        const span = last.t - first.t;
        const task = last.mainThread.taskMs - first.mainThread.taskMs;
        const gpu = samples.map((sample) => sample.gpuUtilization).filter((v): v is number => typeof v === "number");
        console.log(
          `CPU samples:   ${samples.length} over ${(span / 1000).toFixed(1)} s, ` +
            `main thread busy ${((task / span) * 100).toFixed(0)} %` +
            (gpu.length ? `, GPU ${(gpu.reduce((a, b) => a + b, 0) / gpu.length).toFixed(0)} %` : "") +
            " (whole run, ramp included)",
        );
      }
    }

    if (ndjsonPath) console.log(`Written to ${ndjsonPath}`);
  } finally {
    removeInterruptHandler?.();
    await writer?.close();
  }
}

/** Several files merge the devices they were measured on into one table. */
async function commandAggregate(
  ndjsonPaths: string[],
  csvPath: string,
  batchId?: string,
): Promise<void> {
  const records: RunRecord[] = [];
  for (const ndjsonPath of ndjsonPaths) {
    const read = await readNdjson(ndjsonPath);
    if (read.malformedLines.length > 0) {
      console.log(
        `WARNING: ${ndjsonPath}: ${read.malformedLines.length} unreadable line(s): ` +
          read.malformedLines.join(", "),
      );
    }
    records.push(...read.records);
  }
  const sources = ndjsonPaths.join(", ");
  if (records.length === 0) {
    console.log(`No runs found in ${sources}`);
    process.exitCode = 1;
    return;
  }

  const aggregates = aggregateRuns(records, batchId ? { batchId } : {});
  if (aggregates.length === 0) {
    console.log(`No runs in ${sources} belong to batch ${batchId}`);
    process.exitCode = 1;
    return;
  }
  await writeCsv(csvPath, aggregates);

  const valid = aggregates.reduce((total, group) => total + group.runsValid, 0);
  const discarded = aggregates.reduce((total, group) => total + group.runsDiscarded, 0);
  const warmup = aggregates.reduce((total, group) => total + group.runsWarmup, 0);
  const counted = aggregates.reduce((total, group) => total + group.runsTotal, 0);
  console.log(
    `${counted} run(s), ${valid} valid, ${discarded} discarded, ${warmup} warm-up` +
      (batchId ? ` (batch ${batchId})` : ""),
  );
  console.log(`${aggregates.length} combination(s) written to ${csvPath}`);

  // Only worth naming the device when the table mixes several.
  const conditions = new Set(aggregates.map((group) => JSON.stringify(group.device)));
  for (const group of aggregates) {
    const parameters =
      [
        group.page,
        ...Object.entries(group.combination).map(([k, v]) => `${k}=${v}`),
        group.traceFrames ? "[trace]" : null,
        group.cpuThrottlingRate ? `[cpu ${group.cpuThrottlingRate}x slower]` : null,
      ]
        .filter(Boolean)
        .join(" ") || "(no parameters)";
    const condition = [
      group.device.model,
      group.device.power,
      group.device.lowPowerMode ? "low power mode" : null,
      group.device.powerPlan,
    ]
      .filter(Boolean)
      .join(", ");
    const label = conditions.size > 1 ? `[${condition}] ${parameters}` : parameters;
    const discards = Object.entries(group.discardReasons)
      .map(([reason, count]) => `${reason}:${count}`)
      .join(" ");
    const summary =
      group.runsValid === 0
        ? "no valid runs"
        : `fps=${group.metrics.meanFps.mean.toFixed(1)}  ` +
          `p1=${group.metrics.p1Fps.mean.toFixed(1)}  ` +
          `over=${group.metrics.framesOverBudget.mean.toFixed(1)}` +
          (Number.isFinite(group.metrics.movedMeanFps.mean)
            ? `  display=${group.metrics.movedMeanFps.mean.toFixed(1)}  ` +
              `display-p1=${group.metrics.movedP1Fps.mean.toFixed(1)}`
            : "") +
          (Number.isFinite(group.metrics.mainThreadBusyRatio.mean)
            ? `  main=${(group.metrics.mainThreadBusyRatio.mean * 100).toFixed(0)}%`
            : "") +
          (Number.isFinite(group.metrics.gpuBusyRatio.mean)
            ? `  gpu=${(group.metrics.gpuBusyRatio.mean * 100).toFixed(0)}%`
            : "");

    console.log(
      `  ${label}  n=${group.runsValid}  ${summary}` +
        (discards ? `  discarded[${discards}]` : ""),
    );
  }
}

function describeHost(host: HostInfo): string {
  const display = host.display
    ? `display ${describeDisplay(host.display)}${host.display.connection ? ` (${host.display.connection})` : ""}`
    : null;
  return [host.model, host.cpu, `${host.cpuCores} cores`, `${host.memoryGb} GB`, host.osVersion, display]
    .filter(Boolean)
    .join(", ");
}

function describePower(power: PowerState): string {
  const source = { ac: "mains", battery: "on battery", unknown: "unknown" }[power.source];
  const battery =
    power.batteryPercent === null ? "" : `, battery ${power.batteryPercent} % (${power.batteryState})`;
  const saver =
    power.lowPowerMode === true
      ? ", LOW POWER MODE ON"
      : power.lowPowerMode === false
        ? ", low power mode off"
        : ", low power mode not reported";
  const sources = power.lowPowerModeSources
    ? ` (${Object.entries(power.lowPowerModeSources)
        .map(([name, value]) => `${name} ${value}`)
        .join(", ")})`
    : "";
  const plan = power.powerPlan ? `, plan ${describePowerPlan(power.powerPlan)}` : "";
  return `${source}${battery}${saver}${sources}${plan}`;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  return minutes > 0 ? `${minutes}m ${totalSeconds % 60}s` : `${totalSeconds}s`;
}

async function commandBatch(configPath: string): Promise<void> {
  const config = await loadConfig(configPath);
  const startedAt = Date.now();

  console.log(`Tool:     animbench ${toolVersion()}`);
  console.log(`Target:   ${config.target.url}`);
  const universal = config.target.universal;
  console.log(
    universal
      ? `Probe:    universal, ${universal.durationMs} ms recorded, ${universal.settleMs} ms after the load event`
      : "Probe:    built into the page",
  );
  const trace = config.timing.traceFrames;
  if (trace) {
    console.log(
      trace === "both"
        ? "Trace:    every combination measured with and without a trace, shuffled together"
        : "Trace:    recorded in every run",
    );
  }
  if (config.browser.cpuThrottlingRate) {
    console.log(`CPU:      slowed ${config.browser.cpuThrottlingRate}x over DevTools (negative control)`);
  }
  console.log(`Output:   ${config.output.ndjsonPath}`);
  console.log("");

  const thinSamples: string[] = [];

  const summary = await runBatch(config, ({ sequence, total, record }) => {
    // Read from the first record: on Android the machine and its power are
    // the phone's, which only the running target knows.
    const { host, power, capabilities } = record.environment;
    if (sequence === 0 && host) console.log(`Machine:  ${describeHost(host)}`);
    if (sequence === 0 && power) {
      console.log(`Power:    ${describePower(power.start)}`);
      if (power.start.lowPowerMode && config.batch.requireLowPowerMode !== true) {
        console.log("WARNING:  low power mode throttles the machine; turn it off unless it is what you measure");
      }
    }
    if (sequence === 0) {
      // Shown at once: on an adaptive display a wrong rate is the first thing
      // to catch, and the batch should be stopped before hours are spent.
      const hz = record.baseline?.refreshRateHz;
      const expected = config.batch.expectedRefreshRateHz;
      if (hz !== undefined) {
        console.log(`Display:  ${hz.toFixed(1)} Hz measured${expected ? `, ${expected} Hz expected` : ", not enforced"}`);
      }
      const awake = record.environment.keepAwake;
      console.log(
        awake ? `Sleep:    blocked (${awake})` : "WARNING:  sleep could not be blocked; keep the machine awake by hand",
      );
    }
    if (sequence === 0 && capabilities) {
      const mark = (available: boolean) => (available ? "yes" : "NO");
      console.log(
        `CDP:      GPU status ${mark(capabilities.gpuStatus)}, ` +
          `main-thread metrics ${mark(capabilities.mainThreadMetrics)}, ` +
          `process CPU ${mark(capabilities.processCpu)}` +
          (capabilities.gpuUtilization !== undefined
            ? `, GPU usage ${mark(capabilities.gpuUtilization)}${record.environment.gpuUsageScope ? ` (${record.environment.gpuUsageScope})` : ""}`
            : ""),
      );
      console.log("");
    }

    const label =
      [
        ...Object.entries(record.combination).map(([k, v]) => `${k}=${v}`),
        record.traceFrames ? "[trace]" : null,
      ]
        .filter(Boolean)
        .join(" ") || "(no parameters)";
    const position = String(sequence + 1).padStart(String(total).length, " ");

    if (!record.valid) {
      console.log(`[${position}/${total}] ${label}  discarded: ${record.discardReason}`);
      return;
    }

    // Reported as the batch runs: a thin window is worth knowing about while
    // there is still time to widen it, not once the analysis is under way.
    const metrics = computeRunMetrics(record);
    const measured = metrics?.frameCount ?? record.timestamps?.length ?? 0;
    const window = metrics?.trimmed ? ` in window, ${measured} of ${metrics.recordedFrameCount}` : "";
    const warning = metrics?.unreliablePercentiles.length
      ? `  [too few samples for ${metrics.unreliablePercentiles.join(", ")}]`
      : "";

    const display =
      metrics && Number.isFinite(metrics.movedRefreshRatio)
        ? `, display ${metrics.movedMeanFps.toFixed(1)} fps (${metrics.movedFrameCount} moved)`
        : "";

    if (warning) thinSamples.push(`${label} (${measured} samples)`);
    console.log(`[${position}/${total}] ${label}  ${measured} frames${window}${display}${warning}`);
  });

  console.log("");
  console.log(`Batch ${summary.batchId}`);
  if (summary.seed !== undefined) console.log(`Seed:     ${summary.seed}`);
  console.log(
    `Runs:     ${summary.total} planned, ${summary.valid} valid, ` +
      `${summary.discarded} discarded, ${summary.warmup} warm-up`,
  );
  for (const [reason, count] of Object.entries(summary.discardReasons)) {
    console.log(`            ${reason}: ${count}`);
  }
  console.log(`Elapsed:  ${formatDuration(Date.now() - startedAt)}`);

  if (thinSamples.length > 0) {
    console.log("");
    console.log(`WARNING: ${thinSamples.length} run(s) had too few samples for some percentiles.`);
    for (const entry of [...new Set(thinSamples)].slice(0, 5)) console.log(`  ${entry}`);
    console.log("Widen the measured window for those combinations.");
  }

  if (summary.abortedAfter) {
    console.log("");
    console.log(`ABORTED after run ${summary.abortedAfter.sequence + 1}: ${summary.abortedAfter.error}`);
    process.exitCode = 1;
  }

  if (config.output.csvPath) {
    console.log("");
    await commandAggregate([config.output.ndjsonPath], config.output.csvPath, summary.batchId);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  if (command === "--version" || command === "-v" || command === "version") {
    console.log(readOwnVersion());
    return;
  }

  if (command === "install-browser") {
    process.exitCode = await installBrowser();
    return;
  }

  if (command === "check-gpu") {
    const verdict = await withTarget(targetFromArgs(rest), async ({ page }) => {
      const browser = page.context().browser();
      if (!browser) throw new Error("no browser to inspect");
      return readGpuStatus(browser);
    });
    printGpuStatus(verdict);
    if (!verdict.accelerated) process.exitCode = 1;
    return;
  }

  if (command === "run") {
    const target = rest[0];
    if (!target) {
      console.log(
        "Usage: animbench run <url-or-file> [--out <file.ndjson>] [--cpu] [--android [--serial <id>]]\n" +
          "                     [--universal [--duration <ms>] [--settle <ms>]] [--trace] [--cpu-throttle <rate>]",
      );
      process.exitCode = 1;
      return;
    }
    const outIndex = rest.indexOf("--out");
    const ndjsonPath = outIndex === -1 ? undefined : rest[outIndex + 1];
    if (outIndex !== -1 && !ndjsonPath) {
      console.log("--out requires a file path");
      process.exitCode = 1;
      return;
    }
    const universal = universalFromArgs(rest);
    if (typeof universal === "string") {
      console.log(universal);
      process.exitCode = 1;
      return;
    }
    const throttling = throttlingFromArgs(rest);
    if (typeof throttling === "string") {
      console.log(throttling);
      process.exitCode = 1;
      return;
    }
    await commandRun(
      target,
      targetFromArgs(rest),
      ndjsonPath,
      rest.includes("--cpu"),
      universal,
      rest.includes("--trace"),
      throttling,
    );
    return;
  }

  if (command === "aggregate") {
    const parsed = parseAggregateArgs(rest);
    if (typeof parsed === "string") {
      console.log(parsed);
      process.exitCode = 1;
      return;
    }
    await commandAggregate(parsed.ndjsonPaths, parsed.csvPath, parsed.batchId);
    return;
  }

  if (command === "batch") {
    const configPath = rest[0];
    if (!configPath) {
      console.log("Usage: animbench batch <config.json>");
      process.exitCode = 1;
      return;
    }
    await commandBatch(configPath);
    return;
  }

  console.log(`animbench ${readOwnVersion()}`);
  console.log("");
  console.log("Usage: animbench <command>");
  console.log("  install-browser                    download the Chromium build this version uses");
  console.log("  check-gpu                          verify hardware acceleration");
  console.log("  run <url-or-file> [--out <file>] [--cpu]   measure a single run");
  console.log("      [--universal [--duration <ms>] [--settle <ms>]]   any page, without the contract");
  console.log("      [--trace]                      record the frames the compositor produced");
  console.log("      [--cpu-throttle <rate>]        slow the CPU, as a negative control");
  console.log("  batch <config.json>                measure a matrix of combinations");
  console.log("  aggregate <file.ndjson>... <file.csv> [--batch <id>]   summarise recorded runs");
  console.log("  --version                          print the version");
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ConfigError) console.error(`Config error: ${message}`);
  else if (isMissingBrowser(message)) {
    console.error("Chromium for this version of animbench is not installed. Run:");
    console.error("");
    console.error("  animbench install-browser");
  } else console.error(message);
  process.exitCode = 1;
});
