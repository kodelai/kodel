/**
 * Task 2 of the automations (`docs/automations.md`, "Proposals"): the manager proposes, the person decides, and only
 * the node changes an automation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAutomationProposal, waitingAutomationProposals } from "@kodel-ai/local";
import {
  type CardShow,
  checkCardShow,
  MCP_TOOL_RIGHTS,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
} from "@kodel-ai/pipeline-core";
import {
  type AutomationSpec,
  DEFAULT_AUTOMATION_LIMITS,
} from "@kodel-ai/pipeline-core/automations";
import { AUTOMATION_TOOLS } from "../src/manager-automation-tools";
import {
  callManagerNodeTool,
  MANAGER_NODE_TOOL_NAMES,
  type ManagerNodeDeps,
  managerAutomationInstructions,
  managerNodeInstructions,
} from "../src/manager-node-server";
import {
  type AutomationPorts,
  type AutomationsService,
  createAutomations,
} from "../src/node/automations";
import { builtinSkills } from "../src/skills";

const NOW = Date.UTC(2026, 11, 28, 8, 30);
const PROJECTS: NodeProjectRef[] = [
  { id: "shop", path: "/p/shop" },
  { id: "docs", path: "/p/docs" },
];
let base: string;
let at: number;
let gone: Set<string>;
let service: AutomationsService;

const ports: AutomationPorts = {
  check: async () => ({}),
  held: () => undefined,
  room: async () => true,
  start: async ({ ref }) => ({
    ok: true,
    session: { id: ref.start, name: `kx-${ref.start}`, engine: "claude" },
  }),
  find: async () => undefined,
  look: async () => ({ live: true, stopped: false, events: [] }),
  tell: async () => false,
  stop: async () => {},
  changes: async () => undefined,
  states: async (created) => created.map(() => undefined),
  noSandbox: () => false,
  project: (id) => ({ id, uuid: `u-${id}` }),
  serves: (run) => run.project === undefined || !gone.has(run.project.id),
};
const open = () =>
  createAutomations({
    base,
    ports,
    now: () => at,
    timeZone: "UTC",
    redact: (t) => t,
    log: () => {},
  });

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-aup-"));
  at = NOW;
  gone = new Set();
  service = await open();
});
afterEach(async () => {
  await service.close();
  await rm(base, { recursive: true, force: true });
});

const spec = (over: Partial<AutomationSpec> = {}): AutomationSpec => ({
  name: "Audit",
  on: [
    {
      id: "t-main",
      trigger: "schedule",
      settings: { repeat: "daily", time: "09:00", time_zone: "UTC" },
    },
  ],
  run: { as: "worker", project: { id: "shop" }, prompt: "Look around" },
  limits: { ...DEFAULT_AUTOMATION_LIMITS, budget_start: 1, budget_day: 5 },
  ...over,
});
const FIELDS = {
  name: "Report flaky tests",
  schedule: { repeat: "weekly", days: ["fri"], time: "16:00" },
  as: "worker",
  project: "shop",
  prompt: "List the flaky tests",
  budget_start: 2,
  budget_day: 6,
};

const deps = (over: Partial<ManagerNodeDeps> = {}): ManagerNodeDeps => ({
  version: "0.0.0",
  projects: async () => PROJECTS,
  hostFor: async () => ({}),
  rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
  refusal: () => undefined,
  session: () => "km-1",
  automations: { base, timeZone: "UTC", now: () => at, skills: async () => ["kodel-analyze"] },
  ...over,
});
const token = (projects: "all" | string[], rights: "all" | string[] = "all") => ({
  session: () => undefined,
  token: {
    snapshot: { rights, projects },
    current: async () => ({ rights, projects }),
  } as never,
});
const call = (name: string, args: Record<string, unknown> = {}, d = deps()) =>
  callManagerNodeTool(d, name, args) as Promise<Record<string, unknown>>;
const propose = async (args: Record<string, unknown>, d = deps()): Promise<string> => {
  const answer = await call("automation_propose_change", { reason: "you asked", ...args }, d);
  if (answer.ok !== true) throw new Error(String(answer.message));
  return String(answer.proposal);
};
const refusal = async (args: Record<string, unknown>, d = deps()): Promise<string> => {
  const answer = await call("automation_propose_change", { reason: "you asked", ...args }, d);
  expect(answer.ok).toBe(false);
  return String(answer.message);
};
const kept = async () => (await service.list()).automations;
const decision = async (id: string) => (await readAutomationProposal(base, id))?.decision;
const create = (fields = {}) => ({ kind: "create", fields: { ...FIELDS, ...fields } });

describe("a proposal of a new automation", () => {
  test("auto2_it_changes_nothing_until_the_person_accepts_it", async () => {
    const shown: CardShow[] = [];
    const d = deps({ showCard: async (card) => void shown.push(card) });
    const id = await propose(create(), d);
    expect(await kept()).toEqual([]);
    expect(checkCardShow(shown[0] as CardShow).ok).toBe(true);
    expect(shown[0]?.snapshot).toMatchObject({
      id,
      kind: "create",
      reason: "you asked",
      facts: { as: "worker", project: "shop", budget_start: 2, budget_day: 6 },
    });
    const accepted = await service.accept(id, { enabled: true }, "device d");
    expect(accepted).toMatchObject({ state: "accepted", decision: { enabled: true, edited: [] } });
    const [made] = await kept();
    expect(made).toMatchObject({
      id: accepted.automation,
      name: "Report flaky tests",
      enabled: true,
      changed_by: "device d",
    });
    expect(made?.on).toHaveLength(1);
    expect((made?.on ?? [])[0]?.settings).toMatchObject({ repeat: "weekly", time_zone: "UTC" });
  });

  test("auto2_what_the_person_corrected_is_what_is_kept_and_is_recorded", async () => {
    const id = await propose(create());
    const proposed = (await service.proposal(id)).spec as AutomationSpec;
    const mine = {
      ...proposed,
      name: "Flaky tests",
      run: { ...proposed.run, engine: "claude" as const, model: "opus" },
      limits: { ...proposed.limits, budget_day: 3 },
    };
    await service.accept(id, { spec: mine, enabled: false }, "device d");
    expect((await kept())[0]).toMatchObject({
      name: "Flaky tests",
      enabled: false,
      limits: { budget_day: 3 },
    });
    // The engine was left to the node: the form naming it is no correction.
    expect(await decision(id)).toMatchObject({
      outcome: "accepted",
      by: "device d",
      enabled: false,
      edited: ["name", "budget_day"],
    });
  });

  test("auto2_accepted_again_or_after_a_stop_of_the_node_it_is_made_once", async () => {
    const id = await propose(create());
    const both = await Promise.allSettled([
      service.accept(id, { enabled: true }, "device d"),
      service.accept(id, { enabled: true }, "device e"),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await kept()).toHaveLength(1);
    // The node stopped after it made the automation and before it wrote the decision.
    const file = join(base, "automations", "proposals", `${id}.json`);
    const { decision: _d, ...undecided } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, `${JSON.stringify(undecided)}\n`);
    await service.close();
    service = await open();
    expect(await service.accept(id, { enabled: true }, "device d")).toMatchObject({
      state: "accepted",
    });
    expect(await kept()).toHaveLength(1);
  });

  test("auto2_a_time_that_passed_can_only_be_accepted_off", async () => {
    const id = await propose(
      create({ schedule: { repeat: "once", date: "2026-12-28", time: "10:00" } }),
    );
    at = Date.UTC(2026, 11, 28, 11);
    expect(await service.proposal(id)).toMatchObject({ on_blocked: "This time has passed" });
    await expect(service.accept(id, { enabled: true }, "d")).rejects.toThrow("time has passed");
    expect(await service.accept(id, { enabled: false }, "d")).toMatchObject({ state: "accepted" });
    expect(
      await refusal(create({ schedule: { repeat: "once", date: "2026-12-28", time: "10:00" } })),
    ).toContain("passed");
  });
});

describe("a proposal about an automation that exists", () => {
  test("auto2_a_change_names_only_its_fields_and_keeps_the_rest", async () => {
    const other = {
      id: "t-two2",
      trigger: "schedule",
      settings: { repeat: "hourly", time_zone: "UTC" },
    };
    const a = await service.create(spec({ on: [...spec().on, other] }), true, "device d");
    const id = await propose({
      kind: "change",
      automation: a.id,
      fields: { schedule: { repeat: "daily", time: "08:00" } },
    });
    const detail = await service.proposal(id);
    expect(detail.changes?.map((c) => c.field)).toEqual(["schedule"]);
    expect(detail.was?.name).toBe("Audit");
    await service.accept(id, {}, "device d");
    const [now] = await kept();
    expect(now?.on).toHaveLength(2);
    expect(now?.on.find((t) => t.id === "t-two2")).toEqual(other);
    expect(now).toMatchObject({ enabled: true, run: { prompt: "Look around" } });
  });

  test("auto2_deleting_turning_on_and_off", async () => {
    const a = await service.create(spec(), false, "device d");
    await service.accept(await propose({ kind: "enable", automation: a.id }), {}, "d");
    expect((await kept())[0]?.enabled).toBe(true);
    await service.accept(await propose({ kind: "disable", automation: a.id }), {}, "d");
    expect((await kept())[0]?.enabled).toBe(false);
    await service.accept(await propose({ kind: "delete", automation: a.id }), {}, "d");
    expect(await kept()).toEqual([]);
  });

  test("auto2_one_changed_since_can_only_be_discarded", async () => {
    const a = await service.create(spec(), true, "device d");
    const first = await propose({ kind: "change", automation: a.id, fields: { name: "One" } });
    const second = await propose(
      { kind: "change", automation: a.id, fields: { name: "Two" } },
      deps({ session: () => "km-2" }),
    );
    // Two conversations: both wait.
    expect(await waitingAutomationProposals(base)).toHaveLength(2);
    await service.accept(first, {}, "d");
    expect(await service.proposal(second)).toMatchObject({ state: "outdated" });
    await expect(service.accept(second, {}, "d")).rejects.toThrow("Ask for a new proposal");
    expect(await waitingAutomationProposals(base)).toHaveLength(0);
    expect(await service.discard(second, "d")).toMatchObject({ state: "discarded" });
    expect((await kept())[0]?.name).toBe("One");
  });

  test("auto2_of_a_deleted_one_only_a_discard_is_left", async () => {
    const a = await service.create(spec(), true, "device d");
    const id = await propose({ kind: "disable", automation: a.id });
    await service.remove(a.id, "device d");
    expect(await service.proposal(id)).toMatchObject({ state: "outdated", gone: true });
    await expect(service.accept(id, {}, "d")).rejects.toThrow();
    expect(await service.discard(id, "d")).toMatchObject({ state: "discarded" });
  });

  test("auto2_one_that_works_is_changed_and_not_deleted", async () => {
    const a = await service.create(spec(), true, "device d");
    const change = await propose({ kind: "change", automation: a.id, fields: { name: "New" } });
    await service.run(a.id);
    await service.accept(change, {}, "d");
    const remove = await propose({ kind: "delete", automation: a.id });
    expect(await service.proposal(remove)).toMatchObject({
      state: "waits",
      blocked: "It works now: stop it first.",
    });
    await expect(service.accept(remove, {}, "d")).rejects.toThrow("stop it first");
    expect(await decision(remove)).toBeUndefined();
  });

  test("auto2_already_on_and_already_off_are_not_accepted", async () => {
    const a = await service.create(spec(), false, "device d");
    const on = await propose({ kind: "enable", automation: a.id });
    await service.enable(a.id, true, "device d");
    expect(await service.proposal(on)).toMatchObject({ state: "waits", blocked: "Already on" });
    await expect(service.accept(on, {}, "d")).rejects.toThrow("Already on");
    const off = await propose({ kind: "disable", automation: a.id });
    await service.enable(a.id, false, "device d");
    await expect(service.accept(off, {}, "d")).rejects.toThrow("Already off");
  });

  test("auto2_of_a_project_the_node_no_longer_serves_it_says_so", async () => {
    const id = await propose(create());
    gone.add("shop");
    expect((await service.proposal(id)).blocked).toBeString();
    await expect(service.accept(id, { enabled: false }, "d")).rejects.toThrow();
    expect(await service.discard(id, "d")).toMatchObject({ state: "discarded" });
  });

  test("auto2_run_now_refuses_a_version_the_card_did_not_show", async () => {
    const a = await service.create(spec(), true, "device d");
    await service.change(a.id, a.rev, spec({ name: "Other" }), "device d");
    await expect(service.run(a.id, undefined, a.rev)).rejects.toThrow("changed since");
    expect((await service.run(a.id, undefined, a.rev + 1)).state).not.toBe("closed");
  });
});

describe("one proposal in place of another", () => {
  test("auto2_the_same_conversation_replaces_its_own", async () => {
    const a = await service.create(spec(), true, "device d");
    const first = await propose({ kind: "change", automation: a.id, fields: { name: "One" } });
    const second = await propose({ kind: "change", automation: a.id, fields: { name: "Two" } });
    expect(second).not.toBe(first);
    expect(await decision(first)).toMatchObject({ outcome: "replaced", replaced_by: second });
    // A form left open on the first one.
    await expect(service.accept(first, {}, "d")).rejects.toThrow("A newer proposal replaced");
    expect(await service.proposal(first)).toMatchObject({ decision: { replaced_by: second } });
  });

  test("auto2_a_new_one_is_replaced_only_by_name_and_by_its_own_conversation", async () => {
    const first = await propose(create());
    await propose(create({ name: "Another" }));
    expect(await decision(first)).toBeUndefined();
    await refusal({ ...create(), replaces: first }, deps({ session: () => "km-2" }));
    await refusal({ ...create(), replaces: first }, deps(token("all")));
    const next = await propose({ ...create({ name: "Better" }), replaces: first });
    expect(await decision(first)).toMatchObject({ outcome: "replaced", replaced_by: next });
  });

  test("auto2_at_most_twenty_wait_and_five_of_clients_with_a_token", async () => {
    const remote = deps(token("all"));
    for (let i = 0; i < 5; i++) await propose(create({ name: `R${i}` }), remote);
    await refusal(create(), remote);
    for (let i = 0; i < 15; i++) await propose(create({ name: `L${i}` }));
    await refusal(create());
    const [one] = await waitingAutomationProposals(base);
    await service.discard(one?.id ?? "", "d");
    await propose(create());
  });
});

describe("what is not proposed", () => {
  test("auto2_a_secret_a_redacted_text_and_hidden_characters_are_refused", async () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    for (const fields of [
      { prompt: `use ${key}` },
      { prompt: "use [REDACTED]" },
      { name: "Audit \u202Efdp" },
      { prompt: "look\u200B around" },
    ]) {
      await refusal(create(fields));
    }
    expect(
      String(
        (await call("automation_propose_change", { ...create(), reason: `the key is ${key}` }))
          .message,
      ),
    ).not.toContain(key);
    expect(await waitingAutomationProposals(base)).toEqual([]);
  });

  test("auto2_a_schedule_and_a_trigger_are_the_nodes_to_name", async () => {
    await refusal(create({ schedule: { repeat: "cron", cron: "* * * * *" } }));
    await refusal({ kind: "create", fields: { ...FIELDS, on: spec().on } });
    await refusal({ kind: "create", fields: { ...FIELDS, schedule: undefined } });
    const a = await service.create(spec(), true, "device d");
    await refusal({ kind: "change", automation: a.id, fields: { name: "Audit" } });
    await refusal({ kind: "enable", automation: a.id });
    await refusal({ kind: "change", automation: "a-none1", fields: { name: "X" } });
  });
});

describe("whom the tools are for", () => {
  test("auto2_a_token_sees_and_proposes_only_for_its_projects", async () => {
    const mine = await service.create(spec(), true, "d");
    const theirs = await service.create(
      spec({ name: "Secret docs", run: { as: "worker", project: { id: "docs" }, prompt: "x" } }),
      true,
      "d",
    );
    const node = await service.create(
      spec({ name: "Whole node", run: { as: "manager", prompt: "x" } }),
      true,
      "d",
    );
    // One that waits to move the token's own automation to a project it does not see.
    await propose({ kind: "change", automation: mine.id, fields: { project: "docs" } });
    const limited = deps(token(["shop"]));
    const list = await call("automation_list", {}, limited);
    expect((list.automations as { automation: string }[]).map((a) => a.automation)).toEqual([
      mine.id,
    ]);
    expect(list.waiting_proposals).toEqual([]);
    for (const id of [theirs.id, node.id]) {
      expect(await call("automation_get", { automation: id }, limited)).toMatchObject({
        ok: false,
      });
      await refusal({ kind: "disable", automation: id }, limited);
      expect(
        await call("automation_check", { automation: id, fields: { name: "X" } }, limited),
      ).toMatchObject({ ok: false });
    }
    await refusal({ kind: "change", automation: mine.id, fields: { project: "docs" } }, limited);
    await refusal(
      { kind: "change", automation: mine.id, fields: { as: "manager", project: null } },
      limited,
    );
    await propose({ kind: "disable", automation: mine.id }, limited);
    expect((await call("automation_list", {}, deps(token("all")))).automations).toHaveLength(3);
  });

  test("auto2_the_rights_of_the_tools_and_the_cards", async () => {
    expect(MCP_TOOL_RIGHTS.automation_propose_change).toBe("propose");
    for (const name of AUTOMATION_TOOLS) {
      expect(MANAGER_NODE_TOOL_NAMES as readonly string[]).toContain(name);
      if (name !== "automation_propose_change") {
        expect((MCP_TOOL_RIGHTS as Record<string, string>)[name]).toBe("see");
      }
    }
    const reader = deps(token("all", ["see"]));
    expect(await call("automation_list", {}, reader)).toMatchObject({ ok: true });
    await refusal(create(), reader);
    const a = await service.create(spec(), true, "d");
    // A card is drawn in kodel's window only.
    for (const args of [{ automation: a.id }]) {
      expect(await call("show_automation", args, deps(token("all")))).toMatchObject({ ok: false });
    }
    expect(managerNodeInstructions()).toContain("automation_propose_change");
    // Some engines give their model only the structured part: it must say something.
    const shown = await call(
      "show_automation",
      { automation: a.id },
      deps({ showCard: async () => {} }),
    );
    expect(shown).toMatchObject({ automation: a.id, note: expect.stringContaining("Run now") });
  });

  test("auto2_a_manager_started_by_an_automation_has_none_of_them_nor_the_skill", async () => {
    const started = deps({
      automation: { base, id: "a-x", start: "s-x", paths: false } as never,
    });
    for (const name of [...AUTOMATION_TOOLS, "show_automation", "show_automation_proposal"]) {
      const answer = await call(name, {}, started);
      expect(answer).toMatchObject({ ok: false });
      expect(String(answer.message)).toContain("not served to a manager started by an automation");
      expect(managerAutomationInstructions(undefined)).not.toContain(name);
    }
    expect(builtinSkills().map((s) => s.name)).toContain("automation");
    expect(builtinSkills(true).map((s) => s.name)).not.toContain("automation");
  });
});

describe("the reads", () => {
  test("auto2_a_check_keeps_nothing_and_says_the_next_starts", async () => {
    const answer = await call("automation_check", { fields: { ...FIELDS, budget_day: null } });
    expect(answer).toMatchObject({ ok: true, valid: true });
    expect((answer.next_starts as string[])[0]).toContain("1 Jan 2027");
    expect(answer.next_starts).toHaveLength(5);
    expect(answer.not_ready_to_turn_on).toBeString();
    expect(
      await call("automation_check", {
        fields: { ...FIELDS, prompt: undefined, skill: "no-such" },
      }),
    ).toMatchObject({ warning: expect.stringContaining("no-such") });
    expect(await readdir(join(base, "automations")).catch(() => [])).not.toContain("proposals");
  });

  test("auto2_a_secret_of_a_prompt_is_not_read_out", async () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const a = await service.create(
      spec({ run: { as: "worker", project: { id: "shop" }, prompt: `use ${key}` } }),
      true,
      "d",
    );
    const text = JSON.stringify(await call("automation_get", { automation: a.id }));
    expect(text).not.toContain(key);
    expect(text).toContain("REDACTED");
    // Changed without its prompt, the prompt stays as the person wrote it.
    await service.accept(
      await propose({ kind: "change", automation: a.id, fields: { name: "New" } }),
      {},
      "d",
    );
    expect((await kept())[0]?.run.prompt).toBe(`use ${key}`);
  });
});

test("auto2_the_folder_of_the_proposals_is_no_automation", async () => {
  await propose(create());
  await mkdir(join(base, "automations"), { recursive: true });
  await service.close();
  service = await open();
  expect((await service.list()).problems).toEqual([]);
  expect((await service.list()).proposals).toHaveLength(1);
});
