/**
 * What the screens of automations say and check (`docs/automations.md`), without a browser: the list's groups, the
 * words of a start, the form as a person fills it and the spec it makes. The schedule itself is the engine's own code,
 * so the times the form shows are the ones the node starts at.
 */
import type {
  ArtifactKind,
  AutomationProposalView,
  AutomationSessionRef,
  AutomationSpec,
  AutomationStartView,
  AutomationView,
  ManagerEngine,
  WorkerEngine,
} from "@kodel-ai/node-client";
import {
  AUTOMATION_PROPOSAL_ID,
  type AutomationChange,
  type AutomationField,
  type AutomationTrigger,
  automationChanges,
  DEFAULT_AUTOMATION_LIMITS,
  editedTrigger,
  localDay,
  nextOf,
  readTrigger,
  type ScheduleSettings,
  scheduleSettingsSchema,
  timeZoneKnown,
  WEEKDAYS,
  type Weekday,
} from "@kodel-ai/pipeline-core/automations";
import { usualEffort } from "./manager-choice";
import type { ProjectFilter, WinRef } from "./workspace-model";

// ── addresses and windows ───────────────────────────────────────────────────

export const automationHash = (id: string, start?: string): string =>
  `#/automation/${encodeURIComponent(id)}${start === undefined ? "" : `/${encodeURIComponent(start)}`}`;
export const automationFormHash = (id = "new"): string =>
  `#/automation-form/${encodeURIComponent(id)}`;
/** The id of a proposal, not of an automation: its form decides it. */
export const isProposalId = (id: string): boolean => AUTOMATION_PROPOSAL_ID.test(id);
export const artifactHash = (id: string, start: string, artifact: string): string =>
  `#/artifact/${[id, start, artifact].map(encodeURIComponent).join("/")}`;
export const sessionHash = (session: AutomationSessionRef): string =>
  session.as === "worker"
    ? `#/worker/${encodeURIComponent(session.project)}/${encodeURIComponent(session.wid)}`
    : `#/manager/${encodeURIComponent(session.id)}`;

/** The window an address of an automation opens; nothing for any other address. */
export function automationWindowOf(hash: string): WinRef | undefined {
  const at = /^#\/(automation|automation-form)\/([a-z0-9_-]+)(?:\/([a-z0-9-]+))?$/.exec(hash);
  if (at?.[2] === undefined) return undefined;
  if (at[1] !== "automation") {
    return at[3] === undefined ? { kind: "automation-form", id: at[2] } : undefined;
  }
  return at[3] === undefined
    ? { kind: "automation", id: at[2] }
    : { kind: "automation-start", id: `${at[2]}/${at[3]}` };
}

/** Whether a panel is one of an automation's: Escape closes these. */
export const isAutomationWindow = (ref: WinRef): boolean => ref.kind.startsWith("automation");

/** Puts another window in a panel's place (`to`), or goes back from it. */
export const AUTOMATION_PANEL_EVENT = "kodel:automation-panel";
export interface AutomationPanelDetail {
  from: WinRef;
  to?: WinRef;
}

// ── words ───────────────────────────────────────────────────────────────────

export type Mark = NonNullable<AutomationStartView["outcome"]> | "running" | "queued";

export const MARK_WORDS: Record<Mark, string> = {
  running: "Running",
  queued: "Queued",
  done: "Done",
  nothing: "Nothing found",
  failed: "Failed",
  no_result: "No result",
  skipped: "Skipped",
  stopped: "Stopped",
};

export const markOf = (start: Pick<AutomationStartView, "state" | "outcome">): Mark =>
  start.state === "closed"
    ? (start.outcome ?? "no_result")
    : start.state === "queued"
      ? "queued"
      : "running";

const parts = (ms: number, zone: string): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(ms)
      .map((p) => [p.type, p.value]),
  );

/** `Mon, 28 Dec, 09:00` in the zone; a year only when it is another one. */
export function momentWords(ms: number, zone: string, now: number): string {
  const p = parts(ms, zone);
  const year = p.year === parts(now, zone).year ? "" : ` ${p.year}`;
  return `${p.weekday}, ${p.day} ${p.month}${year}, ${p.hour}:${p.minute}`;
}

