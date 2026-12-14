import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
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
   * Windows only: what each source of the low power mode said, raw, because
   * they disagree between Windows versions. `lowPowerMode` is on when any of
   * them says so. Keys: `winrt` (PowerManager.EnergySaverStatus),
   * `systemStatusFlag` (GetSystemPowerStatus), `energySaverStatus`
   * (GUID_ENERGY_SAVER_STATUS, 0 off, 1 standard, 2 high savings) and
   * `effectivePowerMode` (what Windows actually applies).
   */
  lowPowerModeSources?: Record<string, string>;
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

/** The plan for people to read, e.g. "Rovnováha / best-performance". */
export function describePowerPlan(plan: PowerPlan): string {
  return [plan.name ?? plan.guid ?? "unknown plan", plan.mode].filter(Boolean).join(" / ");
}

/**
 * The plan as part of a group key: by its GUID, which neither the system's
 * language nor whether its name could be read changes (0.2.1 read no name
 * where WMI needs administrator rights).
 */
export function powerPlanKey(plan: PowerPlan): string {
  return [plan.guid ?? plan.name ?? "unknown plan", plan.mode].filter(Boolean).join(" / ");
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
 * Win32 calls PowerShell has no cmdlet for, compiled once into a library in
 * the temp folder and then only loaded: compiling takes about a second, and
 * the power state is read twice per run.
 *
 * - `GetSystemPowerStatus`: SystemStatusFlag, which Microsoft names as the way
 *   for applications to see the Windows 11 24H2 Energy Saver.
 * - `GUID_ENERGY_SAVER_STATUS`: the Energy Saver level, delivered to a
 *   callback right after registering.
 * - `PowerRegisterForEffectivePowerModeNotifications`: the mode Windows
 *   actually applies, likewise through a callback.
 * - `PowerGetActiveScheme` and `PowerReadFriendlyName`: the plan and its name
 *   in UTF-16, where WMI needs administrator rights on Windows 11 and powercfg
 *   prints in the console code page.
 *
 * Every method returns -1 or null on failure instead of throwing.
 */
export const WINDOWS_POWER_HELPER = String.raw`using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class AnimbenchPower {
  [StructLayout(LayoutKind.Sequential)]
  struct SystemPowerStatus { public byte AcLineStatus; public byte BatteryFlag; public byte BatteryLifePercent; public byte SystemStatusFlag; public uint BatteryLifeTime; public uint BatteryFullLifeTime; }
  [DllImport("kernel32.dll")] static extern bool GetSystemPowerStatus(out SystemPowerStatus status);
  public static int StatusFlag() { SystemPowerStatus status; return GetSystemPowerStatus(out status) ? status.SystemStatusFlag : -1; }

  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint SettingCallback(IntPtr context, uint type, IntPtr setting);
  [StructLayout(LayoutKind.Sequential)] struct Subscription { public SettingCallback Callback; public IntPtr Context; }
  [DllImport("powrprof.dll")] static extern uint PowerSettingRegisterNotification(ref Guid setting, uint flags, ref Subscription recipient, out IntPtr handle);
  [DllImport("powrprof.dll")] static extern uint PowerSettingUnregisterNotification(IntPtr handle);
  public static int EnergySaver() {
    int result = -1; var done = new ManualResetEvent(false);
    SettingCallback callback = (context, type, setting) => {
      // POWERBROADCAST_SETTING: the setting's GUID, the data length, the data.
      if (type == 0x8013 && setting != IntPtr.Zero && Marshal.ReadInt32(setting, 16) >= 4) { result = Marshal.ReadInt32(setting, 20); done.Set(); }
      return 0;
    };
    var recipient = new Subscription { Callback = callback, Context = IntPtr.Zero };
    var guid = new Guid("550e8400-e29b-41d4-a716-446655440000");
    IntPtr handle;
    if (PowerSettingRegisterNotification(ref guid, 2, ref recipient, out handle) != 0) return -1;
    done.WaitOne(1000);
    PowerSettingUnregisterNotification(handle);
    GC.KeepAlive(callback);
    return result;
  }

  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void ModeCallback(int mode, IntPtr context);
  [DllImport("powrprof.dll")] static extern int PowerRegisterForEffectivePowerModeNotifications(uint version, ModeCallback callback, IntPtr context, out IntPtr handle);
  [DllImport("powrprof.dll")] static extern int PowerUnregisterFromEffectivePowerModeNotifications(IntPtr handle);
  public static int EffectiveMode() {
    int result = -1; var done = new ManualResetEvent(false);
    ModeCallback callback = (mode, context) => { result = mode; done.Set(); };
    IntPtr handle;
    if (PowerRegisterForEffectivePowerModeNotifications(2, callback, IntPtr.Zero, out handle) != 0 &&
        PowerRegisterForEffectivePowerModeNotifications(1, callback, IntPtr.Zero, out handle) != 0) return -1;
    done.WaitOne(1000);
    PowerUnregisterFromEffectivePowerModeNotifications(handle);
    GC.KeepAlive(callback);
    return result;
  }

  [DllImport("powrprof.dll")] static extern uint PowerGetActiveScheme(IntPtr root, out IntPtr scheme);
  [DllImport("powrprof.dll")] static extern uint PowerReadFriendlyName(IntPtr root, ref Guid scheme, IntPtr subgroup, IntPtr setting, byte[] buffer, ref uint size);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  public static string ActivePlan() {
    IntPtr pointer;
    if (PowerGetActiveScheme(IntPtr.Zero, out pointer) != 0) return null;
    var scheme = (Guid)Marshal.PtrToStructure(pointer, typeof(Guid));
    LocalFree(pointer);
    uint size = 0;
    PowerReadFriendlyName(IntPtr.Zero, ref scheme, IntPtr.Zero, IntPtr.Zero, null, ref size);
    if (size == 0) return scheme.ToString();
    var buffer = new byte[size];
    if (PowerReadFriendlyName(IntPtr.Zero, ref scheme, IntPtr.Zero, IntPtr.Zero, buffer, ref size) != 0) return scheme.ToString();
    return scheme.ToString() + " " + Encoding.Unicode.GetString(buffer).TrimEnd((char)0);
  }
}`;

const HELPER_DLL = `animbench-power-${createHash("sha256").update(WINDOWS_POWER_HELPER).digest("hex").slice(0, 12)}.dll`;

/**
 * One Windows PowerShell 5.1 call for the whole power state, since each call
 * costs about half a second. Every part may fail on its own and then prints
 * nothing, so the parser reads whatever is there.
 *
 * - Energy saver: the WinRT `PowerManager.EnergySaverStatus`, which PowerShell
 *   7 cannot load (hence `powershell`, not `pwsh`), and the helper above. On
 *   Windows 11 25H2 WinRT said Off with Energy Saver on.
 * - Plan: WMI `Win32_PowerPlan`, the helper, and `powercfg`, whose text is in
 *   the console code page.
 * - Mode: the overlay schemes in the registry, one for mains and one for
 *   battery.
 */
export const WINDOWS_POWER_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "Get-CimInstance Win32_Battery | Format-List EstimatedChargeRemaining,BatteryStatus",
  "try { 'EnergySaverStatus : ' + [Windows.System.Power.PowerManager,Windows.System.Power,ContentType=WindowsRuntime]::EnergySaverStatus } catch {}",
  "$helper = @'",
  WINDOWS_POWER_HELPER,
  "'@",
  "try {",
  `  $dll = Join-Path $env:TEMP '${HELPER_DLL}'`,
  "  if (-not (Test-Path $dll)) { Add-Type -TypeDefinition $helper -OutputAssembly $dll -OutputType Library -ErrorAction Stop }",
  "  try { Add-Type -Path $dll -ErrorAction Stop } catch { Remove-Item $dll -ErrorAction SilentlyContinue; throw }",
  "  'SystemStatusFlag : ' + [AnimbenchPower]::StatusFlag()",
  "  'EnergySaverLevel : ' + [AnimbenchPower]::EnergySaver()",
  "  'EffectivePowerMode : ' + [AnimbenchPower]::EffectiveMode()",
  "  'ActivePlan : ' + [AnimbenchPower]::ActivePlan()",
  "} catch { 'HelperError : ' + $_.Exception.Message }",
  "try { $plan = Get-CimInstance -Namespace root\\cimv2\\power -ClassName Win32_PowerPlan -Filter 'IsActive=True' -ErrorAction Stop; 'PowerPlanName : ' + $plan.ElementName; 'PowerPlanId : ' + $plan.InstanceID } catch {}",
  "try { 'ActiveScheme : ' + (powercfg /getactivescheme) } catch {}",
  "try { $modes = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes' -ErrorAction Stop; 'OverlayAc : ' + $modes.ActiveOverlayAcPowerScheme; 'OverlayDc : ' + $modes.ActiveOverlayDcPowerScheme } catch {}",
].join("\n");

