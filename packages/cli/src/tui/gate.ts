/** Reads what the card of a run waiting at a human step shows, and writes the comments a person makes there. */

import type {
  AttachmentInfo,
  GateAttachments,
  JournalRecord,
  NextStep,
  PipelineSpec,
  RerunProgress,
  ResultRef,
  ResultReport,
  RunState,
  UsageReport,
} from "@kodel-ai/pipeline-core";
import { deciderWords } from "@kodel-ai/pipeline-core";
import type { CheckItem } from "@kodel-ai/run-feed";
import { lastReviewRounds, outputRefOf, reviewKey, stepChecks } from "../check-items";
import { ATTACHMENT_KEY, parseAttachmentKey } from "./attachments";
import { logLines } from "./load";
import type {
  AgentWords,
  AttachmentView,
  Attempt,
  ChangeSummary,
  CheckLine,
  CodeCheckView,
  Comment,
  DecisionRef,
  DiffOptions,
  DiffState,
  Finding,
  GateCode,
  GateDetail,
  GateEnds,
  LogEntry,
  Metrics,
  StepState,
  Visit,
} from "./session";

type Changes =
  | { kind: "changes"; files: Record<string, number>; note?: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "no_repo" };

type Written = { ok: true } | { ok: false; code: string; message: string };

/** The part of a run the card reads and writes; `LocalRun` fits it. */
export interface GateRun {
  /**
   * Runs one load of the card so that its reads are shared: the files taken once, the state and the journal read once
   * (`LocalRun.shareReads`, TASK-PGNM). A run without it reads each time.
   */
  shareReads?<T>(read: () => Promise<T>): Promise<T>;
  state(): Promise<RunState>;
  currentSpec(state?: RunState): Promise<PipelineSpec>;
  inspect(): Promise<NextStep>;
  journal(): Promise<JournalRecord[]>;
  changesSinceStart(): Promise<Changes>;
  changesSinceGate(node: string): Promise<Changes>;
  resultsOf(node: string, attempt: number): Promise<ResultReport | undefined>;
  agentReport?(since: number): Promise<{ text: string; ts: number } | undefined>;
  /** The report of the run: what the engine measured of the agent's use is in it. */
  report?(): Promise<{ usage: UsageReport }>;
  agentLog?(): Promise<LogEntry[] | undefined>;
  diffOf?(
    path: string,
    options?: DiffOptions,
  ): Promise<{ text: string; truncated: boolean } | undefined>;
  /** The attachments of the run, on a host that keeps them (T-45). */
  gateAttachments?(node: string): Promise<GateAttachments>;
  /** What a command or a check of the run printed, by the `output.ref` of its record. */
  keptOutput?(ref: string): Promise<string | undefined>;
  /** The rows a reviewer reported in one round of a check judged in rounds (`LocalRun.reviewRows`). */
  reviewRows?(
    node: string,
    attempt: number,
    index: number,
    round: number,
  ): Promise<Record<string, unknown>[] | undefined>;
  /** The commit the run's worktree is at: what an approval of a gate names. */
  head?(): Promise<string | undefined>;
  /** Whether the results of the run still stand on the files as they are now (`LocalRun.freshness`, TASK-S8RK). */
  freshness?(): Promise<RunFreshnessFound>;
  /** The tree of the commit the run is at, as a snapshot takes it (`LocalRun.headTree`, TASK-S8RK). */
  headTree?(): Promise<string | undefined>;
  /** What an approval of a gate that is the last decision leads to (`LocalRun.approvalEnds`, G-04). */
  approvalEnds?(node: string): Promise<GateEnds | undefined>;
  /** The latest re-run at the gate that waits (`LocalRun.rerunProgress`, TASK-S8RK step 3). */
  rerunProgress?(node?: string): Promise<RerunProgress | undefined>;
  listAttachments?(input?: { name?: string }): Promise<AttachmentInfo[]>;
  readAttachment?(input: {
    name: string;
    version?: number;
  }): Promise<{ attachment: AttachmentInfo; path?: string }>;
  attachmentDiff?(
    name: string,
    version?: number,
    options?: { full?: boolean; since?: { node: string; attempt: number } },
  ): Promise<{ text: string; truncated: boolean } | undefined>;
  reportResult?(
    node: string,
    attempt: number,
    raw: unknown,
    options?: { replace?: boolean },
  ): Promise<Written>;
}

