/**
 * Frames as the compositor produced them, read from a Chrome trace.
 *
 * The built-in probe counts requestAnimationFrame callbacks on the main thread.
 * A technique that hands its animation to the compositor (CSS transitions and
 * keyframes, the Web Animations API) keeps moving the picture in frames the main
 * thread misses, so the probe can report 41 frames per second while the display
 * receives 60. The trace records every frame the renderer's compositor began,
 * with its outcome, which is what the viewer sees.
 *
 * Only three categories are recorded: `benchmark` carries PipelineReporter and
 * the display's swaps, `disabled-by-default-devtools.timeline.frame` the frame
 * bookkeeping behind them, and `blink.user_timing` the anchor mark that ties the
 * trace clock to `performance.now()`. A full timeline trace runs to hundreds of
 * megabytes, overflows its buffer on heavy scenes and slows the page down.
 *
 * One display frame can have two reporters with the same frame sequence: the
 * regular one and a FORKED one. When the main thread's part of a frame is still
 * pending, the compositor's own update for that vsync is reported by the forked
 * reporter, which presents first, while the regular one waits for the main
 * thread or ends as STATE_NO_UPDATE_DESIRED. Counting regular reporters alone
 * therefore misses frames that reached the display. Both are kept, merged per
 * frame sequence, each with its own state and flags; see `frameOutcome`.
 */

export const TRACE_CATEGORIES = [
  "benchmark",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
] as const;

/** performance.mark() name set right before the run starts. */
export const ANCHOR_MARK = "animbench-anchor";

/**
 * One-letter codes for PipelineReporter states. A run holds over a thousand
 * frames per reporter; written out, the state names alone made a record of
 * 120 kB and a block of runs close to GitHub's file size limit.
 */
export const STATE_CODES = {
  STATE_PRESENTED_ALL: "A",
  STATE_PRESENTED_PARTIAL: "P",
  STATE_DROPPED: "D",
  STATE_NO_UPDATE_DESIRED: "N",
} as const;
/** Code for a frame without a reporter of that kind. */
export const NO_REPORTER = "-";
/** Code for a state not in STATE_CODES; its name is listed in `otherStates`. */
export const OTHER_STATE = "?";

/** Digit per frame: the sum of these for the reporter's animation flags. */
export const FLAG_COMPOSITOR_ANIMATION = 1;
export const FLAG_MAIN_ANIMATION = 2;

/**
 * One entry per display frame (frame sequence). Numbers are arrays; states and
 * flags are strings with one character per frame, at the same index.
 */
export interface CompositorFrames {
  /** BeginFrame sequence number from the trace, unique per display frame. */
  sequence: number[];
  /** When the frame began (vsync), on the page clock in ms, like the probe's timestamps. */
  begin: number[];
  /**
   * Milliseconds from `begin` to the earliest presentation that moved the
   * picture (see `frameOutcome`); null when no reporter did.
   */
  movedAfterMs: (number | null)[];
  /** Regular reporter's state as a code from STATE_CODES, NO_REPORTER or OTHER_STATE. */
  regular: string;
  /** FORKED reporter's state, coded the same way. */
  forked: string;
  /** Regular reporter's animation flags as a digit (FLAG_* summed). */
  regularFlags: string;
  /** FORKED reporter's animation flags, coded the same way. */
  forkedFlags: string;
  /** Names of states coded OTHER_STATE, so nothing unexpected is silently lost. */
  otherStates: string[];
}

/**
 * What the viewer got at this vsync:
 *
 * - `moved`: a reporter presented the whole update (PRESENTED_ALL), or
 *   presented part of it while advancing a compositor animation
 *   (PRESENTED_PARTIAL with the compositor flag). The picture moved.
 * - `stale`: a reporter presented, but only a partial update without a
 *   compositor animation. With a script-driven technique this is a frame the
 *   main thread missed: the display swapped, yet showed the old positions.
 * - `dropped`: a reporter dropped the frame and none presented.
 * - `no-update`: neither reporter had anything to present. With every element
 *   in motion, as inside a steady-state window, the picture stood still.
 *
 * Presented frames (moved plus stale) were validated against the display's
 * own swaps (Graphics.Pipeline.DrawAndSwap): on four techniques the counts
 * matched exactly, while regular reporters alone did not.
 */
export type FrameOutcome = "moved" | "stale" | "dropped" | "no-update";

