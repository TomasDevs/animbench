import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * The physical display the browser draws to. Read from the system, because
 * the page only sees what Playwright emulates: a desktop context reports a
 * screen the size of its viewport and a pixel ratio of 1 on any monitor.
 */
export interface DisplayInfo {
  name: string | null;
  /** As the system presents it, e.g. "2560x1440". */
  resolution: string;
  refreshHz: number | null;
  connection: "internal" | "external" | null;
}

export interface HostInfo {
  platform: string;
  osVersion: string | null;
  /** Vendor model identifier, e.g. "Mac15,12"; null where the OS hides it. */
  model: string | null;
  cpu: string;
  cpuCores: number;
  memoryGb: number;
  /** The main display, or null where the system does not say. */
  display?: DisplayInfo | null;
}

/** One stable label per display, used to keep display conditions apart. */
export function describeDisplay(display: DisplayInfo): string {
  const refresh = display.refreshHz ? `@${display.refreshHz}Hz` : "";
  return [display.name, `${display.resolution}${refresh}`].filter(Boolean).join(" ");
}

/** Picks the main display from `system_profiler SPDisplaysDataType -json`. */
export function parseMacDisplays(json: string): DisplayInfo | null {
  let data: { SPDisplaysDataType?: { spdisplays_ndrvs?: Record<string, string>[] }[] };
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const displays = (data.SPDisplaysDataType ?? []).flatMap((gpu) => gpu.spdisplays_ndrvs ?? []);
  const main = displays.find((display) => display["spdisplays_main"] === "spdisplays_yes") ?? displays[0];
  if (!main) return null;

  const resolution = /(\d+)\s*x\s*(\d+)(?:\s*@\s*([\d.]+)Hz)?/.exec(main["_spdisplays_resolution"] ?? "");
  if (!resolution) return null;
  const connection = main["spdisplays_connection_type"];
  return {
    name: main["_name"] ?? null,
    resolution: `${resolution[1]}x${resolution[2]}`,
    refreshHz: resolution[3] ? Math.round(Number(resolution[3])) : null,
    connection: connection === "spdisplays_internal" ? "internal" : connection ? "external" : null,
  };
}

export interface PowerState {
  source: "ac" | "battery" | "unknown";
  batteryPercent: number | null;
  /** As the OS words it, e.g. "charging", "discharging", "charged". */
  batteryState: string | null;
  /**
   * The system's low power mode, which throttles the CPU and GPU. A run on
   * battery with it on measures that setting, not the battery. Null where the
   * platform does not say.
   */
  lowPowerMode?: boolean | null;
  /**
   * Windows only: the active power plan and the power mode laid over it
   * ("Best performance", "Balanced" ...). Windows keeps a separate mode for
   * mains and for battery; this is the one for the current source.
   */
  powerPlan?: PowerPlan | null;
}

export interface PowerPlan {
  /** As Windows names it, in the system's language, e.g. "Vyvážený". */
  name: string | null;
  guid: string | null;
  /** The power mode, e.g. "best-performance"; an unknown mode keeps its GUID. */
  mode: string | null;
}

/** One stable label per plan, used to keep power conditions apart. */
export function describePowerPlan(plan: PowerPlan): string {
  return [plan.name ?? plan.guid ?? "unknown plan", plan.mode].filter(Boolean).join(" / ");
}

const UNKNOWN_POWER: PowerState = { source: "unknown", batteryPercent: null, batteryState: null };