/** As `momentWords`, with today and yesterday named. */
export function pastWords(ms: number, zone: string, now: number): string {
  const p = parts(ms, zone);
  const day = localDay(ms, zone);
  if (day === localDay(now, zone)) return `Today, ${p.hour}:${p.minute}`;
  // Noon of today less a day is yesterday whatever the clocks did.
  const [y, m, d] = localDay(now, zone).split("-").map(Number) as [number, number, number];
  if (day === new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10)) {
    return `Yesterday, ${p.hour}:${p.minute}`;
  }
  return momentWords(ms, zone, now);
}

/** When a start was due, or asked for. */
export const startTime = (start: AutomationStartView): number =>
  start.started_at ?? (start.by.kind === "trigger" ? start.by.planned : start.asked_at);

export function workWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export const moneyWords = (usd: number): string =>
  `$${usd > 0 && usd < 0.01 ? "0.01" : usd.toFixed(2)}`;

/** What a start cost, or nothing where its engine tells no price. */
export const costWords = (start: Pick<AutomationStartView, "cost">): string | undefined =>
  start.cost === undefined || (start.cost.unpriced === true && start.cost.usd === 0)
    ? undefined
    : `${moneyWords(start.cost.usd)}${start.cost.unpriced === true ? "+" : ""}`;

/** The month in money, or in work time where the engine tells no price. */
export const monthWords = (a: Pick<AutomationView, "month">): string =>
  a.month.unpriced === true && a.month.usd === 0
    ? workWords(a.month.work_ms)
    : moneyWords(a.month.usd);

/** The main line of a start: the agent's words, else kodel's. */
export function lineOf(start: AutomationStartView): string {
  if (start.summary !== undefined && start.outcome !== "skipped") return start.summary;
  switch (markOf(start)) {
    case "running":
      return "Working";
    case "queued":
      return start.waits_for === "place" ? "Waits for a free place" : "Waits for the last start";
    case "no_result":
      return "The agent ended without a result";
    case "skipped":
      return start.reason ?? "It did not start";
    case "stopped":
      return start.reason ?? "Stopped";
    case "failed":
      return start.reason ?? "Failed";
    default:
      return MARK_WORDS[markOf(start)];
  }
}

const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What a start left, for a line of the history. */
export function leftWords(counts: AutomationStartView["counts"]): string[] {
  return [
    ...(counts.artifacts > 0 ? [many(counts.artifacts, "artifact")] : []),
    ...(counts.proposals > 0 ? [many(counts.proposals, "proposal")] : []),
    ...(counts.tasks > 0 ? [many(counts.tasks, "task")] : []),
    ...(counts.runs > 0 ? [many(counts.runs, "run")] : []),
  ];
}

export const KIND_WORDS: Record<ArtifactKind, string> = {
  markdown: "Text",
  text: "Text",
  code: "Code",
  log: "Log",
  csv: "CSV",
  image: "Picture",
  video: "Video",
  pdf: "PDF",
  archive: "Archive",
  file: "File",
};

/** Whether it is a page: shown as one, and as its code. */
export const isPage = (file: { name: string; kind: ArtifactKind }): boolean =>
  file.kind === "code" && /\.html?$/i.test(file.name);

/** Whether the window shows it; the rest is only saved. */
export const isShown = (kind: ArtifactKind): boolean =>
  kind !== "pdf" && kind !== "archive" && kind !== "file";

export function startsWords(run: AutomationSpec["run"]): string {
  return run.skill === undefined ? "Prompt" : `/${run.skill}`;
}

export function runsOnWords(run: {
  engine?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
}): string {
  const said = [run.engine, run.model, run.effort ? `effort ${run.effort}` : undefined].filter(
    (w) => w !== undefined && w !== "",
  );
  return said.length === 0 ? "—" : said.join(" · ");
}

/** An engine as the node lists it, for a worker of a project or for a manager. */
export type AutomationEngine = Pick<
  WorkerEngine & ManagerEngine,
  "name" | "default" | "models" | "model" | "effort"
