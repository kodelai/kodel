// TASK-8K3T: the workspace setups of a project in the window, as its model says them.
import { describe, expect, test } from "bun:test";
import type { WorkspaceSetup } from "@kodel-ai/pipeline-core";
import {
  chosenBy,
  draftOf,
  emptyDraft,
  registryOf,
  sandboxLines,
  setupOf,
  stageLine,
  stepProblem,
  tryWords,
} from "../../ui/src/workspace-setups-model";

const mobile: WorkspaceSetup = {
  version: 2,
  slug: "mobile",
  name: "Mobile",
  post_setup: ["bun install"],
  select: { labels: ["mobile"] },
  sandbox: {
    docker: {
      image: "registry.acme.dev/android:3",
      pull: "always",
      before_clone: ["sdkmanager x"],
      limits: { memory: "6g" },
      volumes: [{ path: "~/caches/gradle", to: "/root/.gradle", access: "write" }],
    },
  },
};

describe("TASK-8K3T Project › Workspaces", () => {
  test("t8k3t_setup_round_trips_through_the_draft", () => {
    expect(setupOf(draftOf(mobile))).toEqual({
      ...mobile,
      sandbox: { docker: { ...mobile.sandbox?.docker, limits: { memory: "6g", cpus: 2 } } },
    });
    const d = { ...emptyDraft(), name: "Web App" };
    expect(setupOf(d)).toEqual({ version: 2, slug: "web-app", name: "Web App", post_setup: [] });
    expect(setupOf({ ...d, dockerOn: true, limitsOn: false }).sandbox?.docker?.limits).toBe("off");
  });

  test("t8k3t_wizard_disabled_reasons", () => {
    expect(stepProblem(1, emptyDraft(), [])).toBe("Name the setup.");
    expect(stepProblem(1, { ...emptyDraft(), name: "Mobile" }, ["mobile"])).toContain(
      "there already",
    );
    expect(stepProblem(1, { ...emptyDraft(), name: "try" }, [])).toContain("cannot be called try");
    expect(
      stepProblem(2, { ...emptyDraft(), name: "x", dockerOn: true, memory: "lots" }, []),
    ).toContain("Memory");
    expect(stepProblem(2, { ...emptyDraft(), name: "x", dockerOn: true }, [])).toBeUndefined();
  });

  test("t8k3t_setup_card_summary", () => {
    expect(chosenBy(mobile)).toBe("Tasks labelled mobile");
    expect(chosenBy({ ...mobile, slug: "default", select: undefined } as WorkspaceSetup)).toBe(
      "Every task no other setup is chosen for",
    );
    const lines = sandboxLines({ setup: mobile, workspaces: 1 }, undefined);
    expect(lines[0]).toEqual({
      mode: "disk",
      text: "no block — Default is used",
      fromDefault: true,
    });
    expect(lines[1]?.text).toContain("pulled for each workspace");
    expect(lines[1]?.text).toContain("~/caches/gradle → /root/.gradle");
    expect(registryOf("registry.acme.dev/android:3")).toBe("registry.acme.dev");
    expect(registryOf("node:22")).toBe("docker.io");
  });

  test("t8k3t_try_events_in_words", () => {
    expect(stageLine({ stage: "image", state: "running", note: "4 of 7 layers" }).text).toBe(
      "Image — 4 of 7 layers",
    );
    expect(
      stageLine({
        stage: "after_clone",
        command: "./gradlew x",
        state: "failed",
        exit: 1,
        started_at: "2026-01-01T00:00:00Z",
        ended_at: "2026-01-01T00:00:52Z",
      }),
    ).toMatchObject({ mark: "✕", span: "52 s" });
    expect(
      tryWords({
        id: "t",
        state: "done",
        started_at: 0,
        log: "",
        check: { git: true, engines: [] },
      }),
    ).toContain("No engine answers");
    expect(
      tryWords({
        id: "t",
        state: "done",
        started_at: 0,
        log: "",
        check: { git: true, engines: ["claude"] },
      }),
    ).toContain("git and claude answer");
  });
});
