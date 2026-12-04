import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { isMissingBrowser, playwrightCliPath, readOwnVersion } from "../src/cli/package-info.js";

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
