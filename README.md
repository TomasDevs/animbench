# animbench

[![npm](https://img.shields.io/npm/v/animbench)](https://www.npmjs.com/package/animbench)
[![license](https://img.shields.io/npm/l/animbench)](LICENSE)

CLI tool for measuring frame timing and main-thread load of web animations.

It opens a page in a visible Chromium window, waits for the page to report that
it is ready, starts the run, and reads back raw `performance.now()` timestamps.
All statistics are computed in Node afterwards, never inside the page being
measured.

The tool knows nothing about the page it measures. It works in two modes:

- **Built-in probe.** The page implements the [contract](#page-contract): it
  says when it is ready, starts on request and reports its own frame
  timestamps. This is the precise mode, used for controlled experiments.
- **Universal mode.** Any page, without changes. The tool inserts its own probe
  before the page's scripts run and records frames for a fixed span. See
  [Universal mode](#universal-mode).

## Requirements

- Node.js 20 or newer
- A machine with GPU acceleration (checked before every batch)

## Install

Published on npm as [`animbench`](https://www.npmjs.com/package/animbench).

```bash
npm install --global animbench
animbench install-browser    # the Chromium build this version of animbench uses
```

Or without installing:

```bash
npx animbench install-browser
npx animbench run https://example.com/ --universal
```

`install-browser` goes through the Playwright that animbench depends on. A bare
`npx playwright install` may fetch a newer Playwright and a browser build this
one does not launch.

Playwright is pinned to an exact version, so a given animbench version always
measures with the same Chromium build. For a study, name the version
(`npx animbench@0.2.0 batch config.json`). Every run records the animbench
version that measured it.

## Usage

```bash
animbench check-gpu                          # verify hardware acceleration
animbench run <url> [--out runs.ndjson] [--cpu] [--android]
animbench run <url> --universal [--duration 10000] [--settle 1000]
animbench run <url> --trace [--cpu-throttle 4]   # frames on the display, negative control
animbench batch config.json                  # full parameter matrix
animbench aggregate runs.ndjson... summary.csv [--batch <id>]
animbench --version
```

A batch is driven by a JSON config:

```json
{
  "target": {
    "url": "http://localhost:4173/bench.html",
    "matrix": { "technique": ["raf", "css-transition"], "complexity": ["100", "500", "2000"] }
  },
  "timing": { "cooldownMs": 15000, "cpuSampleIntervalMs": 1000 },
  "batch": { "repetitions": 10, "warmupRuns": 1 },
  "output": { "ndjsonPath": "results/runs.ndjson", "csvPath": "results/summary.csv" }
}
```

Setting `"browser": { "target": "android" }` measures Chrome on a phone
connected over adb instead; the phone reaches the app on this machine's
`localhost`.

The matrix expands into every combination; values are passed to the page as
query parameters and recorded with each run. Runs are shuffled with a recorded
seed, and warm-up runs are discarded.

Adding `"universal": true` to `target` measures the page in universal mode, or
`"universal": { "durationMs": 20000, "settleMs": 2000 }` with other settings.

## Page contract

The page exposes five values on `window`:

| key | meaning |
|---|---|
| `__benchReady` | `true` once the scene is built |
| `__benchStart` | function the tool calls to start the run |
| `__benchResult` | raw timestamps, idle baseline and free-form `meta` |
| `__benchDone` | `true` once the result is available |
| `__benchError` | `{ message, stack? }` instead of a result |

The page records timestamps and nothing else. The frame budget is derived from
the idle refresh rate the page measures, not from a fixed 16.7 ms. A page whose
load ramps up may declare `meta.steadyStateFromMs` / `steadyStateToMs`, and
metrics are then computed from that window only.

## Universal mode

```bash
pnpm dev run https://example.com/ --universal
```

Before the run the tool measures the display's idle refresh rate on a blank
page. It then inserts a probe that runs before any of the page's own scripts,
waits for the load event plus `--settle` milliseconds (default 1000), and
records `requestAnimationFrame` timestamps for `--duration` milliseconds
(default 10000). From there on the run is processed exactly like one with a
built-in probe.

What it cannot know about the page:

- when an animation ramps up, so there is no steady-state window: the whole
  recorded span counts
- what the page is doing at all: it measures whatever happens on screen, and
  nothing is scrolled or clicked
- the idle rate on the page itself, which may animate from its first frame;
  the baseline comes from a blank page instead

Universal runs are never grouped with built-in runs, nor with universal runs of
another length or another page.

## Frames on the display

The probe sees the main thread only. An animation the compositor runs on its
own (CSS transitions and keyframes, Web Animations of `transform` and
`opacity`) keeps reaching the display while the main thread is busy, so the
probe reports fewer frames than the user sees.

`--trace`, or `"timing": { "traceFrames": true }` in a batch, records a Chrome
trace over DevTools during each run and keeps, for every display frame, its
vsync time and how it ended. A frame **moved** the picture when Chrome
presented it whole, or partially while a compositor animation advanced. A
partial update without one is **stale**: the display swapped, but showed old
positions. **Dropped** and **no-update** frames moved nothing either. Frames
that did not move the picture are counted apart and show up as longer
intervals in the `moved*` metrics, which use the probe's formulas on the vsync
times of moved frames, in the same steady-state window.

| | probe, CPU 4× slower | display (`moved`), CPU 4× slower |
|---|---|---|
| raf | 26.9 fps | 26.9 fps |
| css-transition | 11.2 fps | 60.0 fps |
| css-keyframes | 21.9 fps | 60.0 fps |
| waapi | 26.1 fps | 60.0 fps |

Grid of 2000 elements, 60 Hz display, one run each. A script-driven animation
loses frames on the display together with its main thread; compositor
animations keep theirs.

- `"traceFrames": "both"` measures every combination with and without a trace,
  shuffled together, to read the cost of tracing from one batch.
- `"browser": { "cpuThrottlingRate": 4 }`, or `--cpu-throttle 4`, slows the
  page's CPU over DevTools as a negative control.

Traced, untraced and throttled runs are never grouped together. Tracing works
on desktop Chrome and on Android; Safari on iOS has no such trace.

## Output

- **NDJSON** — one line per run with raw timestamps, CPU samples, display
  frames from the trace, the machine, its power state and, for discarded runs,
  the reason.
- **CSV** — one row per combination, device and probe, merging any number of
  NDJSON files: frame-interval percentiles, frames over budget, achieved vs. achievable
  refresh rate, the same from frames that moved the picture on the display,
  main-thread and process CPU shares, and GPU utilisation read
  from the operating system (whole GPU on macOS, the browser's GPU process on
  Windows).

## Documentation

Detailed documentation is in Czech:

- [docs/navod.md](docs/navod.md) — user guide: configuration, contract, outputs
  and how to read the results
- [docs/stav-nastroje.md](docs/stav-nastroje.md) — methodological decisions and
  the measurements behind them

## Development

```bash
git clone https://github.com/TomasDevs/animbench.git
cd animbench
pnpm install
pnpm exec playwright install chromium

pnpm dev <command>   # run from source, e.g. pnpm dev check-gpu
pnpm check           # type check and tests
pnpm build           # bundle to dist/
```

Measurements meant to be reproduced, such as those of a study, are best taken
from a clone: `pnpm-lock.yaml` pins Playwright and with it the browser build,
whereas an npm install takes the newest compatible Playwright. The browser
version is recorded with every run either way.

## License

MIT
