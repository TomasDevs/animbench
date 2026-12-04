import { randomUUID } from "node:crypto";
import type { Combination } from "../types/config.js";
import type { RunEnvironment, RunRecord } from "../types/record.js";
import type { UniversalSettings } from "../probe/universal.js";
import type { SingleRunOutcome } from "./single-run.js";
import { toolVersion } from "../cli/package-info.js";

const TOOL_VERSION = toolVersion();

export interface RecordContext {
  batchId: string;
  cpuSampleIntervalMs?: number;
  batchSeed?: number;
  url: string;
  combination: Combination;
  repetition: number;
  sequence: number;
  environment: RunEnvironment;
  /** Warm-up runs are recorded but never counted. */
  warmup: boolean;
  labels?: Record<string, string>;
  /** Set for runs measured by the tool's own probe. */
  universal?: UniversalSettings;
  traceFrames?: boolean;
  cpuThrottlingRate?: number;
  recordedAt: string;
}

export function buildRunRecord(
  context: RecordContext,
  outcome: SingleRunOutcome,
): RunRecord {
  const record: RunRecord = {
    schema: 1,
    toolVersion: TOOL_VERSION,
    runId: randomUUID(),
    batchId: context.batchId,
    ...(context.batchSeed !== undefined ? { batchSeed: context.batchSeed } : {}),
    recordedAt: context.recordedAt,
    url: context.url,
    combination: context.combination,
    repetition: context.repetition,
    sequence: context.sequence,
    environment: context.environment,
    valid: false,
  };

  if (context.labels) record.labels = context.labels;
  if (context.cpuSampleIntervalMs) record.cpuSampleIntervalMs = context.cpuSampleIntervalMs;
  if (context.universal) record.universal = context.universal;
  if (context.traceFrames) record.traceFrames = true;
  if (context.cpuThrottlingRate) record.cpuThrottlingRate = context.cpuThrottlingRate;

  if (!outcome.ok) {
    record.discardReason = outcome.reason;
    record.discardDetail = outcome.detail;
    return record;
  }

  const { result } = outcome;
  record.timestamps = result.timestamps;
  record.baseline = result.baseline;
  record.meta = result.meta;
  record.startTime = result.startTime;
  record.endTime = result.endTime;
  record.overflowed = result.overflowed;
  if (outcome.cpuSamples) record.cpuSamples = outcome.cpuSamples;
  if (outcome.gpuIdleUtilization !== undefined) record.gpuIdleUtilization = outcome.gpuIdleUtilization;
  if (outcome.trace) record.trace = outcome.trace;

  if (context.warmup) {
    record.discardReason = "warmup";
    return record;
  }

  record.valid = true;
  return record;
}