/** What `GateRun.freshness` finds; the shape of `RunFreshness` of `@kodel-ai/local`. */
export type RunFreshnessFound =
  | { state: "no_repo" }
  | {
      state: "fresh" | "outdated" | "unknown";
      tree?: string;
      outdated: ResultRef[];
      unknown: ResultRef[];
    };

/** What a gate says of the freshness of the run's results; nothing without a repository. */
export function freshnessOf(
  found: RunFreshnessFound | undefined,
): Pick<GateDetail, "freshness" | "outdated"> {
  if (found === undefined || found.state === "no_repo") return {};
  return {
    freshness: found.state,
    outdated: found.outdated.map((r) => ({
      node: r.node,
      attempt: r.attempt,
      ...(r.index === undefined ? {} : { index: r.index }),
      ...(r.kind === undefined ? {} : { kind: r.kind }),
      ...(r.check_id === undefined ? {} : { check_id: r.check_id }),
      bound: r.bound,
      ...(r.rerunnable === true ? { rerunnable: true as const } : {}),
      ...(r.durationMs === undefined ? {} : { durationMs: r.durationMs }),
      ...(r.failed === true ? { failed: true as const } : {}),
    })),
  };
}

/** The latest re-run at a gate as its detail says it; nothing when none ran. */
export function rerunOf(found: RerunProgress | undefined): Pick<GateDetail, "rerun"> {
  if (found === undefined) return {};
  return {
    rerun: {
      running: found.running,
      items: found.items.map((i) => ({
        node: i.node,
        ...(i.index === undefined ? {} : { index: i.index }),
        ...(i.kind === undefined ? {} : { kind: i.kind }),
        ...(i.check_id === undefined ? {} : { check_id: i.check_id }),
        status: i.status,
        ...(i.durationMs === undefined ? {} : { durationMs: i.durationMs }),
        ...(i.reason === undefined ? {} : { reason: i.reason }),
        ...(i.othersWrote === true ? { othersWrote: true as const } : {}),
      })),
    },
  };
}

export interface GateSource {
  open(runId: string): Promise<GateRun | undefined>;
}

/** How many steps after the current one are drawn; a pipeline with a loop must not draw forever. */
const LOOKAHEAD = 6;
const USUAL = ["passed", "approved"];

type Report = { completeness: string; findings: Finding[] };

/** The journal's account of one try, while it is being put together. */
interface Open extends Omit<Attempt, "log"> {
  enteredAt: number;
  records: JournalRecord[];
}

/**
 * What the card shows for a run: the one waiting at a human step, or the one that is going on. A run
 * that is paused, or waits for a change of its pipeline, has no card of this kind.
 */
export async function loadRunDetail(
  source: GateSource,
  runId: string,
  now: number = Date.now(),
  pick?: DecisionRef,
): Promise<GateDetail | undefined> {
  const run = await source.open(runId);
  if (!run) return undefined;
  return oneLoad(run, () => detailOf(run, now, pick));
}

/** One load of the card: its reads are shared where the run can share them. */
function oneLoad<T>(run: GateRun, read: () => Promise<T>): Promise<T> {
  return run.shareReads ? run.shareReads(read) : read();
}

async function detailOf(
  run: GateRun,
  now: number,
  pick: DecisionRef | undefined,
): Promise<GateDetail | undefined> {
  // A paused step has no card of this kind.
  if (pick?.kind === "pause" || pick?.kind === "question") return undefined;
  const [state, journal, next] = await Promise.all([run.state(), run.journal(), run.inspect()]);
  if ("waiting" in next) {
    if (next.waiting.reason !== "gate") return undefined;
    // Another gate of the fork than the one the engine names first: its card carries the prompt the
    // engine gave for it and the engine's own facts, but not the instructions (the answer has none).
    if (pick && pick.node !== next.waiting.node_slug) {
      if (!state.active.some((v) => v.node === pick.node && v.phase === "human")) return undefined;
      return build(run, state, journal, now, { node_slug: pick.node, prompt: pick.prompt });
    }
    return build(run, state, journal, now, next.waiting);
  }
  return state.status === "running" ? build(run, state, journal, now, undefined) : undefined;
}