function reporterMoved(code: string, flags: number): boolean {
  return code === STATE_CODES.STATE_PRESENTED_ALL ||
    (code === STATE_CODES.STATE_PRESENTED_PARTIAL && (flags & FLAG_COMPOSITOR_ANIMATION) !== 0);
}

function reporterPresented(code: string): boolean {
  return code === STATE_CODES.STATE_PRESENTED_ALL || code === STATE_CODES.STATE_PRESENTED_PARTIAL;
}

export function frameOutcome(frames: CompositorFrames, index: number): FrameOutcome {
  const regular = frames.regular[index] ?? NO_REPORTER;
  const forked = frames.forked[index] ?? NO_REPORTER;
  const regularFlags = Number(frames.regularFlags[index] ?? 0);
  const forkedFlags = Number(frames.forkedFlags[index] ?? 0);
  if (reporterMoved(regular, regularFlags) || reporterMoved(forked, forkedFlags)) return "moved";
  if (reporterPresented(regular) || reporterPresented(forked)) return "stale";
  if (regular === STATE_CODES.STATE_DROPPED || forked === STATE_CODES.STATE_DROPPED) return "dropped";
  return "no-update";
}

export interface TraceExtraction {
  frames: CompositorFrames;
  /**
   * Start of every swap of the whole display, on the page clock. A cross-check
   * independent of the reporters; it covers everything on screen, not only
   * the page.
   */
  displaySwaps: number[];
  /** Trace clock minus page clock, in ms. */
  clockOffsetMs: number;
  /** Renderer process the anchor came from; only its frames are kept. */
  rendererPid: number;
  /**
   * Reporters beyond one regular and one forked per frame, which the merge
   * does not expect. Counted so an unexpected trace shape is visible.
   */
  extraReporters: number;
}

interface TraceEvent {
  name?: string;
  cat?: string;
  ph?: string;
  pid?: number;
  ts?: number;
  id?: string | number;
  id2?: { local?: string; global?: string };
  args?: {
    frame_reporter?: {
      state?: string;
      frame_type?: string;
      frame_sequence?: number;
      frame_source?: number;
      has_compositor_animation?: boolean;
      has_main_animation?: boolean;
    };
  };
}

/** The Chrome JSON writer puts one event per line, each followed by a comma. */
function parseLine(line: string): TraceEvent | null {
  let trimmed = line.trim().replace(/,$/, "");
  // Chrome opens the document on a line of its own, but a writer that puts the
  // first event on the same line must not lose it.
  const OPENING = '{"traceEvents":[';
  if (trimmed.startsWith(OPENING)) trimmed = trimmed.slice(OPENING.length);
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as TraceEvent;
  } catch {
    return null;
  }
}

function asyncKey(event: TraceEvent): string {
  const id = event.id2?.local ?? event.id2?.global ?? event.id ?? "";
  return `${event.pid}:${String(id)}`;
}

const SWAP_EVENT = "Graphics.Pipeline.DrawAndSwap";

/**
 * Collects the few lines that matter while the trace streams in, so the tens
 * of megabytes never have to be held or parsed as one document.
 */
export class TraceLineFilter {
  #pending = "";
  readonly #reporters: TraceEvent[] = [];
  readonly #swaps: number[] = [];
  #anchor: TraceEvent | null = null;
  bytes = 0;

  push(chunk: string): void {
    this.bytes += chunk.length;
    const text = this.#pending + chunk;
    const lines = text.split("\n");
    this.#pending = lines.pop() ?? "";
    for (const line of lines) this.#take(line);
  }

