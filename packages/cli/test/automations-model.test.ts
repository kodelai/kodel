/** What the screens of automations say and check (`docs/automations.md`): the list, the words of a start, the form. */
import { expect, test } from "bun:test";
import type {
  AutomationProposalView,
  AutomationStartView,
  AutomationView,
} from "@kodel-ai/node-client";
import { automationOnProblem } from "@kodel-ai/pipeline-core/automations";
import {
  type AutomationDraft,
  artifactHash,
  automationFormHash,
  automationHash,
  badgeOf,
  blankDraft,
  comingOf,
  costWords,
  draftChanges,
  draftOfSpec,
  draftProblem,
  fieldMark,
  groupsOf,
  isPage,
  lineOf,
  markOf,
  momentWords,
  monthWords,
  nextWords,
  pastWords,
  proposalBadge,
  proposalWords,
  runsOnOf,
  runsOnWords,
  sameDraft,
  specOfDraft,
  wordDiff,
  workWords,
} from "@kodel-ai/ui/automations-model";
import {
  closePanel,
  EMPTY,
  hereOf,
  holdsRef,
  openFromMain,
  openInside,
  panelsOf,
  replaceRef,
} from "@kodel-ai/ui/panels-model";
import { hashOf, targetOf, type WinRef, windowOf } from "@kodel-ai/ui/workspace-model";

const MOSCOW = "Europe/Moscow";
/** Friday, 25 December 2026, 18:55 in Moscow. */
const NOW = Date.parse("2026-12-25T15:55:00Z");

const start = (over: Partial<AutomationStartView>): AutomationStartView => ({
  id: "s-1",
  automation: "a-1",
  by: { kind: "person" },
  asked_at: NOW - 60_000,
  state: "closed",
  outcome: "done",
  counts: { artifacts: 0, proposals: 0, tasks: 0, runs: 0 },
  ...over,
});

const view = (over: Partial<AutomationView>): AutomationView => ({
  id: "a-1",
  name: "Audit",
  on: [
    {
      id: "t-main",
      trigger: "schedule",
      settings: { repeat: "daily", time: "09:00", time_zone: MOSCOW },
    },
  ],
  run: { as: "worker", project: { id: "kodel" }, prompt: "Look" },
  limits: {
    budget_start: 2,
    budget_day: 6,
    overlap: "wait",
    time_minutes: 60,
    missed: "start",
    pause_after: 3,
  },
  rev: 1,
  enabled: true,
  when: ["Every day at 09:00"],
  time_zone: MOSCOW,
  next_at: Date.parse("2026-12-26T06:00:00Z"),
  created_at: 1,
  changed_at: 1,
  changed_by: "person",
  month: { usd: 6.4, work_ms: 1000, starts: 3 },
  recent: [],
  fresh: 0,
  ...over,
});

const filled = (over: Partial<AutomationDraft> = {}): AutomationDraft => ({
  ...blankDraft("kodel", MOSCOW),
  name: "Audit",
  skill: "kodel-analyze",
  ...over,
});

test("auto1_window_addresses_open_their_panel_or_place", () => {
  expect(windowOf(targetOf(automationHash("a-1")))).toEqual({ kind: "automation", id: "a-1" });
  expect(windowOf(targetOf(automationHash("a-1", "s-2")))).toEqual({
    kind: "automation-start",
    id: "a-1/s-2",
  });
  expect(windowOf(targetOf(automationFormHash()))).toEqual({ kind: "automation-form", id: "new" });
  for (const hash of ["#/automations", artifactHash("a-1", "s-2", "f-3")]) {
    const target = targetOf(hash);
    expect("route" in target && hashOf(target.route)).toBe(hash);
  }
  expect(targetOf("#/automation-form/a-1/s-2")).toEqual({ route: { kind: "home" } });
});

const proposal = (over: Partial<AutomationProposalView>): AutomationProposalView => ({
  id: "aup_0123456789ab",
  kind: "create",
  automation: "a-9",
  name: "Digest",
  reason: "you asked",
  projects: ["kodel"],
  by: { session: "km-1" },
  proposed_at: NOW,
  state: "waits",
  ...over,
});

