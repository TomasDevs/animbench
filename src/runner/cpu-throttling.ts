import type { Page } from "playwright";

/**
 * Slows the page's CPU over DevTools. The setting belongs to the session that
 * made it, so the session stays open for the whole batch and is detached only
 * at its end; it then outlives navigations, which the measured page goes
 * through on every run. Works the same on a phone connected over CDP.
 */
export async function throttleCpu(page: Page, rate: number): Promise<{ release(): Promise<void> }> {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate });
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await session.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
      await session.detach().catch(() => undefined);
    },
  };
}
