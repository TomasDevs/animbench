import { DEFAULT_UNIVERSAL, type UniversalSettings } from "../probe/universal.js";

/**
 * `--universal [--duration <ms>] [--settle <ms>]`. Returns undefined without
 * `--universal`, the settings with it, or a message for a malformed value.
 */
export function universalFromArgs(args: string[]): UniversalSettings | undefined | string {
  if (!args.includes("--universal")) {
    const stray = ["--duration", "--settle"].find((flag) => args.includes(flag));
    return stray ? `${stray} applies only with --universal` : undefined;
  }

  const read = (flag: string, fallback: number, minimum: number): number | string => {
    const index = args.indexOf(flag);
    if (index === -1) return fallback;
    const raw = args[index + 1];
    const value = Number(raw);
    if (raw === undefined || !Number.isInteger(value) || value < minimum) {
      return `${flag} requires a whole number of milliseconds${minimum > 0 ? ` of at least ${minimum}` : ""}`;
    }
    return value;
  };

  const durationMs = read("--duration", DEFAULT_UNIVERSAL.durationMs, 1000);
  if (typeof durationMs === "string") return durationMs;
  const settleMs = read("--settle", DEFAULT_UNIVERSAL.settleMs, 0);
  if (typeof settleMs === "string") return settleMs;
  return { durationMs, settleMs };
}