test("auto2_window_a_proposal_has_an_address_and_waits_in_its_projects", () => {
  expect(windowOf(targetOf(automationFormHash("aup_0123456789ab")))).toEqual({
    kind: "automation-form",
    id: "aup_0123456789ab",
  });
  const list = [
    proposal({ id: "aup_1", proposed_at: 2 }),
    proposal({ id: "aup_2", projects: ["web"], proposed_at: 1 }),
    proposal({ id: "aup_3", projects: [], node: true, proposed_at: 3 }),
  ];
  expect(groupsOf([], { all: true }, list).proposals.map((p) => p.id)).toEqual([
    "aup_2",
    "aup_1",
    "aup_3",
  ]);
  expect(groupsOf([], { all: false, project: "kodel" }, list).proposals.map((p) => p.id)).toEqual([
    "aup_1",
    "aup_3",
  ]);
});

test("auto2_window_a_proposal_says_what_it_is_and_what_became_of_it", () => {
  expect(proposalWords(proposal({}))).toBe("New, proposed by the manager");
  expect(proposalWords(proposal({ kind: "change", by: { access: "mcp" } }))).toBe(
    "Change proposed by an MCP client",
  );
  expect(proposalWords(proposal({ state: "outdated", gone: true }))).toContain("gone");
  const decided = { at: NOW, by: "device d", edited: [] };
  expect(
    proposalBadge(proposal({ state: "accepted", decision: { ...decided, enabled: true } })).text,
  ).toBe("Accepted, on");
  expect(
    proposalBadge(proposal({ state: "accepted", decision: { ...decided, enabled: false } })).text,
  ).toBe("Accepted, off");
  expect(proposalBadge(proposal({ kind: "delete", state: "accepted" })).text).toBe("Accepted");
});

test("auto2_window_a_changed_field_is_marked_until_the_person_changes_it", () => {
  const was = filled({ repeat: "daily", time: "09:00", budgetDay: "6.00" });
  const proposed = { ...was, repeat: "weekly" as const, days: ["fri" as const], time: "08:00" };
  expect(fieldMark(was, proposed, proposed, "time")).toEqual({ on: true, was: "09:00" });
  // A daily one has no days: nothing is said to have been Monday.
  expect(fieldMark(was, proposed, proposed, "days")).toEqual({ on: true, was: "None" });
  expect(fieldMark(was, proposed, proposed, "budgetDay")).toBeUndefined();
  expect(fieldMark(was, proposed, { ...proposed, budgetDay: "1" }, "budgetDay")).toBeUndefined();
  expect(fieldMark(was, proposed, { ...proposed, time: "07:00" }, "time")).toEqual({
    on: false,
    was: "09:00",
    proposed: "08:00",
  });
});

test("auto2_window_what_changes_follows_the_form", () => {
  const was = specOfDraft(filled());
  const d = draftOfSpec(was, MOSCOW);
  expect(draftChanges(was, d)).toEqual([]);
  expect(draftChanges(was, { ...d, budgetDay: "3" })).toEqual([
    { field: "budget_day", was: "$6.00", becomes: "$3.00" },
  ]);
  expect(draftChanges(was, { ...d, budgetDay: "x" })).toEqual([
    { field: "budget_day", was: "$6.00" },
  ]);
});

test("auto2_window_a_text_is_compared_by_words", () => {
  const from = "Say what failed, then stop.";
  const to = "Say in five lines what failed, then stop.";
  const parts = wordDiff(from, to);
  expect(
    parts
      .filter((p) => p.kind !== "ins")
      .map((p) => p.text)
      .join(""),
  ).toBe(from);
  expect(
    parts
      .filter((p) => p.kind !== "del")
      .map((p) => p.text)
      .join(""),
  ).toBe(to);
  expect(parts.filter((p) => p.kind === "del")).toEqual([]);
  expect(wordDiff("", "new")).toEqual([{ kind: "ins", text: "new" }]);
  // A long text is compared in time, and still whole.
  const long = Array.from({ length: 4000 }, (_, i) => `w${i}`).join(" ");
  const other = Array.from({ length: 4000 }, (_, i) => `x${i}`).join(" ");
  expect(wordDiff(long, other).map((p) => p.kind)).toEqual(["del", "ins"]);
});

