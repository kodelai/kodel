/**
 * The window after the third GitHub e2e: a write sent twice in one frame reaches the node once (F31), a Done card of a
 * run is headed by its task's title before the tracker answers (F32), and a connector the pipeline cannot have is
 * said before a start, with the way to Node → Connectors instead of a command (F33).
 */
import { describe, expect, test } from "bun:test";
import { createNodeClient, type Session } from "@kodel-ai/node-client";
import {
  CONNECTORS_UNAVAILABLE,
  type ConnectorAccess,
  connectorsOfRefusal,
  connectorsUnavailableError,
} from "@kodel-ai/pipeline-core";
import { boardOf, cardTitle, stopProblem } from "../../ui/src/board-model";
import { needsLink, needsLong, needsShort } from "../../ui/src/connector-needs";

const access = (name: string, status: ConnectorAccess["status"], detail?: string) => ({
  name,
  status,
  required: true,
  tools: [],
  ...(detail === undefined ? {} : { detail }),
});

describe("f31 a write sent twice in one frame reaches the node once", () => {
  const recorder = () => {
    const sent: { url: string; body: string | undefined }[] = [];
    const waits: (() => void)[] = [];
    const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      sent.push({ url: String(input), body: init?.body as string | undefined });
      return new Promise((resolve) =>
        waits.push(() =>
          resolve(
            new Response(JSON.stringify({ ok: true, step: "confirm", flow: 1 }), { status: 200 }),
          ),
        ),
      );
    };
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      fetch,
    });
    return { sent, waits, client };
  };

  test("e2e_github_f31_two_identical_writes_in_flight_are_one_request", async () => {
    const { sent, waits, client } = recorder();
    const first = client.startTask("T-1", {}, "p");
    const second = client.startTask("T-1", {}, "p");
    const stop = client.stopAgent("r_1", undefined, "p");
    const stopAgain = client.stopAgent("r_1", undefined, "p");
    expect(sent.map((s) => s.url)).toEqual([
      "http://127.0.0.1:4317/v1/projects/p/tasks/T-1/start",
      "http://127.0.0.1:4317/v1/projects/p/runs/r_1/agent/stop",
    ]);
    for (const w of waits) w();
    // Both callers get the one answer.
    expect(await first).toEqual(await second);
    expect(await stop).toEqual(await stopAgain);
  });

  test("e2e_github_f31_a_write_after_the_answer_or_with_other_words_is_sent", async () => {
    const { sent, waits, client } = recorder();
    const one = client.startTask("T-1", {}, "p");
    // Another body (the confirmation with its flow) is another write.
    const confirm = client.startTask("T-1", { flow: 1 }, "p");
    expect(sent).toHaveLength(2);
    for (const w of waits.splice(0)) w();
    await Promise.all([one, confirm]);
    // Once answered, the same write goes again: only what is on its way is shared.
    const again = client.startTask("T-1", {}, "p");
    expect(sent).toHaveLength(3);
    for (const w of waits.splice(0)) w();
    await again;
    // Reads are never shared.
    client.tasks("p").catch(() => undefined);
    client.tasks("p").catch(() => undefined);
    expect(sent.filter((s) => s.url.endsWith("/tasks"))).toHaveLength(2);
  });
});

describe("f32 a Done card is headed by its task's title before the tracker answers", () => {
  test("e2e_github_f32_a_done_run_with_the_task_title_in_its_meta_needs_no_task_list", () => {
    const run: Session = {
      id: "r_1",
      title: "add-countwords-text-add-countwords-text",
      pipeline: "dev",
      status: "completed",
      since: 1,
      steps: [],
      taskKey: "GH-7",
      taskTitle: "Add countWords(text)",
    } as unknown as Session;
    // The tracker has not answered yet: no tasks.
    const board = boardOf([{ id: "p", sessions: [run] }]);
    const done = board.done[0];
    if (done === undefined) throw new Error("no Done card");
    expect(cardTitle(done)).toBe("Add countWords(text)");
  });
});

describe("f33 a connector the pipeline cannot have is said before a start", () => {
  const refusal = connectorsUnavailableError([
    access("github", "untrusted", "the person approves it: kodel connector approve github"),
    access("slack", "not_granted"),
  ]).message;

  test("e2e_github_f33_the_refusal_names_each_connector_and_its_status", () => {
    expect(refusal.startsWith(CONNECTORS_UNAVAILABLE)).toBe(true);
    expect(connectorsOfRefusal(refusal)).toEqual([
      { name: "github", status: "untrusted" },
      { name: "slack", status: "not_granted" },
    ]);
    expect(connectorsOfRefusal(`${refusal}; nothing is started`)).toHaveLength(2);
    expect(connectorsOfRefusal("claude is not signed in")).toBeUndefined();
    // A detail with the words of another status, or a "; ", is not read as a connector of its own.
    expect(
      connectorsOfRefusal(
        connectorsUnavailableError([
          access("srv", "unavailable", "it needs a sign-in; then try again"),
        ]).message,
      ),
    ).toEqual([{ name: "srv", status: "unavailable" }]);
  });

  test("e2e_github_f33_the_board_says_it_with_a_link_and_no_command", () => {
    const problem = stopProblem({
      on: true,
      setting: true,
      why: `${connectorsUnavailableError([access("github", "untrusted", "the person approves it: kodel connector approve github")]).message}; nothing is started`,
    });
    expect(problem?.short).toBe("github needs approval");
    expect(problem?.long).not.toContain("kodel ");
    expect(problem?.connectors).toEqual([{ name: "github", status: "untrusted" }]);
    const link = needsLink(problem?.connectors ?? [], "p");
    expect(link).toEqual({ href: "#/node/connectors", label: "Review connectors" });
  });

  test("g26_a_plugin_off_in_the_project_leads_to_its_plugins", () => {
    const needs = [{ name: "github", status: "plugin_off" }];
    expect(needsShort(needs)).toBe("github is off in this project");
    expect(needsLink(needs, "p").label).toBe("Turn on in Plugins");
    expect(needsLink(needs, "p").href).toContain("plugins");
    const changed = [{ name: "jira", status: "plugin_untrusted" }];
    expect(needsShort(changed)).toBe("jira needs approval");
    expect(needsLink(changed, "p").label).toBe("Open Plugins");
    expect(needsLink(changed, "p").href).toBe(needsLink(needs, "p").href);
  });

  test("e2e_github_f33_a_grant_is_fixed_in_the_projects_connectors", () => {
    const needs = [{ name: "slack", status: "not_granted" }];
    expect(needsShort(needs)).toBe("slack is not granted to this project");
    expect(needsLink(needs, "p").label).toBe("Grant connectors");
    expect(needsLink(needs, "p").href).toContain("connectors");
    // Without the project it is the node's place.
    expect(needsLink(needs, undefined).href).toBe("#/node/connectors");
    const two = [...needs, { name: "github", status: "untrusted" }];
    expect(needsShort(two)).toBe("2 connectors need you");
    expect(needsLink(two, "p").href).toBe("#/node/connectors");
    expect(needsLong(two)).toContain("needs approval again");
  });
});