> & { ready?: boolean; why?: string };

/** The model as its engine calls it; its id when the engine does not list it. */
export const modelLabel = (
  engines: readonly AutomationEngine[],
  on: { engine: string; model: string },
): string =>
  engines.find((e) => e.name === on.engine)?.models?.find((m) => m.id === on.model)?.label ??
  on.model;

/**
 * What an automation runs on, by name: what it says itself, else what a session would start with now. Empty where the
 * node does not know it (yet).
 */
export function runsOnOf(
  engines: readonly AutomationEngine[],
  run: { engine?: string | undefined; model?: string | undefined; effort?: string | undefined },
): { engine: string; model: string; effort: string } {
  const name = run.engine || engines.find((e) => e.default === true)?.name || "";
  const engine = engines.find((e) => e.name === name);
  const listed = engine?.models?.find((m) => m.default === true)?.id;
  const model = run.model || engine?.model || listed || "";
  const taken = engine?.models?.find((m) => m.id === model);
  const own = engine?.effort;
  const usual = own !== undefined && taken?.efforts?.includes(own) ? own : usualEffort(taken);
  return { engine: name, model, effort: run.effort || usual || "" };
}

// ── the list ────────────────────────────────────────────────────────────────

export type Badge = { text: string; tone: "run" | "fail" | "done" | "wait" | "off" };

/** The one badge of an automation, the most pressing first. */
export function badgeOf(a: AutomationView): Badge | undefined {
  const going = a.recent.find((s) => s.id === a.going);
  if (going !== undefined && going.state !== "queued") return { text: "Running", tone: "run" };
  if (a.paused !== undefined) return { text: "Paused", tone: "fail" };
  if (a.problem !== undefined && a.enabled) return { text: "Cannot start", tone: "fail" };
  if (going !== undefined) return { text: "Queued", tone: "wait" };
  if (a.fresh > 0) return { text: "New result", tone: "done" };
  return undefined;
}

/** The next start, and a second line under it. */
export function nextWords(
  a: AutomationView,
  now: number,
): { text: string; quiet?: true; note?: string } {
  if (a.paused !== undefined) return { text: "Not until fixed", quiet: true };
  if (!a.enabled) return { text: "Off", quiet: true };
  if (a.problem !== undefined) return { text: "Not until fixed", quiet: true };
  if (a.next_at === undefined) return { text: "None left", quiet: true };
  return {
    text: momentWords(a.next_at, a.time_zone, now),
    ...(a.budget_reached === true ? { note: "Budget reached today" } : {}),
  };
}

export interface Waiting {
  automation: AutomationView;
  why: string;
  button: "Open" | "Fix";
  /** The start to open; without it the automation. */
  start?: string;
}

export const pausedWords = (failures: number): string =>
  failures === 1 ? "Paused after a failure" : `Paused after ${failures} failures in a row`;

export interface AutomationGroups {
  waiting: Waiting[];
  proposals: AutomationProposalView[];
  /** A project's own; then `undefined`: the managers that look after every project. */
  groups: { project: string | undefined; automations: AutomationView[] }[];
}

/** The list as the project filter narrows it. */
export function groupsOf(
  all: readonly AutomationView[],
  filter: ProjectFilter,
  proposals: readonly AutomationProposalView[] = [],
): AutomationGroups {
  const seen = all
    .filter((a) => filter.all || a.run.project === undefined || a.run.project.id === filter.project)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const projects = [
    ...new Set(seen.flatMap((a) => (a.run.project === undefined ? [] : [a.run.project.id]))),
  ].sort();
  return {
    proposals: proposals
      .filter((p) => filter.all || p.node === true || p.projects.includes(filter.project))
      .sort((a, b) => a.proposed_at - b.proposed_at || a.id.localeCompare(b.id)),
    waiting: seen.flatMap((automation): Waiting[] => {
      if (automation.paused !== undefined) {
        return [{ automation, why: pausedWords(automation.paused.failures), button: "Open" }];
      }
      if (automation.problem !== undefined && automation.enabled) {
        return [{ automation, why: automation.problem, button: "Fix" }];
      }
      const asked = automation.recent.find((s) => s.question === true && s.fresh === true);
      return asked === undefined
        ? []
        : [{ automation, why: lineOf(asked), button: "Open", start: asked.id }];
    }),
    groups: [
      ...projects.map((project) => ({
        project,
        automations: seen.filter((a) => a.run.project?.id === project),
      })),
      { project: undefined, automations: seen.filter((a) => a.run.project === undefined) },
    ].filter((g) => g.automations.length > 0),
  };
}

