import { test } from "node:test";
import assert from "node:assert/strict";
import { WINDOWS_POWER_SCRIPT, parseWindowsPower, type PowerState } from "../src/diagnostics/host.js";
import { checkQuality, powerBlocker } from "../src/runner/quality.js";
import { parseConfig } from "../src/config/load.js";
import { aggregateRuns } from "../src/analysis/aggregate.js";
import { buildCsv } from "../src/output/csv.js";
import type { RunRecord } from "../src/types/record.js";

// What the script prints on a laptop on battery with energy saver on, as
// PowerShell 5.1 lays it out: CRLF, a byte order mark, padded Format-List.
const LAPTOP_ON_BATTERY = [
  "﻿",
  "",
  "EstimatedChargeRemaining : 87",
  "BatteryStatus            : 1",
  "",
  "",
  "EnergySaverStatus : On",
  "PowerPlanName : Vyvážený",
  "PowerPlanId : Microsoft:PowerPlan\\{381B4222-F694-41F0-9685-FF5BB260DF2E}",
  "ActiveScheme : Identifikátor GUID schématu napájení: 381b4222-f694-41f0-9685-ff5bb260df2e  (Vyvá~ený)",
  "OverlayAc : ded574b5-45a0-4f42-8737-46345c09c238",
  "OverlayDc : 961cc777-2547-4f9d-8174-7d86181b8a7a",
  "",
].join("\r\n");

test("Windows: energy saver, plan and the battery's power mode are read", () => {
  assert.deepEqual(parseWindowsPower(LAPTOP_ON_BATTERY), {
    source: "battery",
    batteryPercent: 87,
    batteryState: "discharging",
    lowPowerMode: true,
    powerPlan: { name: "Vyvážený", guid: "381b4222-f694-41f0-9685-ff5bb260df2e", mode: "best-power-efficiency" },
  });
});

test("Windows: on mains the mains power mode applies", () => {
  const onMains = LAPTOP_ON_BATTERY.replace("BatteryStatus            : 1", "BatteryStatus            : 2").replace(
    "EnergySaverStatus : On",
    "EnergySaverStatus : Disabled",
  );
  const power = parseWindowsPower(onMains);
  assert.equal(power.source, "ac");
  assert.equal(power.lowPowerMode, false, "Disabled: energy saver cannot be on");
  assert.equal(power.powerPlan?.mode, "best-performance");
});

test("Windows: a desktop without a battery, without WinRT or WMI", () => {
  // Only powercfg answered: the GUID is kept, its localised text is not.
  const power = parseWindowsPower(
    "ActiveScheme : Power Scheme GUID: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (High performance)\r\nOverlayAc : \r\nOverlayDc : \r\n",
  );
  assert.deepEqual(power, {
    source: "ac",
    batteryPercent: null,
    batteryState: null,
    lowPowerMode: null,
    powerPlan: { name: null, guid: "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c", mode: null },
  });
});

test("Windows: an unknown power mode keeps its GUID, nothing at all gives nulls", () => {
  const power = parseWindowsPower("EnergySaverStatus : Off\nOverlayAc : 12345678-1234-1234-1234-123456789abc\n");
  assert.equal(power.lowPowerMode, false);
  assert.deepEqual(power.powerPlan, { name: null, guid: null, mode: "12345678-1234-1234-1234-123456789abc" });
  assert.deepEqual(parseWindowsPower(""), {
    source: "ac",
    batteryPercent: null,
    batteryState: null,
    lowPowerMode: null,
    powerPlan: null,
  });
});

test("Windows: the script survives its encoding for -EncodedCommand", () => {
  const encoded = Buffer.from(WINDOWS_POWER_SCRIPT, "utf16le").toString("base64");
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), WINDOWS_POWER_SCRIPT);
  assert.match(WINDOWS_POWER_SCRIPT, /root\\cimv2\\power/);
  assert.match(WINDOWS_POWER_SCRIPT, /HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes/);
});