export const loadGateDetail = loadRunDetail;

/**
 * The card of any run that can be read: a gate or a run that is going on as `loadRunDetail` reads it,
 * and otherwise (a pause, a finished run) the same facts without a question: its steps, its changes,
 * its logs and the last words a step left.
 */
export async function loadRunCard(
  source: GateSource,
  runId: string,
  now: number = Date.now(),
  pick?: DecisionRef,
): Promise<GateDetail | undefined> {
  const run = await source.open(runId);
  if (!run) return undefined;
  return oneLoad(run, async () => {
    const card = await detailOf(run, now, pick);
    if (card) return card;
    // Within the one load the state and the journal are not read again.
    const [state, journal] = await Promise.all([run.state(), run.journal()]);
    return build(run, state, journal, now, undefined);
  });
}

/** What a card needs of what the engine said the run waits for. */
type Waiting = { node_slug: string; prompt: string; instructions?: string };

async function build(
  run: GateRun,
  state: RunState,
  journal: JournalRecord[],
  now: number,
  waiting: Waiting | undefined,
): Promise<GateDetail> {
  const spec = await run.currentSpec(state);
  const active = state.active[0];
  const node =
    waiting?.node_slug ??
    active?.node ??
    String(journal.findLast((r) => r.event === "node_entered")?.node ?? "");
  const gate = waiting
    ? state.active.find((v) => v.node === node && v.phase === "human")
    : undefined;
  const attempt = gate?.attempt ?? active?.attempt ?? 1;
  const since = journal.findLast((r) => r.event === "gate_waiting" && r.node === node)?.ts;

  const [
    changed,
    afterGate,
    comments,
    reports,
    said,
    tokens,
    spoken,
    attachments,
    head,
    fresh,
    rerun,
    ends,
  ] = await Promise.all([
    run.changesSinceStart().catch((e: unknown) => unavailable(e)),
    waiting
      ? run.changesSinceGate(node).catch((e: unknown) => unavailable(e))
      : { kind: "changes" as const, files: {} },
    gate ? run.resultsOf(node, attempt).catch(() => undefined) : undefined,
    readReports(run, journal),
    waiting ? run.agentReport?.(since ?? state.startedAt).catch(() => undefined) : undefined,
    run
      .report?.()
      .then((r) => tokensOf(r.usage))
      .catch(() => undefined),
    run.agentLog?.().catch(() => undefined),
    readAttachments(run, node).catch(() => undefined),
    waiting ? run.head?.().catch(() => undefined) : undefined,
    waiting ? run.freshness?.().catch(() => undefined) : undefined,
    waiting ? run.rerunProgress?.(node).catch(() => undefined) : undefined,
    waiting ? run.approvalEnds?.(node).catch(() => undefined) : undefined,
  ]);
  const code = codeOf(spec, journal);
  const uncommitted =
    waiting !== undefined && head !== undefined
      ? await uncommittedAt(run, spec, state, node, fresh)
      : false;
  const branchesWrote = waiting !== undefined && editedWhileRunning(journal, node, since);
  const outputs = await readOutputs(run, journal);
  const reviews = await readReviews(run, journal);
  const items = stepChecks({ spec, journal, state, now, outputs, reviews });
  const visits = visitsOf(spec, journal, reports, node, gate ? attempt : undefined, now, items);
  const metrics = metricsOf(visits, state, now, tokens);
  return {
    kind: waiting ? "gate" : "running",
    node,
    attempt,
    position: positionOf(visits, node, waiting !== undefined),
    prompt: waiting?.prompt ?? "",
    ...(waiting?.instructions ? { instructions: waiting.instructions } : {}),
    ...(waiting || state.status !== "running" ? wordsOf(said, visits) : {}),
    visits,
    checks: latestChecks(visits),
    changes: summarize(changed),
    changedAfterChecks: afterGate.kind === "changes" ? Object.keys(afterGate.files) : [],
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    comments: (comments?.rows ?? []).map(commentOf),
    metrics,
    ...(spoken && spoken.length > 0 ? { agentLog: spoken } : {}),
    journal: logLines(journal, now, journal.length),
    ...(head === undefined ? {} : { head }),
    ...(code === undefined ? {} : { code }),
    ...freshnessOf(fresh),
    ...rerunOf(rerun),
    ...(uncommitted ? { uncommitted: true as const } : {}),
    ...(branchesWrote ? { branchesWrote: true as const } : {}),
    ...overridesOf(journal),
    ...(ends === undefined ? {} : { ends }),
  };
}