test("auto1_window_times_are_said_in_the_zone_of_the_automation", () => {
  const at = Date.parse("2026-12-28T06:00:00Z");
  expect(momentWords(at, MOSCOW, NOW)).toBe("Mon, 28 Dec, 09:00");
  expect(momentWords(at, "UTC", NOW)).toBe("Mon, 28 Dec, 06:00");
  expect(momentWords(Date.parse("2027-01-04T06:00:00Z"), MOSCOW, NOW)).toBe(
    "Mon, 4 Jan 2027, 09:00",
  );
  // 23:30 UTC of the 24th is the 25th in Moscow.
  const night = Date.parse("2026-12-24T23:30:00Z");
  expect(pastWords(night, MOSCOW, NOW)).toBe("Today, 02:30");
  expect(pastWords(night, "UTC", NOW)).toBe("Yesterday, 23:30");
  expect(workWords(20_000)).toBe("under 1 min");
  expect(workWords(65 * 60_000)).toBe("1 h 05 min");
});

test("auto1_window_a_start_without_a_price_says_no_cost", () => {
  const tokens = { usd: 0, input_tokens: 10, output_tokens: 1, unpriced: true as const };
  expect(costWords({ cost: tokens })).toBeUndefined();
  expect(costWords({ cost: { usd: 0.004, input_tokens: 1, output_tokens: 1 } })).toBe("$0.01");
  expect(monthWords(view({ month: { usd: 0, unpriced: true, work_ms: 600_000, starts: 1 } }))).toBe(
    "10 min",
  );
  expect(monthWords(view({}))).toBe("$6.40");
});

test("auto1_window_a_line_of_the_history_says_the_agents_words_or_why", () => {
  expect(lineOf(start({ summary: "3 findings" }))).toBe("3 findings");
  expect(lineOf(start({ outcome: "skipped", reason: "The project is paused" }))).toBe(
    "The project is paused",
  );
  expect(lineOf(start({ outcome: "no_result" }))).toBe("The agent ended without a result");
  expect(markOf({ state: "starting" })).toBe("running");
  expect(markOf({ state: "queued" })).toBe("queued");
});

test("auto1_window_one_badge_the_most_pressing", () => {
  const running = start({ id: "s-9", state: "running" });
  const paused = { at: 1, failures: 3, start: "s-1" };
  const all = view({ going: "s-9", recent: [running], paused, problem: "no", fresh: 2 });
  expect(badgeOf(all)?.text).toBe("Running");
  expect(badgeOf({ ...all, recent: [] })?.text).toBe("Paused");
  expect(badgeOf(view({ problem: "no", fresh: 2 }))?.text).toBe("Cannot start");
  expect(badgeOf(view({ problem: "no", fresh: 2, enabled: false }))?.text).toBe("New result");
  expect(badgeOf(view({}))).toBeUndefined();
});

test("auto1_window_the_next_start_says_why_there_is_none", () => {
  expect(nextWords(view({}), NOW)).toEqual({ text: "Sat, 26 Dec, 09:00" });
  expect(nextWords(view({ enabled: false }), NOW).text).toBe("Off");
  expect(nextWords(view({ problem: "x" }), NOW).text).toBe("Not until fixed");
  expect(nextWords(view({ budget_reached: true }), NOW).note).toBe("Budget reached today");
});