const power = (lowPowerMode: boolean | null | undefined): PowerState => ({
  source: "battery",
  batteryPercent: 90,
  batteryState: null,
  ...(lowPowerMode === undefined ? {} : { lowPowerMode }),
});

test("requireLowPowerMode: the batch stops when the mode is wrong or unknown", () => {
  assert.equal(powerBlocker(power(true), { requireLowPowerMode: true }), null);
  assert.equal(powerBlocker(power(false), { requireLowPowerMode: false }), null);
  assert.match(powerBlocker(power(false), { requireLowPowerMode: true }) ?? "", /requires low power mode on, but it is off/);
  assert.match(powerBlocker(power(true), { requireLowPowerMode: false }) ?? "", /requires low power mode off, but it is on/);
  assert.match(powerBlocker(power(null), { requireLowPowerMode: false }) ?? "", /does not report it/);
  assert.match(powerBlocker(power(undefined), { requireLowPowerMode: true }) ?? "", /does not report it/);
  assert.equal(powerBlocker(power(true), {}), null, "no rule, no stop");
});

function record(lowPowerMode: boolean | null, plan?: string): RunRecord {
  const state: PowerState = {
    source: "battery",
    batteryPercent: 90,
    batteryState: "discharging",
    lowPowerMode,
    ...(plan ? { powerPlan: { name: plan, guid: null, mode: "balanced" } } : {}),
  };
  return {
    schema: 1,
    runId: Math.random().toString(36).slice(2),
    batchId: "b",
    recordedAt: "2026-12-06T00:00:00.000Z",
    url: "http://example/",
    combination: { technique: "raf" },
    repetition: 0,
    sequence: 0,
    valid: true,
    timestamps: Array.from({ length: 200 }, (_, i) => (i * 1000) / 60),
    baseline: { frameIntervalMs: 1000 / 60, refreshRateHz: 60 },
    environment: {
      browser: null,
      operatingSystem: null,
      renderer: null,
      hardwareAccelerated: true,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 1,
      power: { start: state, end: state },
    },
  };
}

test("requireLowPowerMode: a run that ended in the other mode is discarded", () => {
  const run = record(true);
  run.environment.power = { start: power(true), end: power(false) };
  assert.equal(checkQuality(run, { requireLowPowerMode: true })?.reason, "power-changed");
  assert.match(checkQuality(run, { requireLowPowerMode: true })?.detail ?? "", /off at the end of the run/);
  assert.equal(checkQuality(record(true), { requireLowPowerMode: true }), null);
});

test("requireLowPowerMode is parsed as a boolean", () => {
  const minimal = { target: { url: "http://localhost/" }, output: { ndjsonPath: "runs.ndjson" } };
  assert.equal(parseConfig(minimal).batch.requireLowPowerMode, undefined);
  assert.equal(parseConfig({ ...minimal, batch: { requireLowPowerMode: true } }).batch.requireLowPowerMode, true);
  assert.equal(parseConfig({ ...minimal, batch: { requireLowPowerMode: false } }).batch.requireLowPowerMode, false);
  assert.throws(() => parseConfig({ ...minimal, batch: { requireLowPowerMode: "on" } }), /requireLowPowerMode must be true or false/);
});

test("runs with and without low power mode, or under different plans, are never grouped together", () => {
  const groups = aggregateRuns([
    record(true),
    record(true),
    record(false),
    record(null),
    record(false, "Vyvážený"),
    record(false, "Vysoký výkon"),
  ]);
  assert.equal(groups.length, 5);
  assert.equal(groups.find((group) => group.device.lowPowerMode === true)?.runsValid, 2);

  const [header, ...rows] = buildCsv(groups).trim().split("\n");
  const columns = (header as string).split(",");
  const cell = (row: string, name: string) => row.split(",")[columns.indexOf(name)];
  assert.deepEqual(rows.map((row) => cell(row, "lowPowerMode")).sort(), ["", "false", "false", "false", "true"]);
  assert.deepEqual(
    rows.map((row) => cell(row, "powerPlan")).sort(),
    ["", "", "", "Vysoký výkon / balanced", "Vyvážený / balanced"],
  );
});