// ── proposals ───────────────────────────────────────────────────────────────

type Kind = AutomationProposalView["kind"];

export const PROPOSAL_TITLES: Record<Kind, string> = {
  create: "Proposed automation",
  change: "Proposed change",
  delete: "Proposed deletion",
  enable: "Proposed turning on",
  disable: "Proposed turning off",
};

/** What a row of Waiting for you says of a proposal. */
export function proposalWords(p: AutomationProposalView): string {
  if (p.state === "outdated") {
    return p.gone === true
      ? "Outdated: the automation is gone"
      : "Outdated: the automation changed";
  }
  const who = p.by.access === undefined ? "the manager" : "an MCP client";
  const what: Record<Kind, string> = {
    create: "New, proposed",
    change: "Change proposed",
    delete: "Deletion proposed",
    enable: "Turning on proposed",
    disable: "Turning off proposed",
  };
  return `${what[p.kind]} by ${who}`;
}

/** What became of a proposal, as its badge says it. */
export function proposalBadge(p: AutomationProposalView): Badge {
  switch (p.state) {
    case "waits":
      return { text: "Waiting for you", tone: "wait" };
    case "outdated":
      return { text: "Outdated", tone: "fail" };
    case "discarded":
      return { text: "Discarded", tone: "off" };
    case "replaced":
      return { text: "Replaced", tone: "off" };
    case "accepted":
      return {
        text:
          p.kind === "create"
            ? `Accepted, ${p.decision?.enabled === true ? "on" : "off"}`
            : "Accepted",
        tone: "done",
      };
  }
}

export const OUTDATED_WORDS = "The automation changed since. Ask for a new proposal.";
export const GONE_WORDS = "The automation was deleted.";
export const REPLACED_WORDS = "A newer proposal replaced this one";

export const FIELD_WORDS: Record<AutomationField, string> = {
  name: "Name",
  schedule: "When",
  as: "Session",
  project: "Project",
  skill: "Skill",
  arguments: "Arguments",
  prompt: "Prompt",
  engine: "Engine",
  model: "Model",
  effort: "Effort",
  budget_start: "Per start",
  budget_day: "Per day",
  overlap: "If one is going",
  time_minutes: "Time limit",
  missed: "If the node was off",
  pause_after: "Pause after failures",
};

/** The person's fields a draft holds, the ones a proposal can change. */
export type DraftField = Exclude<keyof AutomationDraft, "enabled" | "trigger" | "others" | "uuid">;

/** A value as the form words it; nothing where the draft has no such field (the days of a daily one). */
function fieldValue(d: AutomationDraft, key: DraftField): string | undefined {
  switch (key) {
    case "repeat":
      return { hourly: "Hourly", daily: "Daily", weekly: "Weekly", once: "Once" }[d.repeat];
    case "days":
      return d.repeat === "weekly"
        ? WEEKDAYS.filter((day) => d.days.includes(day))
            .map((day) => DAY_WORDS[day])
            .join(", ")
        : undefined;
    case "date":
      return d.repeat === "once" ? d.date : undefined;
    case "time":
      return d.repeat === "hourly" ? undefined : d.time;
    case "kind":
      return d.kind === "skill" ? "Skill" : "Prompt";
    case "skill":
      return d.kind === "skill" ? `/${d.skill}` : undefined;
    case "arguments":
      return d.kind === "skill" ? d.arguments.trim() : undefined;
    case "prompt":
      return d.kind === "prompt" ? d.prompt : undefined;
    case "as":
      return d.as === "worker" ? "Worker" : "Manager";
    case "project":
      return d.project === "" ? "All projects" : d.project;
    case "overlap":
      return d.overlap === "wait" ? "Wait for it" : "Fail";
    case "missed":
      return d.missed === "start" ? "Start once when it is back" : "Skip";
    case "budgetStart":
    case "budgetDay":
      return d[key].trim() === "" ? "" : `$${amount(d[key]).toFixed(2)}`;
    default:
      return d[key].trim();
  }
}

