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
 * frame sequence; see `frameOutcome`.
 */

export const TRACE_CATEGORIES = [
  "benchmark",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
] as const;

/** performance.mark() name set right before the run starts. */
export const ANCHOR_MARK = "animbench-anchor";

/**
 * One entry per display frame (frame sequence), in columns rather than an
 * array of objects: a run holds over a thousand frames, and NDJSON repeats
 * every key of every object.
 */
export interface CompositorFrames {
  /** BeginFrame sequence number from the trace, unique per display frame. */
  sequence: number[];
  /** When the frame began (vsync), on the page clock in ms, like the probe's timestamps. */
  begin: number[];
  /** Earliest presentation of the frame by any of its reporters; null if not presented. */
  presentedAt: (number | null)[];
  /** State of the regular reporter, e.g. STATE_PRESENTED_ALL; null if there was none. */
  state: (string | null)[];
  /** State of the FORKED reporter of the same frame; null if the frame was not forked. */
  forkedState: (string | null)[];
  /** Any reporter of the frame advanced an animation running on the compositor. */
  compositorAnimation: boolean[];
  /** Any reporter of the frame advanced an animation driven from the main thread. */
  mainAnimation: boolean[];
}

export type FrameOutcome = "presented" | "dropped" | "no-update";

/**
 * What the viewer got at this vsync. Presented when any reporter presented,
 * because the display showed new content then; dropped when a reporter
 * dropped it and none presented; otherwise nothing was due to change.
 *
 * Validated against the display's own swaps (Graphics.Pipeline.DrawAndSwap):
 * on four techniques the presented count matched the swap count exactly
 * (239, 215, 240 and 239 frames), while regular reporters alone did not.
 */
export function frameOutcome(state: string | null, forkedState: string | null): FrameOutcome {
  const states = [state, forkedState].filter((value): value is string => value !== null);
  if (states.some((value) => value.startsWith("STATE_PRESENTED"))) return "presented";
  if (states.includes("STATE_DROPPED")) return "dropped";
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

    interface Merged {
      sequence: number;
      begin: number;
      presentedAt: number | null;
      state: string | null;
      forkedState: string | null;
      compositorAnimation: boolean;
      mainAnimation: boolean;
    }
    const merged = new Map<string, Merged>();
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
      const frame =
        merged.get(key) ??
        ({
          sequence,
          begin: event.ts as number,
          presentedAt: null,
          state: null,
          forkedState: null,
          compositorAnimation: false,
          mainAnimation: false,
        } satisfies Merged);
      merged.set(key, frame);

      const state = reporter.state ?? "unknown";
      const forked = reporter.frame_type === "FORKED";
      if (forked ? frame.forkedState !== null : frame.state !== null) {
        extraReporters++;
        continue;
      }
      if (forked) frame.forkedState = state;
      else frame.state = state;

      frame.begin = Math.min(frame.begin, event.ts as number);
      frame.compositorAnimation ||= reporter.has_compositor_animation === true;
      frame.mainAnimation ||= reporter.has_main_animation === true;
      const end = endOf.get(event);
      if (state.startsWith("STATE_PRESENTED") && end !== undefined) {
        frame.presentedAt = frame.presentedAt === null ? end : Math.min(frame.presentedAt, end);
      }
    }

    const ordered = [...merged.values()].sort((a, b) => a.begin - b.begin);
    const frames: CompositorFrames = {
      sequence: ordered.map((frame) => frame.sequence),
      begin: ordered.map((frame) => toPage(frame.begin)),
      presentedAt: ordered.map((frame) => (frame.presentedAt === null ? null : toPage(frame.presentedAt))),
      state: ordered.map((frame) => frame.state),
      forkedState: ordered.map((frame) => frame.forkedState),
      compositorAnimation: ordered.map((frame) => frame.compositorAnimation),
      mainAnimation: ordered.map((frame) => frame.mainAnimation),
    };

    const displaySwaps = this.#swaps
      .filter((ts) => ts >= anchorTs)
      .sort((a, b) => a - b)
      .map(toPage);

    return { frames, displaySwaps, clockOffsetMs, rendererPid, extraReporters };
  }
}