test("auto1_window_the_list_groups_by_project_and_puts_what_waits_first", () => {
  const list = [
    view({ id: "a-1", name: "B" }),
    view({ id: "a-2", name: "A", problem: "claude is not signed in" }),
    view({ id: "a-3", name: "Node", run: { as: "manager", prompt: "x" } }),
    view({ id: "a-4", name: "Web", run: { as: "worker", project: { id: "web" }, prompt: "x" } }),
    view({
      id: "a-5",
      name: "Asked",
      recent: [
        start({ id: "s-5", outcome: "failed", question: true, fresh: true, reason: "Which?" }),
      ],
    }),
  ];
  const all = groupsOf(list, { all: true });
  expect(all.groups.map((g) => [g.project, g.automations.map((a) => a.id)])).toEqual([
    ["kodel", ["a-2", "a-5", "a-1"]],
    ["web", ["a-4"]],
    [undefined, ["a-3"]],
  ]);
  expect(all.waiting.map((w) => [w.automation.id, w.button, w.start])).toEqual([
    ["a-2", "Fix", undefined],
    ["a-5", "Open", "s-5"],
  ]);
  // A project picked on the left keeps the managers that look after every project.
  expect(groupsOf(list, { all: false, project: "web" }).groups.map((g) => g.project)).toEqual([
    "web",
    undefined,
  ]);
});

test("auto1_window_the_form_makes_a_spec_the_node_takes_and_reads_it_back", () => {
  const drafts = [
    filled(),
    filled({ repeat: "hourly" }),
    filled({ repeat: "daily", time: "08:30" }),
    filled({ repeat: "once", date: "2027-01-10" }),
    filled({ as: "manager", project: "", engine: "claude", model: "opus", effort: "high" }),
    filled({ kind: "prompt", skill: "", prompt: "Look\ntwice" }),
  ];
  for (const draft of drafts) {
    expect(draftProblem(draft, NOW)).toBeUndefined();
    const spec = specOfDraft(draft);
    expect(automationOnProblem(spec)).toBeUndefined();
    const back = draftOfSpec(spec, "UTC");
    expect(specOfDraft(back)).toEqual(spec);
  }
});

test("auto1_window_an_edit_keeps_the_triggers_the_form_does_not_show", () => {
  const event = { id: "t-gh01", trigger: "github.pull_request", settings: { base: "main" } };
  const second = {
    id: "t-two2",
    trigger: "schedule",
    settings: { repeat: "hourly", time_zone: "UTC" },
  };
  const own = view({});
  const spec = { name: own.name, run: own.run, limits: own.limits, on: [event, ...own.on, second] };
  const draft = draftOfSpec(spec, MOSCOW);
  expect(draft.time).toBe("09:00");
  const saved = specOfDraft({ ...draft, time: "10:00" });
  expect(saved.on.map((t) => t.id).sort()).toEqual(["t-gh01", "t-main", "t-two2"]);
  expect(saved.on.find((t) => t.id === "t-gh01")).toEqual(event);
  expect(saved.on.find((t) => t.id === "t-two2")).toEqual(second);
});

test("auto1_window_the_form_says_the_first_thing_that_keeps_it_from_a_save", () => {
  const says = (over: Partial<AutomationDraft>) => draftProblem(filled(over), NOW);
  expect(says({ name: " " })).toBe("Give it a name");
  expect(says({ days: [] })).toBe("Choose a day");
  expect(says({ repeat: "once" })).toBe("Choose a date");
  expect(says({ repeat: "once", date: "2026-12-01" })).toBe("This time has passed");
  expect(says({ skill: "" })).toBe("Choose a skill");
  expect(says({ kind: "prompt" })).toBe("Write the prompt");
  expect(says({ budgetDay: "0" })).toBe("Set both budgets");
  expect(says({ budgetStart: "abc" })).toBe("Set both budgets");
  expect(says({ budgetStart: "1,5" })).toBeUndefined();
  expect(says({ minutes: "0" })).toContain("Time limit");
  expect(says({ pauseAfter: "x" })).toContain("Pause after");
  // An old one that started once already can still be renamed.
  const past = filled({ repeat: "once", date: "2026-12-01" });
  expect(draftProblem({ ...past, name: "Other" }, NOW, past)).toBeUndefined();
});