export const DAY_WORDS: Record<Weekday, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

/** A field a proposal changes, beside its value in the form. */
export interface FieldMark {
  /** The form still has what was proposed. */
  on: boolean;
  was: string;
  /** Said once the person changed it. */
  proposed?: string;
  /** A text: its words that go and that come. */
  words?: WordPart[];
}

export function fieldMark(
  was: AutomationDraft,
  proposed: AutomationDraft,
  now: AutomationDraft,
  key: DraftField,
): FieldMark | undefined {
  const [a, b] = [fieldValue(was, key), fieldValue(proposed, key)];
  if (a === b) return undefined;
  const on = fieldValue(now, key) === b;
  const text = (key === "prompt" || key === "arguments") && a !== undefined && b !== undefined;
  return {
    on,
    was: a || "None",
    ...(on ? {} : { proposed: b || "None" }),
    ...(text ? { words: wordDiff(a, b) } : {}),
  };
}

export interface WordPart {
  kind: "same" | "del" | "ins";
  text: string;
}
/** Past this many comparisons the two texts are shown one after the other. */
const DIFF_WORK = 1_000_000;

/** How a text became another, by words. */
export function wordDiff(from: string, to: string): WordPart[] {
  const [a, b] = [from, to].map((t) => t.split(/(\s+)/).filter((w) => w !== "")) as [
    string[],
    string[],
  ];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < Math.min(a.length, b.length) - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const [x, y] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  const middle: WordPart[] = [];
  if (x.length * y.length > DIFF_WORK) {
    middle.push({ kind: "del", text: x.join("") }, { kind: "ins", text: y.join("") });
  } else {
    // The longest run of words both have, from each place to the end.
    const long = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    const at = (i: number, j: number) => long[i]?.[j] ?? 0;
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        (long[i] as Uint32Array)[j] =
          x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
    let [i, j] = [0, 0];
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push({ kind: "same", text: x[i] as string });
        i++;
        j++;
      } else if (i < x.length && (j >= y.length || at(i + 1, j) >= at(i, j + 1))) {
        middle.push({ kind: "del", text: x[i++] as string });
      } else {
        middle.push({ kind: "ins", text: y[j++] as string });
      }
    }
  }
  const out: WordPart[] = [];
  for (const part of [
    { kind: "same" as const, text: a.slice(0, head).join("") },
    ...middle,
    { kind: "same" as const, text: a.slice(a.length - tail).join("") },
  ]) {
    const last = out.at(-1);
    if (part.text === "") continue;
    if (last?.kind === part.kind) last.text += part.text;
    else out.push({ ...part });
  }
  return out;
}

/** What a form of a proposed change would change as it stands, computed from the automation itself. */
export const draftChanges = (was: AutomationSpec, draft: AutomationDraft): AutomationChange[] =>
  automationChanges(was, specOfDraft(draft)).map((c) =>
    // An amount half typed is no value yet; the form says what is wrong with it.
    c.becomes?.includes("NaN") === true ? { field: c.field, ...(c.was && { was: c.was }) } : c,
  );

// ── the form ────────────────────────────────────────────────────────────────

export type Repeat = ScheduleSettings["repeat"];

