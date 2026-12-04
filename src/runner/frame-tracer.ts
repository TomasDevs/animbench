import type { CDPSession, Page } from "playwright";
import { TRACE_CATEGORIES, TraceLineFilter } from "../trace/compositor-frames.js";

export interface TraceCapture {
  filter: TraceLineFilter;
  /** Chrome dropped events because its buffer filled; the frames are incomplete. */
  dataLoss: boolean;
}

const READ_CHUNK_BYTES = 1 << 20;

/**
 * Records a trace of the measured page over DevTools. Works the same on the
 * desktop and on a phone connected over CDP, since both are Chrome behind the
 * same protocol.
 *
 * The trace is returned as a stream after the run rather than sent as events
 * during it, so nothing crosses the connection while frames are measured.
 */
export class FrameTracer {
  private constructor(private readonly session: CDPSession) {}

  static async start(page: Page): Promise<FrameTracer> {
    const session = await page.context().newCDPSession(page);
    await session.send("Tracing.start", {
      transferMode: "ReturnAsStream",
      streamFormat: "json",
      traceConfig: {
        includedCategories: [...TRACE_CATEGORIES],
        excludedCategories: ["*"],
        recordMode: "recordUntilFull",
      },
    });
    return new FrameTracer(session);
  }

  async stop(): Promise<TraceCapture> {
    try {
      const complete = new Promise<{ stream?: string; dataLossOccurred?: boolean }>((resolve) => {
        this.session.once("Tracing.tracingComplete", resolve);
      });
      await this.session.send("Tracing.end");
      const { stream, dataLossOccurred } = await complete;
      if (!stream) throw new Error("the trace ended without a stream to read");

      const filter = new TraceLineFilter();
      for (;;) {
        const chunk = (await this.session.send("IO.read", { handle: stream, size: READ_CHUNK_BYTES })) as {
          data: string;
          base64Encoded?: boolean;
          eof: boolean;
        };
        filter.push(chunk.base64Encoded ? Buffer.from(chunk.data, "base64").toString("utf8") : chunk.data);
        if (chunk.eof) break;
      }
      filter.end();
      await this.session.send("IO.close", { handle: stream }).catch(() => undefined);
      return { filter, dataLoss: dataLossOccurred === true };
    } finally {
      await this.session.detach().catch(() => undefined);
    }
  }
}
