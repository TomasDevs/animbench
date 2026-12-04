import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { NpxWarningFilter, isMissingBrowser, playwrightCliPath, readOwnVersion, toolVersion } from "../src/cli/package-info.js";
import { buildRunRecord } from "../src/runner/build-record.js";
import { aggregateRuns } from "../src/analysis/aggregate.js";
import { buildCsv } from "../src/output/csv.js";
import type { RunRecord } from "../src/types/record.js";

test("the version is read from the tool's own package.json", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
  assert.equal(readOwnVersion(), manifest.version);
});

test("the bundled layout finds the same package.json", () => {
  // dist/cli.js sits one level below the root, src/cli/ two; both must work.
  assert.equal(readOwnVersion(new URL("../dist/cli.js", import.meta.url).href), readOwnVersion());
});

test("the browser is installed through the Playwright this tool depends on", async () => {
  await access(playwrightCliPath());
});

test("a missing browser is recognised from Playwright's message", () => {
  assert.ok(isMissingBrowser("browserType.launch: Executable doesn't exist at /x/chrome"));
  assert.ok(!isMissingBrowser("net::ERR_NAME_NOT_RESOLVED"));
});

test("a run from source is marked, a run from the bundle carries the bare version", () => {
  const version = readOwnVersion();
  assert.equal(toolVersion(), `${version}+source`);
  assert.equal(toolVersion(new URL("../dist/cli.js", import.meta.url).href), version);
});

test("every record carries the version that measured it", () => {
  const record = buildRunRecord(
    {
      batchId: "b",
      url: "http://example/",
      combination: {},
      repetition: 0,
      sequence: 0,
      environment: {} as RunRecord["environment"],
      warmup: false,
      recordedAt: "2026-12-04T00:00:00.000Z",
    },
    { ok: false, reason: "timeout", detail: "" },
  );
  assert.equal(record.toolVersion, toolVersion());
});

test("versions do not split a group but are listed in the CSV", () => {
  const record = (toolVersion?: string): RunRecord => ({
    schema: 1,
    ...(toolVersion ? { toolVersion } : {}),
    runId: Math.random().toString(36).slice(2),
    batchId: "b",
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
  });
  const groups = aggregateRuns([record("0.2.0"), record("0.2.0"), record()]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.toolVersions, ["0.2.0", "unknown"]);
  const [header, row] = buildCsv(groups).split("\n");
  const column = (header as string).split(",").indexOf("toolVersion");
  assert.equal((row as string).split(",")[column], "0.2.0 unknown");
});

function box(...lines: string[]): string[] {
  return ["\u2554\u2550\u2557", ...lines.map((line) => `\u2551${line}\u2551`), "\u255A\u2550\u255D"];
}

function filtered(lines: string[], close = true): string[] {
  const out: string[] = [];
  const filter = new NpxWarningFilter((line) => out.push(line));
  lines.forEach((line) => filter.line(line));
  if (close) filter.end();
  return out;
}

test("the npx warning is dropped, everything around it kept", () => {
  const warning = box("WARNING: It looks like you are running 'npx playwright install' without first", "installing your project's dependencies.");
  assert.deepEqual(filtered(["before", ...warning, "Downloading Chromium"]), ["before", "Downloading Chromium"]);
});

test("other boxed warnings pass through whole", () => {
  const missing = box("Host system is missing dependencies to run browsers.");
  assert.deepEqual(filtered(missing), missing);
});

test("a box cut off by the end of output is not lost", () => {
  const open = box("something").slice(0, 2);
  assert.deepEqual(filtered(open), open);
});