/** The form as it is typed: numbers are texts until they are saved. */
export interface AutomationDraft {
  name: string;
  /** Only for a new one: turned on as it is saved. */
  enabled: boolean;
  repeat: Repeat;
  days: Weekday[];
  date: string;
  time: string;
  zone: string;
  /** The trigger the form edits, and those it only keeps (another kind, a second schedule). */
  trigger: string;
  others: AutomationTrigger[];
  kind: "skill" | "prompt";
  skill: string;
  arguments: string;
  prompt: string;
  as: "worker" | "manager";
  /** `""`: every project of the node (a manager's). */
  project: string;
  uuid?: string;
  engine: string;
  model: string;
  effort: string;
  budgetStart: string;
  budgetDay: string;
  overlap: "wait" | "fail";
  minutes: string;
  missed: "start" | "skip";
  pauseAfter: string;
}

export const browserZone = (): string => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone !== undefined && timeZoneKnown(zone) ? zone : "UTC";
};

/** The zones offered, the one in use among them whatever the browser lists. */
export function zonesOf(current: string): string[] {
  const listed =
    typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return [...new Set([current, "UTC", ...listed])].sort();
}

export const blankDraft = (project: string, zone: string): AutomationDraft => ({
  name: "",
  enabled: true,
  repeat: "weekly",
  days: ["mon"],
  date: "",
  time: "09:00",
  zone,
  trigger: "t-main",
  others: [],
  kind: "skill",
  skill: "",
  arguments: "",
  prompt: "",
  as: "worker",
  project,
  engine: "",
  model: "",
  effort: "",
  budgetStart: "2.00",
  budgetDay: "6.00",
  overlap: DEFAULT_AUTOMATION_LIMITS.overlap,
  minutes: String(DEFAULT_AUTOMATION_LIMITS.time_minutes),
  missed: DEFAULT_AUTOMATION_LIMITS.missed,
  pauseAfter: String(DEFAULT_AUTOMATION_LIMITS.pause_after),
});

export function draftOfSpec(spec: AutomationSpec, zone: string): AutomationDraft {
  const at = editedTrigger(spec.on);
  const trigger = spec.on[at];
  const read = scheduleSettingsSchema.safeParse(trigger?.settings);
  const settings = read.success ? read.data : undefined;
  const { run, limits } = spec;
  return {
    ...blankDraft(run.project?.id ?? "", settings?.time_zone ?? zone),
    name: spec.name,
    ...(settings === undefined
      ? {}
      : {
          repeat: settings.repeat,
          ...("time" in settings ? { time: settings.time } : {}),
          ...("days" in settings ? { days: [...settings.days] } : {}),
          ...("date" in settings ? { date: settings.date } : {}),
        }),
    ...(trigger === undefined ? {} : { trigger: trigger.id }),
    others: spec.on.filter((_, i) => i !== at),
    kind: run.skill === undefined ? "prompt" : "skill",
    skill: run.skill ?? "",
    arguments: run.arguments ?? "",
    prompt: run.prompt ?? "",
    as: run.as,
    ...(run.project?.uuid === undefined ? {} : { uuid: run.project.uuid }),
    engine: run.engine ?? "",
    model: run.model ?? "",
    effort: run.effort ?? "",
    budgetStart: limits.budget_start === undefined ? "" : limits.budget_start.toFixed(2),
    budgetDay: limits.budget_day === undefined ? "" : limits.budget_day.toFixed(2),
    overlap: limits.overlap,
    minutes: String(limits.time_minutes),
    missed: limits.missed,
    pauseAfter: String(limits.pause_after),
  };
}

function scheduleOf(d: AutomationDraft): ScheduleSettings {
  const zone = { time_zone: d.zone };
  switch (d.repeat) {
    case "hourly":
      return { repeat: "hourly", ...zone };
    case "daily":
      return { repeat: "daily", time: d.time, ...zone };
    case "weekly":
      return {
        repeat: "weekly",
        days: WEEKDAYS.filter((day) => d.days.includes(day)) as [Weekday, ...Weekday[]],
        time: d.time,
        ...zone,
      };
    case "once":
      return { repeat: "once", date: d.date, time: d.time, ...zone };
  }
}

const amount = (text: string): number => Number(text.trim().replace(",", "."));