/** The checks a person overrode in the run (TASK-S8RK, step 4), oldest first: what a final approval goes past. */
export function overridesOf(journal: readonly JournalRecord[]): Pick<GateDetail, "overrides"> {
  const overrides: NonNullable<GateDetail["overrides"]> = [];
  for (const r of journal) {
    if (r.event !== "check_overridden") continue;
    if (typeof r.node !== "string" || typeof r.check_id !== "string") continue;
    overrides.push({
      node: r.node,
      ...(typeof r.attempt === "number" ? { attempt: r.attempt } : {}),
      check_id: r.check_id,
      ...(typeof r.kind === "string" ? { kind: r.kind } : {}),
      reason: typeof r.reason === "string" ? r.reason : "",
      at: r.at === "gate" ? "gate" : "pause",
      ts: r.ts,
    });
  }
  return overrides.length === 0 ? {} : { overrides };
}

/**
 * Whether a gate that approves a commit (a `merge` names it, or a `pr` step of the run ran) waits while the files
 * hold changes that are not in the commit the run is at (TASK-S8RK, step 2). Unknown says nothing.
 */
async function uncommittedAt(
  run: GateRun,
  spec: PipelineSpec,
  state: RunState,
  node: string,
  fresh: RunFreshnessFound | undefined,
): Promise<boolean> {
  if (run.headTree === undefined || fresh === undefined || fresh.state === "no_repo") return false;
  if (fresh.tree === undefined) return false;
  const approvesCommit = spec.nodes.some(
    (n) =>
      (n.kind === "merge" && n.params.approval === node) ||
      (n.kind === "pr" && (state.nodes[n.slug]?.attempt ?? 0) > 0),
  );
  if (!approvesCommit) return false;
  const committed = await run.headTree().catch(() => undefined);
  return committed !== undefined && committed !== fresh.tree;
}

