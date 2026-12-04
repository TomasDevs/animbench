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

/**
 * Drops the one warning Playwright prints whenever its CLI runs from the npx
 * cache: it advises installing a project's dependencies first, which does not
 * apply when animbench itself is the project and installs through its own
 * Playwright. Every other line passes through, other boxed warnings (such as
 * missing system libraries) included. Fed line by line; a box is held back
 * until it closes, then either dropped whole or passed on whole.
 */
export class NpxWarningFilter {
  #box: string[] | null = null;

  constructor(private readonly write: (line: string) => void) {}

  line(text: string): void {
    if (this.#box) {
      this.#box.push(text);
      if (text.startsWith("\u255A")) this.#flush();
      return;
    }
    if (text.startsWith("\u2554")) {
      this.#box = [text];
      return;
    }
    this.write(text);
  }

  /** Passes on a box that never closed rather than losing it. */
  end(): void {
    if (this.#box) this.#box.forEach((line) => this.write(line));
    this.#box = null;
  }

  #flush(): void {
    const box = this.#box ?? [];
    this.#box = null;
    if (box.some((line) => line.includes("running 'npx playwright install' without first"))) return;
    box.forEach((line) => this.write(line));
  }
}

export function installBrowser(): Promise<number> {
  const playwright = JSON.parse(
    readFileSync(join(dirname(playwrightCliPath()), "package.json"), "utf8"),
  ) as { version: string };
  console.log(`Installing Chromium for animbench ${readOwnVersion()} (Playwright ${playwright.version})`);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCliPath(), "install", "chromium"], {
      stdio: ["inherit", "inherit", "pipe"],
    });
    const filter = new NpxWarningFilter((line) => process.stderr.write(`${line}\n`));
    let pending = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      lines.forEach((line) => filter.line(line));
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (pending) filter.line(pending);
      filter.end();
      resolve(code ?? 1);
    });
  });
}

/** Playwright's message when the browser build it expects is not downloaded. */
export function isMissingBrowser(message: string): boolean {
  return /Executable doesn't exist|playwright install/i.test(message);
}