function line(text: string, key: string): string | null {
  const match = new RegExp(`^\\s*${key}\\s*:[ \\t]*(.*?)\\s*$`, "m").exec(text);
  return match && match[1] ? match[1] : null;
}

/** EFFECTIVE_POWER_MODE; 0 is also Energy Saver's high savings, 1 its standard level. */
const EFFECTIVE_POWER_MODES = [
  "battery-saver",
  "better-battery",
  "balanced",
  "high-performance",
  "max-performance",
  "game-mode",
  "mixed-reality",
];

/** A number the helper printed; its -1 means the call failed. */
function reading(text: string, key: string): number | null {
  const value = line(text, key);
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

/** A name only when it survived its encoding. */
function readable(name: string | null | undefined): string | null {
  return name && !name.includes("\uFFFD") ? name : null;
}

/** Parses the output of `WINDOWS_POWER_SCRIPT`. */
export function parseWindowsPower(text: string): PowerState {
  const battery = parseWindowsBattery(text);

  // Any source that says on wins: on Windows 11 25H2 WinRT said Off while
  // Energy Saver was on. Disabled means it cannot be turned on, so it is off.
  // Effective mode 1 is Energy Saver's standard level and also just the "best
  // power efficiency" slider, so it decides nothing either way.
  const winrt = line(text, "EnergySaverStatus");
  const flag = reading(text, "SystemStatusFlag");
  const level = reading(text, "EnergySaverLevel");
  const effective = reading(text, "EffectivePowerMode");
  const on = winrt === "On" || flag === 1 || (level !== null && level >= 1) || effective === 0;
  const off = winrt === "Off" || winrt === "Disabled" || flag === 0 || level === 0 || (effective !== null && effective >= 2);
  const lowPowerMode = on ? true : off ? false : null;

  const sources: Record<string, string> = {};
  if (winrt) sources["winrt"] = winrt;
  if (flag !== null) sources["systemStatusFlag"] = String(flag);
  if (level !== null) sources["energySaverStatus"] = String(level);
  if (effective !== null) sources["effectivePowerMode"] = EFFECTIVE_POWER_MODES[effective] ?? String(effective);

  const helperPlan = line(text, "ActivePlan");
  const scheme = line(text, "ActiveScheme");
  const guid = [line(text, "PowerPlanId"), helperPlan, scheme]
    .map((value) => GUID.exec(value ?? "")?.[0])
    .find(Boolean);
  const name =
    readable(line(text, "PowerPlanName")) ??
    readable(helperPlan?.replace(GUID, "").trim()) ??
    readable(/\(([^()]+)\)\s*$/.exec(scheme ?? "")?.[1]?.trim());
  const overlay = line(text, battery.source === "battery" ? "OverlayDc" : "OverlayAc");
  const overlayGuid = overlay ? GUID.exec(overlay)?.[0]?.toLowerCase() : undefined;
  const mode = overlayGuid ? (WINDOWS_POWER_MODES[overlayGuid] ?? overlayGuid) : null;

  return {
    ...battery,
    lowPowerMode,
    ...(Object.keys(sources).length ? { lowPowerModeSources: sources } : {}),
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
