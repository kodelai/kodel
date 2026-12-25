// The workspace of the window (packages/ui/src/workspace.tsx) against the fake node: the work on the left leads to
// a task's feed in the centre, the places of the left column open, the project switch picks the project of the places
// under it and leaves the managers and Work as they are (TASK-36SQ), and a task opens as a window on the right beside
// the place.
import { $, $$, browser, expect } from "@wdio/globals";
import { fakeSessions, setFakeNode } from "../../test/fake-node.ts";

const socket = () => process.env.KODEL_DESKTOP_NODE_SOCKET ?? "";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const workspace = () => $(".ws");

describe("the workspace", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    // The specs before this one started runs on the shared fake node: the work starts from its own three again.
    await setFakeNode(socket(), { sessions: { etude: fakeSessions().get("etude") ?? [] } });
    await go("#/board");
  });

  it("opens the board of the project picked and lists the work on the left, one entry a task", async () => {
    await expect(workspace()).toHaveAttribute("data-route", "board");
    await expect($("#ws-nav-board")).toHaveAttribute("aria-current", "true");
    await expect($("#ws-board")).toBeDisplayed();
    // The fake node's three runs: the one of T-1 and two of no task.
    await expect($$("#ws-sessions a[data-run]")).toBeElementsArrayOfSize(3);
    await expect($('#ws-sessions a[data-run="r-gate"]')).toHaveAttribute("data-task", "T-1");
    await expect($('#ws-sessions a[data-run="r-gate"] .ws-dot')).toHaveElementClass("d-wait");
  });

  it("opens a task's feed from its entry on the left", async () => {
    await $('#ws-sessions a[data-run="r-feed"]').click();
    await expect(workspace()).toHaveAttribute("data-route", "work");
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-feed");
    await expect($('#ws-sessions a[data-run="r-feed"]')).toHaveAttribute("aria-current", "true");
    // The task screen opens its run's window beside it where there is room, and the window stays: close it.
    const run = $('[data-window="run:r-feed"]');
    if (await run.isExisting()) await run.$(".ws-wx").click();
    await go("#/board");
  });

  it("opens a run in the centre by its address", async () => {
    await go("#/run/r-work");
    await expect(workspace()).toHaveAttribute("data-route", "run");
    await expect($("#ws-run")).toHaveAttribute("data-run", "r-work");
  });

  it("opens the places of the left column", async () => {
    await $("#ws-tasks").click();
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await expect($("#ws-tasks-view")).toBeDisplayed();
    await $("#ws-inbox").click();
    await expect(workspace()).toHaveAttribute("data-route", "home");
    await expect($("#ws-inbox-view")).toBeDisplayed();
  });

  it("36sq picks another project for the places under the switch, and keeps the managers and Work", async () => {
    const managers = (await $$("#ws-sessions [data-manager]")).length;
    const work = (await $$("#ws-sessions a[data-run]")).length;
    await $("#ws-project").click();
    await $('#ws-project-menu button[data-project="notes"]').click();
    await expect($("#ws-project")).toHaveText(expect.stringContaining("notes"));
    await expect($$("#ws-sessions [data-manager]")).toBeElementsArrayOfSize(managers);
    await expect($$("#ws-sessions a[data-run]")).toBeElementsArrayOfSize(work);
    await $("#ws-project").click();
    await $('#ws-project-menu button[data-project="etude"]').click();
    await expect($("#ws-project")).toHaveText(expect.stringContaining("etude"));
  });

  it("opens a task as a panel beside the place, and closes it", async () => {
    await go("#/tasks");
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await go("#/task/TASK-1");
    const win = $('[data-window="task:TASK-1"]');
    await expect(win).toBeDisplayed();
    // The place stays, and so does its address.
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await expect(browser).toHaveUrl(expect.stringContaining("#/tasks"));
    await win.$(".ws-wx").click();
    await expect(win).not.toBeExisting();
    await expect($("#ws-windows")).not.toBeExisting();
  });
});