test("auto1_window_the_form_shows_the_starts_the_node_will_make", () => {
  const words = (over: Partial<AutomationDraft>) =>
    comingOf(filled(over), NOW).map((ms) => momentWords(ms, MOSCOW, NOW));
  expect(words({ days: ["mon", "fri"] })).toEqual([
    "Mon, 28 Dec, 09:00",
    "Fri, 1 Jan 2027, 09:00",
    "Mon, 4 Jan 2027, 09:00",
  ]);
  expect(words({ repeat: "hourly" })[0]).toBe("Fri, 25 Dec, 19:00");
  expect(words({ repeat: "once", date: "2026-12-30" })).toEqual(["Wed, 30 Dec, 09:00"]);
  expect(words({ days: [] })).toEqual([]);
});

test("auto1_window_days_picked_in_another_order_are_no_change", () => {
  expect(sameDraft(filled({ days: ["mon", "fri"] }), filled({ days: ["fri", "mon"] }))).toBe(true);
  expect(sameDraft(filled(), filled({ name: "Other" }))).toBe(false);
});

test("auto1_window_a_form_gives_its_panel_to_what_it_saved", () => {
  const form: WinRef = { kind: "automation-form", id: "new" };
  const made: WinRef = { kind: "automation", id: "a-1" };
  const edit: WinRef = { kind: "automation-form", id: "a-1" };
  const one = replaceRef(openFromMain(EMPTY, form, {}, 900), form, made);
  const panel = panelsOf(one)[0];
  expect(panel && hereOf(panel)).toEqual(made);
  expect(holdsRef(one, form)).toBe(false);
  // Opened from the automation, a saved form goes back to it: it is not there twice.
  const back = replaceRef(openInside(one, panel?.id ?? 0, edit, {}, 900), edit, made);
  expect(panelsOf(back)[0]?.tabs[0]?.trail).toEqual([made]);
  expect(holdsRef(closePanel(back, panel?.id ?? 0), made)).toBe(false);
});

test("auto1_window_names_the_engine_the_model_and_the_effort_a_start_runs_on", () => {
  const engines = [
    {
      name: "claude",
      default: true as const,
      models: [
        {
          id: "opus",
          label: "Opus",
          default: true as const,
          efforts: ["low" as const, "high" as const],
        },
        { id: "haiku", label: "Haiku" },
      ],
    },
    { name: "codex", ready: false, why: "codex is not signed in" },
  ];
  const nothing = { engine: "", model: "", effort: "" };
  expect(runsOnOf(engines, nothing)).toEqual({ engine: "claude", model: "opus", effort: "high" });
  expect(runsOnOf(engines, { model: "haiku" })).toEqual({
    engine: "claude",
    model: "haiku",
    effort: "",
  });
  // The project's own settings win over what the engine starts with.
  const [claude] = engines;
  if (claude === undefined) throw new Error("no engine");
  expect(runsOnOf([{ ...claude, model: "opus", effort: "low" }], nothing).effort).toBe("low");
  expect(runsOnOf([{ ...claude, model: "haiku" }], nothing).model).toBe("haiku");
  // A model that is offered no more stays named, and nothing is made up before the node said.
  expect(runsOnOf(engines, { engine: "claude", model: "old" }).model).toBe("old");
  expect(runsOnOf([], nothing)).toEqual(nothing);
  expect(runsOnWords(runsOnOf(engines, nothing))).toBe("claude · opus · effort high");
});

test("auto1_window_shows_an_html_file_as_a_page", () => {
  expect(isPage({ name: "card.html", kind: "code" })).toBe(true);
  expect(isPage({ name: "OLD.HTM", kind: "code" })).toBe(true);
  expect(isPage({ name: "card.html.ts", kind: "code" })).toBe(false);
  // The kind is the node's word: a name alone makes no page.
  expect(isPage({ name: "card.html", kind: "file" })).toBe(false);
});