  end(): void {
    if (this.#pending) this.#take(this.#pending);
    this.#pending = "";
  }

  #take(line: string): void {
    // Cheap string tests first: almost every line is something else.
    const isReporter = line.includes('"PipelineReporter"');
    const isSwap = !isReporter && line.includes(`"${SWAP_EVENT}"`);
    if (!isReporter && !isSwap && !line.includes(ANCHOR_MARK)) return;
    const event = parseLine(line);
    if (!event) return;
    if (event.name === "PipelineReporter") this.#reporters.push(event);
    else if (event.name === SWAP_EVENT) {
      if (event.ph === "b" && typeof event.ts === "number") this.#swaps.push(event.ts);
    } else if (event.name === ANCHOR_MARK && this.#anchor === null) this.#anchor = event;
  }

  /**
   * Returns null when the anchor is missing, since without it neither the
   * clock nor the measured renderer is known.
   */
  extract(anchorPageMs: number): TraceExtraction | null {
    const anchor = this.#anchor;
    if (!anchor || typeof anchor.ts !== "number" || typeof anchor.pid !== "number") return null;

    const anchorTs = anchor.ts;
    const rendererPid = anchor.pid;
    const clockOffsetMs = anchorTs / 1000 - anchorPageMs;
    // Trace timestamps are whole microseconds; more decimals would only be noise.
    const toPage = (ts: number) => Math.round((ts / 1000 - clockOffsetMs) * 1000) / 1000;

    const own = this.#reporters
      .filter((event) => event.pid === rendererPid && typeof event.ts === "number")
      .sort((a, b) => (a.ts as number) - (b.ts as number));

    // Chrome reuses reporter ids, so an end belongs to the earliest begin with
    // the same id that is still open, never to whichever shares the id last.
    const endOf = new Map<TraceEvent, number>();
    const open = new Map<string, TraceEvent[]>();
    for (const event of own) {
      const key = asyncKey(event);
      if (event.ph === "b") {
        const queue = open.get(key);
        if (queue) queue.push(event);
        else open.set(key, [event]);
      } else if (event.ph === "e") {
        const begin = open.get(key)?.shift();
        if (begin) endOf.set(begin, event.ts as number);
      }
    }

    interface Reporter {
      code: string;
      flags: number;
      end: number | undefined;
    }
    interface Merged {
      sequence: number;
      begin: number;
      regular: Reporter | null;
      forked: Reporter | null;
    }
    const merged = new Map<string, Merged>();
    const otherStates = new Set<string>();
    let extraReporters = 0;

    for (const event of own) {
      // Frames that began before the run started belong to the idle scene.
      if (event.ph !== "b" || (event.ts as number) < anchorTs) continue;
      const reporter = event.args?.frame_reporter ?? {};
      const sequence = reporter.frame_sequence;
      if (typeof sequence !== "number") {
        extraReporters++;
        continue;
      }
      const key = `${reporter.frame_source ?? ""}:${sequence}`;
      const frame = merged.get(key) ?? { sequence, begin: event.ts as number, regular: null, forked: null };
      merged.set(key, frame);

      const kind = reporter.frame_type === "FORKED" ? "forked" : "regular";
      if (frame[kind] !== null) {
        extraReporters++;
        continue;
      }
      const state = reporter.state ?? "unknown";
      const code = (STATE_CODES as Record<string, string>)[state] ?? OTHER_STATE;
      if (code === OTHER_STATE) otherStates.add(state);
      frame[kind] = {
        code,
        flags:
          (reporter.has_compositor_animation === true ? FLAG_COMPOSITOR_ANIMATION : 0) +
          (reporter.has_main_animation === true ? FLAG_MAIN_ANIMATION : 0),
        end: endOf.get(event),
      };
      frame.begin = Math.min(frame.begin, event.ts as number);
    }

    const ordered = [...merged.values()].sort((a, b) => a.begin - b.begin);
    const codeOf = (reporter: Reporter | null) => reporter?.code ?? NO_REPORTER;
    const flagsOf = (reporter: Reporter | null) => String(reporter?.flags ?? 0);
    const movedAfter = (frame: Merged): number | null => {
      const ends = [frame.regular, frame.forked]
        .filter((reporter): reporter is Reporter => reporter !== null && reporterMoved(reporter.code, reporter.flags))
        .map((reporter) => reporter.end)
        .filter((end): end is number => end !== undefined);
      return ends.length ? Math.round((Math.min(...ends) - frame.begin)) / 1000 : null;
    };

    const frames: CompositorFrames = {
      sequence: ordered.map((frame) => frame.sequence),
      begin: ordered.map((frame) => toPage(frame.begin)),
      movedAfterMs: ordered.map(movedAfter),
      regular: ordered.map((frame) => codeOf(frame.regular)).join(""),
      forked: ordered.map((frame) => codeOf(frame.forked)).join(""),
      regularFlags: ordered.map((frame) => flagsOf(frame.regular)).join(""),
      forkedFlags: ordered.map((frame) => flagsOf(frame.forked)).join(""),
      otherStates: [...otherStates].sort(),
    };

    const displaySwaps = this.#swaps
      .filter((ts) => ts >= anchorTs)
      .sort((a, b) => a - b)
      .map(toPage);

    return { frames, displaySwaps, clockOffsetMs, rendererPid, extraReporters };
  }
}