/** Whether an edit at the gate changed the files while another branch was at work, since the gate was reached. */
function editedWhileRunning(
  journal: JournalRecord[],
  node: string,
  since: number | undefined,
): boolean {
  return journal.some(
    (r) =>
      r.event === "edited_while_running" &&
      r.gate === node &&
      (since === undefined || r.ts >= since),
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const CHECK_STATUSES = new Set(["queued", "in_progress", "completed"]);

/**
 * The pull request and the checks of the run from its journal: what the latest attempt of a `pr` step and of a `ci`
 * step found (`command_finished`, its `result` and `outcome`). Read without asking the code host: the gate shows what
 * the engine judged. What a record holds is read field by field, so a record that is not as expected shows less.
 */
export function codeOf(spec: PipelineSpec, journal: JournalRecord[]): GateCode | undefined {
  const kinds = new Map(spec.nodes.map((n) => [n.slug, n.kind]));
  const latest = (kind: string) =>
    journal.findLast(
      (r) =>
        r.event === "command_finished" &&
        typeof r.node === "string" &&
        kinds.get(r.node) === kind &&
        isRecord(r.result),
    );
  const out: GateCode = {};
  const pr = latest("pr");
  const p = pr?.result as Record<string, unknown> | undefined;
  if (
    p &&
    typeof p.number === "number" &&
    typeof p.url === "string" &&
    typeof p.head_sha === "string"
  ) {
    out.pr = {
      number: p.number,
      url: p.url,
      head_sha: p.head_sha,
      ...(typeof p.draft === "boolean" ? { draft: p.draft } : {}),
      ...(typeof p.mergeable === "boolean" || p.mergeable === null
        ? { mergeable: p.mergeable as boolean | null }
        : {}),
    };
  }
  const ci = latest("ci");
  const c = ci?.result as Record<string, unknown> | undefined;
  if (c && typeof c.head_sha === "string" && Array.isArray(c.checks)) {
    const checks: CodeCheckView[] = [];
    for (const one of c.checks) {
      if (
        !isRecord(one) ||
        typeof one.name !== "string" ||
        !CHECK_STATUSES.has(String(one.status))
      ) {
        continue;
      }
      checks.push({
        name: one.name,
        status: one.status as CodeCheckView["status"],
        ...(typeof one.conclusion === "string" ? { conclusion: one.conclusion } : {}),
        required: one.required === true,
        ...(typeof one.url === "string" ? { url: one.url } : {}),
      });
    }
    out.ci = {
      head_sha: c.head_sha,
      outcome:
        typeof ci?.outcome === "string" ? ci.outcome : ci?.passed === true ? "passed" : "failed",
      checks,
      reruns: typeof c.reruns === "number" ? c.reruns : 0,
    };
  }
  if (out.pr === undefined && out.ci === undefined) return undefined;
  const at = (r: JournalRecord | undefined) => (r === undefined ? -1 : journal.lastIndexOf(r));
  const later = at(pr) > at(ci) ? out.pr?.head_sha : out.ci?.head_sha;
  const pushed = later ?? out.pr?.head_sha ?? out.ci?.head_sha;
  if (pushed !== undefined) out.pushed = pushed;
  return out;
}

/**
 * The attachments of the run, every version of each name. The path of a stored file is read only for
 * an image that verifies: that is what the person opens; a text is shown here as its diff.
 */
async function readAttachments(run: GateRun, node: string): Promise<AttachmentView[] | undefined> {
  if (!run.gateAttachments || !run.listAttachments) return undefined;
  const { list, newSince } = await run.gateAttachments(node);
  const fresh = new Set(newSince);
  const listAttachments = run.listAttachments.bind(run);
  const named: (AttachmentView | undefined)[] = await Promise.all(
    list.map(async (latest) => {
      const history = await listAttachments({ name: latest.name });
      const versions = await Promise.all(
        history.map(async (info) => {
          const path =
            info.type !== "text" && info.state === "ok"
              ? await run
                  .readAttachment?.({ name: info.name, version: info.version })
                  .then((found) => (found.attachment.state === "ok" ? found.path : undefined))
                  .catch(() => undefined)
              : undefined;
          return {
            version: info.version,
            type: info.type,
            bytes: info.bytes,
            ...(info.lines === undefined ? {} : { lines: info.lines }),
            node: info.node,
            attempt: info.attempt,
            at: info.at,
            scanned: info.scanned,
            state: info.state,
            ...(path === undefined ? {} : { path }),
          };
        }),
      );
      return versions.length === 0
        ? undefined
        : { name: latest.name, versions, ...(fresh.has(latest.name) ? { fresh: true } : {}) };
    }),
  );
  return named.filter((one) => one !== undefined);
}

function unavailable(error: unknown): Changes {
  return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
}

function summarize(found: Changes): ChangeSummary {
  if (found.kind === "no_repo") return found;
  if (found.kind === "unavailable") return found;
  const files = Object.entries(found.files).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const note = found.note === undefined ? {} : { note: found.note };
  if (files.length === 0) return { kind: "none", ...note };
  return {
    kind: "files",
    files,
    totalFiles: files.length,
    totalLines: files.reduce((sum, [, lines]) => sum + lines, 0),
    ...note,
  };
}

const commentOf = (row: Record<string, unknown>): Comment => ({
  location: String(row.location ?? ""),
  description: String(row.description ?? ""),
});

const findingOf = (row: Record<string, unknown>): Finding => ({
  severity: String(row.severity ?? ""),
  ...commentOf(row),
});

/** The agent's words at the gate: its log first; failing that, the last summary a step handed in. */
function wordsOf(
  said: { text: string; ts: number } | undefined,
  visits: Visit[],
): { report?: AgentWords } {
  if (said) return { report: { text: said.text, ts: said.ts, from: "log" } };
  const last = visits.findLast((v) => v.attempt.summary !== undefined);
  return last?.attempt.summary === undefined
    ? {}
    : { report: { text: last.attempt.summary, ts: 0, from: "journal", step: last.slug } };
}

/**
 * What the commands and checks of the latest try of each step printed, by their `output.ref`: the tails their
 * cards show. An earlier try shows no tail; its full log is read on request.
 */
async function readOutputs(run: GateRun, journal: JournalRecord[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const keptOutput = run.keptOutput?.bind(run);
  if (keptOutput === undefined) return out;
  const latest = new Map<string, number>();
  for (const r of journal) {
    if (typeof r.node === "string" && typeof r.attempt === "number") {
      latest.set(r.node, Math.max(latest.get(r.node) ?? 0, r.attempt));
    }
  }
  const refs = new Set(
    journal
      .filter(
        (r) =>
          (r.event === "command_finished" || r.event === "check_finished") &&
          typeof r.node === "string" &&
          r.attempt === latest.get(r.node),
      )
      .map((r) => outputRefOf(r)?.ref)
      .filter((ref): ref is string => ref !== undefined),
  );
  await Promise.all(
    [...refs].map(async (ref) => {
      const text = await keptOutput(ref).catch(() => undefined);
      if (text !== undefined) out.set(ref, text);
    }),
  );
  return out;
}

/** What reviewers reported in the last round of each check judged in rounds, by `reviewKey`. */
async function readReviews(
  run: GateRun,
  journal: JournalRecord[],
): Promise<Map<string, Record<string, unknown>[]>> {
  const out = new Map<string, Record<string, unknown>[]>();
  const reviewRows = run.reviewRows?.bind(run);
  if (reviewRows === undefined) return out;
  await Promise.all(
    lastReviewRounds(journal).map(async (r) => {
      const rows = await reviewRows(r.node, r.attempt, r.index, r.round).catch(() => undefined);
      if (rows !== undefined) out.set(reviewKey(r.node, r.attempt, r.index, r.round), rows);
    }),
  );
  return out;
}

/** Every result report a step handed in, by `node:attempt`. */
async function readReports(run: GateRun, journal: JournalRecord[]): Promise<Map<string, Report>> {
  const out = new Map<string, Report>();
  const accepted = journal.filter(
    (r) =>
      r.event === "report_accepted" && typeof r.node === "string" && typeof r.attempt === "number",
  );
  await Promise.all(
    accepted.map(async (r) => {
      const report = await run.resultsOf(String(r.node), Number(r.attempt)).catch(() => undefined);
      if (!report) return;
      out.set(`${r.node}:${r.attempt}`, {
        completeness: report.completeness,
        findings: report.rows.map(findingOf),
      });
    }),
  );
  return out;
}

/** What the journal says about each try at each step, in the order the steps were entered. */
function visitsOf(
  spec: PipelineSpec,
  journal: JournalRecord[],
  reports: Map<string, Report>,
  start: string,
  /** The try of a human step the run waits at; nothing for a run that is going on. */
  waitingAt: number | undefined,
  now: number,
  /** The checks of each try as its card shows them, by `<step>:<try>`. */
  items?: ReadonlyMap<string, CheckItem[]>,
): Visit[] {
  const tries = new Map<string, Open>();
  const order: { slug: string; n: number; rework: boolean }[] = [];
  const current = new Map<string, number>(); // the try a step is on now, for records without one
  const keyOf = (slug: string, n: number) => `${slug}:${n}`;
  for (const r of journal) {
    if (typeof r.node !== "string") continue;
    const n = typeof r.attempt === "number" ? r.attempt : current.get(r.node);
    if (n === undefined) continue;
    const key = keyOf(r.node, n);
    let a = tries.get(key);
    if (!a) {
      a = { n, checks: [], enteredAt: 0, records: [] };
      tries.set(key, a);
    }
    a.records.push(r);
    switch (r.event) {
      case "node_entered":
        current.set(r.node, n);
        a.enteredAt = r.ts;
        a.from = r.ts;
        // The engine marks a re-entry only inside a visit; a step entered again by an edge has a later try.
        order.push({ slug: r.node, n, rework: r.rework === true || n > 1 });
        break;
      case "agent_completed":
        if (typeof r.summary === "string" && r.summary !== "") a.summary = r.summary;
        break;
      case "check_finished":
        if (typeof r.passed === "boolean") {
          a.checks.push({
            node: r.node,
            label: `${r.node} ${String(r.kind ?? "check")}`,
            passed: r.passed,
            ...(typeof r.duration_ms === "number" ? { ms: r.duration_ms } : {}),
          });
          if (!r.passed && typeof r.reason === "string") a.reason = r.reason;
        }
        break;
      case "command_finished":
        if (typeof r.passed === "boolean") {
          a.checks.push({
            node: r.node,
            label: r.node,
            passed: r.passed,
            ...(typeof r.duration_ms === "number" ? { ms: r.duration_ms } : {}),
          });
          if (typeof r.exit === "number") a.exit = r.exit;
          if (!r.passed && typeof r.reason === "string") a.reason = r.reason;
        }
        break;
      case "gate_decided":
        a.decision = {
          decision: String(r.decision ?? ""),
          ...(typeof r.reason === "string" && r.reason !== "" ? { reason: r.reason } : {}),
          by: deciderWords(r),
        };
        break;
      case "node_finished":
        a.outcome = String(r.outcome ?? "");
        a.ok = r.status === "passed";
        a.to = r.ts;
        if (a.enteredAt > 0) a.ms = r.ts - a.enteredAt;
        // A try that failed with no check or command saying why (a timeout, the agent's own failure) is
        // told why by the record that closes it. A person's rejection has its words in the decision.
        if (
          !a.ok &&
          a.reason === undefined &&
          a.decision === undefined &&
          typeof r.reason === "string" &&
          r.reason !== ""
        ) {
          a.reason = r.reason;
        }
        break;
    }
  }
  const kindOf = (slug: string) => spec.nodes.find((n) => n.slug === slug)?.kind ?? "";
  const finish = ({ enteredAt, records, ...attempt }: Open): Attempt => {
    // A try still going has been going since it was entered.
    const ms = attempt.ms ?? (enteredAt > 0 ? Math.max(0, now - enteredAt) : undefined);
    return {
      ...attempt,
      ...(ms === undefined ? {} : { ms }),
      log: logLines(records, now, records.length),
    };
  };
  const visits: Visit[] = order.map(({ slug, n, rework }) => {
    const open = tries.get(keyOf(slug, n)) as Open;
    const report = reports.get(keyOf(slug, n));
    const listed = items?.get(keyOf(slug, n));
    const attempt = listed?.length ? { ...finish(open), items: listed } : finish(open);
    const withReport = report ? { ...attempt, review: report } : attempt;
    const waiting =
      waitingAt !== undefined && slug === start && n === waitingAt && attempt.ok === undefined;
    const st: StepState =
      attempt.ok === true
        ? "done"
        : attempt.ok === false
          ? "failed"
          : waiting
            ? "waiting"
            : "running";
    return {
      slug,
      kind: kindOf(slug),
      human: kindOf(slug) === "human",
      state: st,
      rework,
      attempt: withReport,
    };
  });
  // Then where the usual outcomes lead from the gate, not yet entered.
  const seen = new Set(order.map((o) => o.slug));
  let at = start;
  for (let i = 0; i < LOOKAHEAD; i++) {
    const edge = spec.edges.find((e) => e.from === at && USUAL.includes(e.when));
    if (!edge || seen.has(edge.to)) break;
    seen.add(edge.to);
    visits.push({
      slug: edge.to,
      kind: kindOf(edge.to),
      human: kindOf(edge.to) === "human",
      state: "pending",
      rework: false,
      attempt: { n: 0, checks: [], log: [] },
    });
    at = edge.to;
  }
  return visits;
}

function positionOf(visits: Visit[], node: string, atGate: boolean): string {
  if (!atGate) {
    const steps = [...new Set(visits.map((v) => v.slug))];
    return `step ${steps.indexOf(node) + 1} of ${steps.length}`;
  }
  const gates = [...new Set(visits.filter((v) => v.human).map((v) => v.slug))];
  return `gate ${gates.indexOf(node) + 1} of ${gates.length}`;
}

/** The latest try of each step is the one the verdict rests on. */
function latestOf(visits: Visit[]): Visit[] {
  const last = new Map<string, Visit>();
  for (const v of visits) if (v.attempt.n > 0) last.set(v.slug, v);
  return [...last.values()];
}

function latestChecks(visits: Visit[]): CheckLine[] {
  return latestOf(visits).flatMap((v) => v.attempt.checks);
}

function checkCounts(visits: Visit[]): Pick<Metrics, "checksPassed" | "checksTotal"> {
  const checks = latestChecks(visits);
  return { checksPassed: checks.filter((c) => c.passed).length, checksTotal: checks.length };
}

/**
 * The tokens of the run as the engine measured them, and the estimate of their cost when every
 * model had a price. The engine counts up to its last pass, so this is a lower bound; it is marked
 * as approximate when the log was not read to its end.
 */
export function tokensOf(
  usage: UsageReport,
): { tokens: number; cost?: number; approx: boolean } | undefined {
  if (!("estimate" in usage)) return undefined;
  const t = usage.total.tokens;
  const cost = usage.total.cost.usd;
  return {
    tokens: t.input + t.output + t.cache_read + t.cache_write,
    ...(cost === null || usage.total.cost.partial ? {} : { cost }),
    approx: !usage.complete,
  };
}

function metricsOf(
  visits: Visit[],
  state: RunState,
  now: number,
  tokens: { tokens: number; cost?: number; approx: boolean } | undefined,
): Metrics {
  const total = Math.max(0, (state.finishedAt ?? now) - state.startedAt);
  const entered = visits.filter((v) => v.attempt.n > 0);
  const waitMs = entered.filter((v) => v.human).reduce((sum, v) => sum + (v.attempt.ms ?? 0), 0);
  const slugs = [...new Set(visits.map((v) => v.slug))];
  const done = slugs.filter((slug) => visits.findLast((v) => v.slug === slug)?.state === "done");
  return {
    workMs: Math.max(0, total - waitMs),
    waitMs,
    stepsDone: done.length,
    stepsTotal: slugs.length,
    retries: entered.length - new Set(entered.map((v) => v.slug)).size,
    ...checkCounts(visits),
    ...(tokens === undefined
      ? {}
      : {
          tokens: {
            total: tokens.tokens,
            ...(tokens.cost === undefined ? {} : { cost: tokens.cost }),
            approx: tokens.approx,
          },
        }),
  };
}

/**
 * The diff of one file, or why there is none. A failing read is an answer, not a crash. From where the run began, or
 * from where it reached the gate `since` (what changed after the person last looked there); `full`: with the whole
 * file as context, so the new text can be read from it.
 */
export async function loadDiff(
  source: GateSource,
  runId: string,
  path: string,
  options: DiffOptions = {},
): Promise<DiffState> {
  try {
    const run = await source.open(runId);
    // A version of an attachment is asked for under a key no project path can be (`ATTACHMENT_KEY`).
    const version = path.startsWith(ATTACHMENT_KEY) ? parseAttachmentKey(path) : undefined;
    const found = path.startsWith(ATTACHMENT_KEY)
      ? version &&
        (await run?.attachmentDiff?.(version.name, version.version, {
          ...(options.full ? { full: true } : {}),
          ...(options.since ? { since: options.since } : {}),
        }))
      : await run?.diffOf?.(path, options);
    return found
      ? { kind: "text", text: found.text, truncated: found.truncated }
      : { kind: "missing" };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

async function writer(
  source: GateSource,
  runId: string,
): Promise<GateRun & Required<Pick<GateRun, "reportResult">>> {
  const run = await source.open(runId);
  if (!run?.reportResult) throw new Error(`run ${runId} cannot take comments`);
  return run as GateRun & Required<Pick<GateRun, "reportResult">>;
}

function check(result: Written): void {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
}

/** Records a comment at the gate, the way the agent records the ones it is told: a row of the report. */
export async function addComment(
  source: GateSource,
  runId: string,
  node: string,
  attempt: number,
  comment: Comment,
): Promise<void> {
  const run = await writer(source, runId);
  check(await run.reportResult(node, attempt, { rows: [comment] }));
}

/** Takes one comment out, by its place in the list, by writing the list again without it. */
export async function removeComment(
  source: GateSource,
  runId: string,
  node: string,
  attempt: number,
  index: number,
): Promise<void> {
  const run = await writer(source, runId);
  const rows = (await run.resultsOf(node, attempt))?.rows ?? [];
  if (index < 0 || index >= rows.length) throw new Error("that comment is already gone");
  check(
    await run.reportResult(
      node,
      attempt,
      { rows: rows.filter((_, i) => i !== index) },
      { replace: true },
    ),
  );
}
