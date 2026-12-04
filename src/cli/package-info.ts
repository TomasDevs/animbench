import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The tool's own package.json, found by walking up from this module. The
 * module sits at different depths when run from source (src/cli/) and from
 * the bundle (dist/), so no fixed relative path fits both.
 */
export function readOwnVersion(from: string = import.meta.url): string {
  let directory = dirname(fileURLToPath(from));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name?: string;
        version?: string;
      };
      if (manifest.name === "animbench" && manifest.version) return manifest.version;
    } catch {
      // No readable package.json here; keep walking up.
    }
    const parent = dirname(directory);
    if (parent === directory) return "unknown";
    directory = parent;
  }
}

/**
 * The version written to every run. A run started from a source checkout
 * (through tsx, from the .ts files) may carry changes not yet released, so its
 * version is marked "+source" rather than passed off as the published one.
 */
export function toolVersion(from: string = import.meta.url): string {
  const version = readOwnVersion(from);
  return fileURLToPath(from).endsWith(".ts") ? `${version}+source` : version;
}

/**
 * Playwright's CLI from the copy this tool depends on. A bare
 * `npx playwright install` would fetch the newest Playwright instead and could
 * download a browser build this copy does not launch.
 */
export function playwrightCliPath(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("playwright/package.json")), "cli.js");
}

export function installBrowser(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCliPath(), "install", "chromium"], {
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** Playwright's message when the browser build it expects is not downloaded. */
export function isMissingBrowser(message: string): boolean {
  return /Executable doesn't exist|playwright install/i.test(message);
}
