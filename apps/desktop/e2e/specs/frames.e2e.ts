// A plugin's page in the window (TASK-RDET): the run's sections show the fake node's probe page (`FAKE_PLACE_PAGE` of
// test/fake-node.ts) in a sandboxed frame of the app's own frame host (`kodel-frame://`, src-tauri/src/frame.rs). The
// probe looks for every way to the app's commands from inside the frame and writes what it reached in its title; the
// frame must reach none, and the page must still run (its title comes through the bridge). It also sends `notify`
// through the message handlers WebKit shows to every frame; none may leave (`KODEL_DESKTOP_E2E_NOTIFY_LOG`), while the
// same command from the window does.
import { existsSync, readFileSync } from "node:fs";
import { $, browser, expect } from "@wdio/globals";
import { FAKE_PROBE_TITLE } from "../../test/fake-node.ts";

const told = (): string[] => {
  const log = process.env.KODEL_DESKTOP_E2E_NOTIFY_LOG ?? "";
  return existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => (JSON.parse(l) as { title: string }).title)
    : [];
};

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const runWindow = (run: string) => $(`[data-window="run:${run}"]`);

describe("a plugin's page in the window", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await go("#/board");
    await expect($("#ws-board")).toBeDisplayed();
  });

  after(async () => {
    if (await runWindow("r-feed").isExisting()) await runWindow("r-feed").$(".ws-wx").click();
    await go("#/board");
  });

  it("rdet_desktop_frame_runs_the_page_and_reaches_no_command", async () => {
    await $('[data-card="r-feed"] [data-open="r-feed"]').click();
    const win = runWindow("r-feed");
    const opened = await win.waitForExist({ timeout: 2_000 }).catch(() => false);
    if (!opened) await $("#tf-run-toggle").click();
    const place = win.$(".pf.pf--run_sections");
    await place.scrollIntoView();
    // WebKit loads a page only when the person opens it.
    const open = place.$(".pf-open");
    if (await open.isExisting()) await open.click();
    const frame = place.$("iframe.pf-frame");
    await expect(frame).toHaveAttribute("src", "kodel-frame://localhost/frame.html");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(place.$(".pf-title")).toHaveText(expect.stringMatching(/^ipc: /), {
      wait: 15_000,
    });
    await expect(place.$(".pf-title")).toHaveText("ipc: none");
    // The control: the window's own `notify` leaves; the frame's never did.
    await browser.execute(() =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke(cmd: string, args: unknown): Promise<unknown> };
        }
      ).__TAURI_INTERNALS__.invoke("notify", { title: "frames-control", body: "x" }),
    );
    await browser.waitUntil(() => told().includes("frames-control"), { timeout: 5_000 });
    expect(told()).not.toContain(FAKE_PROBE_TITLE);
  });
});