/** Never throws: a missing tool or permission yields null, not a failed batch. */
async function output(command: string, args: string[], timeout = 5_000): Promise<string | null> {
  try {
    const { stdout } = await run(command, args, { timeout });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * Parses `pmset -g`. Older macOS reports `lowpowermode 0|1`, newer
 * `powermode 0|1|2`, where 1 is low power.
 */
export function parsePmsetLowPower(text: string): boolean | null {
  const mode = /^\s*(lowpowermode|powermode)\s+(\d+)/m.exec(text);
  return mode ? mode[2] === "1" : null;
}

/** Parses `pmset -g batt`. */
export function parsePmset(text: string): PowerState {
  const source = /drawing from 'AC Power'/.test(text)
    ? "ac"
    : /drawing from 'Battery Power'/.test(text)
      ? "battery"
      : "unknown";
  const battery = /\t(\d+)%;\s*([^;]+);/.exec(text);
  return {
    source,
    batteryPercent: battery ? Number(battery[1]) : null,
    batteryState: battery ? (battery[2] as string).trim() : null,
  };
}

/**
 * Parses `Win32_Battery` fields as printed by PowerShell. BatteryStatus 2 is
 * "on AC", per the WMI documentation; 1 means discharging.
 */
export function parseWindowsBattery(text: string): PowerState {
  const charge = /EstimatedChargeRemaining\s*:\s*(\d+)/.exec(text);
  const status = /BatteryStatus\s*:\s*(\d+)/.exec(text);
  if (!charge || !status) return { source: "ac", batteryPercent: null, batteryState: null };
  const code = Number(status[1]);
  return {
    source: code === 1 ? "battery" : "ac",
    batteryPercent: Number(charge[1]),
    batteryState: code === 1 ? "discharging" : code === 2 ? "on AC" : `status ${code}`,
  };
}

/**
 * Power modes (overlay schemes) as Windows 10 and 11 store them. The slider
 * names differ between versions; the GUIDs do not.
 */
const WINDOWS_POWER_MODES: Record<string, string> = {
  "961cc777-2547-4f9d-8174-7d86181b8a7a": "best-power-efficiency",
  "00000000-0000-0000-0000-000000000000": "balanced",
  "3af9b8d9-7c97-431d-ad78-34a8bfea439f": "better-performance",
  "ded574b5-45a0-4f42-8737-46345c09c238": "best-performance",
};

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * One Windows PowerShell 5.1 call for the whole power state, since each call
 * costs about half a second. Every part may fail on its own and then prints
 * nothing, so the parser reads whatever is there.
 *
 * - Energy saver: the WinRT `PowerManager.EnergySaverStatus`, which PowerShell
 *   7 cannot load; hence `powershell`, not `pwsh`.
 * - Plan: WMI `Win32_PowerPlan`, whose name arrives as Unicode; the GUID also
 *   from `powercfg`, whose text is in the console code page.
 * - Mode: the overlay schemes in the registry, one for mains and one for
 *   battery.
 */
export const WINDOWS_POWER_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Get-CimInstance Win32_Battery | Format-List EstimatedChargeRemaining,BatteryStatus",
  "try { 'EnergySaverStatus : ' + [Windows.System.Power.PowerManager,Windows.System.Power,ContentType=WindowsRuntime]::EnergySaverStatus } catch {}",
  "try { $plan = Get-CimInstance -Namespace root\\cimv2\\power -ClassName Win32_PowerPlan -Filter 'IsActive=True' -ErrorAction Stop; 'PowerPlanName : ' + $plan.ElementName; 'PowerPlanId : ' + $plan.InstanceID } catch {}",
  "try { 'ActiveScheme : ' + (powercfg /getactivescheme) } catch {}",
  "try { $modes = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes' -ErrorAction Stop; 'OverlayAc : ' + $modes.ActiveOverlayAcPowerScheme; 'OverlayDc : ' + $modes.ActiveOverlayDcPowerScheme } catch {}",
].join("\n");

function line(text: string, key: string): string | null {
  const match = new RegExp(`^\\s*${key}\\s*:[ \\t]*(.*?)\\s*$`, "m").exec(text);
  return match && match[1] ? match[1] : null;
}

/** Parses the output of `WINDOWS_POWER_SCRIPT`. */
export function parseWindowsPower(text: string): PowerState {
  const battery = parseWindowsBattery(text);

  // Disabled means energy saver cannot be turned on at all, so it is off.
  const saver = line(text, "EnergySaverStatus");
  const lowPowerMode = saver === "On" ? true : saver === "Off" || saver === "Disabled" ? false : null;

  const guid = (GUID.exec(line(text, "PowerPlanId") ?? "") ?? GUID.exec(line(text, "ActiveScheme") ?? ""))?.[0];
  const overlay = line(text, battery.source === "battery" ? "OverlayDc" : "OverlayAc");
  const overlayGuid = overlay ? GUID.exec(overlay)?.[0]?.toLowerCase() : undefined;
  const name = line(text, "PowerPlanName");
  const mode = overlayGuid ? (WINDOWS_POWER_MODES[overlayGuid] ?? overlayGuid) : null;

  return {
    ...battery,
    lowPowerMode,
    powerPlan: name || guid || mode ? { name, guid: guid?.toLowerCase() ?? null, mode } : null,
  };
}

/** Reads `/sys/class/power_supply`, where each supply is a directory. */
async function readLinuxPower(): Promise<PowerState> {
  const base = "/sys/class/power_supply";
  const read = async (path: string) => (await readFile(path, "utf8").catch(() => "")).trim();
  const supplies = await readdir(base).catch(() => [] as string[]);

  let acOnline: boolean | null = null;
  let percent: number | null = null;
  let state: string | null = null;
  for (const supply of supplies) {
    const type = await read(join(base, supply, "type"));
    if (type === "Mains") acOnline = (await read(join(base, supply, "online"))) === "1";
    if (type === "Battery") {
      const capacity = await read(join(base, supply, "capacity"));
      percent = capacity ? Number(capacity) : null;
      state = (await read(join(base, supply, "status"))).toLowerCase() || null;
    }
  }

  const source = acOnline === true ? "ac" : acOnline === false ? "battery" : percent === null ? "ac" : "unknown";
  return { source, batteryPercent: percent, batteryState: state };
}

/**
 * Read before and after every run, outside the measured span. Laptops throttle
 * on battery, so a run's power state is a condition of the measurement, not
 * a detail of the machine.
 */
export async function readPowerState(): Promise<PowerState> {
  switch (process.platform) {
    case "darwin": {
      const [battery, settings] = await Promise.all([output("pmset", ["-g", "batt"]), output("pmset", ["-g"])]);
      if (!battery) return UNKNOWN_POWER;
      return { ...parsePmset(battery), lowPowerMode: settings ? parsePmsetLowPower(settings) : null };
    }
    case "win32": {
      // Encoded, so the script reaches PowerShell without any quoting rules.
      const encoded = Buffer.from(WINDOWS_POWER_SCRIPT, "utf16le").toString("base64");
      const text = await output("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], 15_000);
      return text === null ? UNKNOWN_POWER : parseWindowsPower(text);
    }
    case "linux":
      return readLinuxPower();
    default:
      return UNKNOWN_POWER;
  }
}

async function readModel(): Promise<string | null> {
  switch (process.platform) {
    case "darwin":
      return (await output("sysctl", ["-n", "hw.model"]))?.trim() || null;
    case "linux":
      return (await readFile("/sys/devices/virtual/dmi/id/product_name", "utf8").catch(() => "")).trim() || null;
    case "win32":
      return (
        (await output("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystem).Model"]))?.trim() ||
        null
      );
    default:
      return null;
  }
}

async function readOsVersion(): Promise<string | null> {
  if (process.platform === "darwin") {
    const version = (await output("sw_vers", ["-productVersion"]))?.trim();
    return version ? `macOS ${version}` : null;
  }
  if (process.platform === "linux") {
    const release = await readFile("/etc/os-release", "utf8").catch(() => "");
    return /^PRETTY_NAME="?([^"\n]+)"?/m.exec(release)?.[1] ?? null;
  }
  return os.version() || null;
}

/**
 * Recorded automatically because hand-written labels went wrong once already:
 * a batch measured at 60 Hz carried a "75Hz" label from an earlier setup.
 */
async function readDisplay(): Promise<DisplayInfo | null> {
  if (process.platform !== "darwin") return null;
  const json = await output("system_profiler", ["SPDisplaysDataType", "-json"]);
  return json ? parseMacDisplays(json) : null;
}

export async function readHostInfo(): Promise<HostInfo> {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    osVersion: await readOsVersion(),
    model: await readModel(),
    cpu: cpus[0]?.model.trim() ?? "unknown",
    cpuCores: cpus.length,
    memoryGb: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    display: await readDisplay(),
  };
}
