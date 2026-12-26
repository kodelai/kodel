// Helpers of the specs: a new page of the window, and closing a run's window.
//
// The embedded WebDriver server's `refresh` (tauri-plugin-wdio-webdriver)
// evaluates `location.reload()` and answers at once, before the old document is gone. The next command then runs in
// the page that is going away (a hash it sets is lost with it), or its script is cut off by the unload and the command
// waits out the whole script timeout (30 s): on macOS that failed the specs after a reload now and then. So a reload
// marks the old document and waits for one without the mark, with a short script timeout while it asks.
import { $, browser } from "@wdio/globals";

const MARK = "__kodelE2eOldPage";
/** How long one question may wait while the page changes; a question cut off by the unload costs no more. */
const ASK_MS = 1_000;

export async function reloadPage(): Promise<void> {
  await browser.execute((mark: string) => {
    (window as unknown as Record<string, unknown>)[mark] = true;
  }, MARK);
  const { script } = await browser.getTimeouts();
  await browser.refresh();
  await browser.setTimeout({ script: ASK_MS });
  try {
    await browser.waitUntil(
      () =>
        browser
          .execute(
            (mark: string) =>
              !(window as unknown as Record<string, unknown>)[mark] &&
              document.readyState === "complete",
            MARK,
          )
          .catch(() => false),
      { timeout: 20_000, interval: 100, timeoutMsg: "the window's page did not load again" },
    );
  } finally {
    await browser.setTimeout({ script: script ?? 30_000 });
  }
}

/**
 * Close the window a run's feed opens beside it. It opens a moment after the feed is drawn, so one look right after the
 * feed can miss it and leave it open for the tests that follow. Where there is no room it never opens.
 */
export async function closeRunWindow(run: string): Promise<void> {
  const win = $(`[data-window="run:${run}"]`);
  const opened = await win.waitForExist({ timeout: 2_000 }).catch(() => false);
  if (!opened) return;
  await win.$(".ws-wx").click();
  await win.waitForExist({ reverse: true });
}