/** The spec the node keeps; ask `draftProblem` first. The triggers the form does not show stay as they were. */
export function specOfDraft(d: AutomationDraft): AutomationSpec {
  const words = d.arguments.trim();
  return {
    name: d.name.trim(),
    on: [{ id: d.trigger, trigger: "schedule", settings: { ...scheduleOf(d) } }, ...d.others],
    run: {
      as: d.as,
      ...(d.project === ""
        ? {}
        : { project: { id: d.project, ...(d.uuid === undefined ? {} : { uuid: d.uuid }) } }),
      ...(d.kind === "skill"
        ? { skill: d.skill, ...(words === "" ? {} : { arguments: words }) }
        : { prompt: d.prompt }),
      ...(d.engine === ""
        ? {}
        : { engine: d.engine as NonNullable<AutomationSpec["run"]["engine"]> }),
      ...(d.model === "" ? {} : { model: d.model }),
      ...(d.effort === ""
        ? {}
        : { effort: d.effort as NonNullable<AutomationSpec["run"]["effort"]> }),
    },
    limits: {
      budget_start: amount(d.budgetStart),
      budget_day: amount(d.budgetDay),
      overlap: d.overlap,
      time_minutes: Number(d.minutes),
      missed: d.missed,
      pause_after: Number(d.pauseAfter),
    },
  };
}

const whole = (text: string, max: number): boolean =>
  /^\d{1,6}$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= max;

/** What keeps the form from being saved, the first thing from its top; nothing when it can be. */
export function draftProblem(
  d: AutomationDraft,
  now: number,
  before?: AutomationDraft,
): string | undefined {
  if (d.name.trim() === "") return "Give it a name";
  if (d.repeat === "weekly" && d.days.length === 0) return "Choose a day";
  if (d.repeat === "once" && d.date === "") return "Choose a date";
  if (d.repeat !== "hourly" && !/^\d\d:\d\d$/.test(d.time)) return "Choose a time";
  const same = (["repeat", "date", "time", "zone"] as const).every((k) => before?.[k] === d[k]);
  if (d.repeat === "once" && !same && comingOf(d, now).length === 0) return "This time has passed";
  if (d.kind === "skill" && d.skill === "") return "Choose a skill";
  if (d.kind === "prompt" && d.prompt.trim() === "") return "Write the prompt";
  if (d.as === "worker" && d.project === "") return "Choose a project";
  if (!(amount(d.budgetStart) > 0) || !(amount(d.budgetDay) > 0)) return "Set both budgets";
  if (Math.max(amount(d.budgetStart), amount(d.budgetDay)) > 10_000) return "At most $10,000";
  if (!whole(d.minutes, 24 * 60)) return "Time limit: 1 to 1440 minutes";
  if (!whole(d.pauseAfter, 100)) return "Pause after: 1 to 100 failures";
  return undefined;
}

export const sameDraft = (a: AutomationDraft, b: AutomationDraft): boolean =>
  JSON.stringify({ ...a, days: [...a.days].sort() }) ===
  JSON.stringify({ ...b, days: [...b.days].sort() });

/** The next starts of the schedule as typed, for the line under it. */
export function comingOf(d: AutomationDraft, now: number, count = 3): number[] {
  const read = scheduleSettingsSchema.safeParse(scheduleOf(d));
  if (!read.success) return [];
  const out: number[] = [];
  let at: number | undefined = now;
  while (out.length < count) {
    at = nextOf(read.data, at);
    if (at === undefined) break;
    out.push(at);
  }
  return out;
}

/** The triggers the form keeps and does not edit, in words. */
export const otherWords = (others: readonly AutomationTrigger[]): string[] =>
  others.map((t) => {
    const read = readTrigger(t);
    return read.ok ? read.words : t.trigger;
  });

/** The zone the times of an automation are read in: its own, else the browser's. */
export const zoneOf = (
  view: { automations: readonly AutomationView[] } | undefined,
  id: string,
): string => view?.automations.find((a) => a.id === id)?.time_zone ?? browserZone();

/** The zone's name after a time, only when it is not the reader's own. */
export const zoneNote = (zone: string): string => (zone === browserZone() ? "" : ` (${zone})`);
