/**
 * What the pipeline screens work out without drawing (`docs/pipelines.md`, "The window"): the order a run goes
 * through the steps, which ways are a step's way back, what a step says in a few words, the templates a new pipeline
 * starts from, the project's rules of who takes a task in words, the tabs of a step's window, and the differences
 * between two texts. Pure, so a test reads it without a browser.
 *
 * The layout reads the steps as a run goes. The main path (the first step, then each step's way on its success) is the
 * first column; a fork puts its other branches beside it on the same rows; a step reached only on another outcome
 * (a way out on a failure, a step's own outcome) stands in a column to the right, below the step it comes from. A way
 * to a step above is a way back. The diagram lays the rows out one after another, left to right (`pipeline-diagram.tsx`).
 */
import type {
  PipelineEdgeSpec,
  PipelineEdit,
  PipelineNodeSpec,
  PipelineNodeStats,
  PipelineSpecView,
  ServeStartRule,
} from "@kodel-ai/node-client";
import type { ModelChoice } from "@kodel-ai/pipeline-core";

export interface PlacedNode {
  slug: string;
  kind: string;
  col: number;
  row: number;
}

export type WayKind = "down" | "side" | "back";

export interface PlacedEdge extends PipelineEdgeSpec {
  /** `down`: a line on to a step below; `side`: a line to a step on the same row; `back`: to a step above. */
  way: WayKind;
  /** Taken on the step's success. */
  main: boolean;
}

export interface Layout {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  rows: number;
  cols: number;
  /** The heads of each fork, by the step that forks. */
  forks: Map<string, string[]>;
}

const successOf = (node: PipelineNodeSpec | undefined): string =>
  node?.emits.success[0] ?? "passed";

/**
 * Where each step stands: see the file's comment. A way back is one that closes a loop (found by a walk from the first
 * step that takes each step's ways on its success first); every other way goes down. A step's row is the longest
 * path of ways down to it, so a detour beside the main path rejoins it below. Steps no way reaches stand at the bottom.
 */
export function layoutPipeline(spec: PipelineSpecView): Layout {
  const byslug = new Map(spec.nodes.map((n) => [n.slug, n]));
  const outOf = (slug: string) => {
    const when = successOf(byslug.get(slug));
    const all = spec.edges.filter((e) => e.from === slug && byslug.has(e.to));
    return [...all.filter((e) => e.when === when), ...all.filter((e) => e.when !== when)];
  };
  // The ways that close a loop.
  const back = new Set<PipelineEdgeSpec>();
  const state = new Map<string, "open" | "done">();
  const walk = (slug: string) => {
    state.set(slug, "open");
    for (const edge of outOf(slug)) {
      const seen = state.get(edge.to);
      if (seen === "open") back.add(edge);
      else if (seen === undefined) walk(edge.to);
    }
    state.set(slug, "done");
  };
  if (byslug.has(spec.entry)) walk(spec.entry);
  // Rows: the longest path of ways down (the graph without its ways back has no loop).
  const rank = new Map<string, number>();
  const rankOf = (slug: string, guard = 0): number => {
    const known = rank.get(slug);
    if (known !== undefined) return known;
    if (guard > spec.nodes.length) return 0;
    const into = spec.edges.filter((e) => e.to === slug && !back.has(e) && state.has(e.from));
    const r =
      slug === spec.entry ? 0 : Math.max(0, ...into.map((e) => rankOf(e.from, guard + 1) + 1));
    rank.set(slug, r);
    return r;
  };
  for (const slug of state.keys()) rankOf(slug);

  const forks = new Map<string, string[]>();
  for (const node of spec.nodes) {
    const groups = new Map<string, string[]>();
    for (const e of spec.edges.filter((x) => x.from === node.slug)) {
      groups.set(e.when, [...(groups.get(e.when) ?? []), e.to]);
    }
    for (const heads of groups.values()) if (heads.length > 1) forks.set(node.slug, heads);
  }

  const out = new Map<string, PlacedNode>();
  const taken = new Set<string>();
  const cell = (col: number, row: number) => `${col}:${row}`;
  const place = (slug: string, col: number) => {
    const node = byslug.get(slug);
    const row = rank.get(slug);
    if (!node || row === undefined || out.has(slug)) return;
    out.set(slug, { slug, kind: node.kind, col, row });
    taken.add(cell(col, row));
  };
  const onward = (slug: string) => {
    const when = successOf(byslug.get(slug));
    return spec.edges.filter((e) => e.from === slug && e.when === when && !back.has(e));
  };
  // The main path in the first column, and the other branches of each fork beside it.
  let at: string | undefined = spec.entry;
  while (at !== undefined && !out.has(at) && rank.has(at)) {
    place(at, 0);
    const ways = onward(at);
    ways.slice(1).forEach((edge, k) => {
      let cur: string | undefined = edge.to;
      while (cur !== undefined && !out.has(cur) && byslug.get(cur)?.join === undefined) {
        let col = k + 1;
        while (taken.has(cell(col, rank.get(cur) ?? 0))) col += 1;
        place(cur, col);
        cur = onward(cur)[0]?.to;
      }
    });
    at = ways[0]?.to;
  }
  // The rest, by row: in the column of the step it comes from when that one is beside the main path, else the first
  // free column to the right.
  const rest = [...rank.keys()]
    .filter((slug) => !out.has(slug))
    .sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  for (const slug of rest) {
    const row = rank.get(slug) ?? 0;
    const from = spec.edges
      .filter((e) => e.to === slug && !back.has(e))
      .map((e) => out.get(e.from))
      .find((n) => n !== undefined);
    let col = from !== undefined && from.col > 0 ? from.col : 1;
    while (taken.has(cell(col, row))) col += 1;
    place(slug, col);
  }
  // Steps no way reaches.
  let bottom = Math.max(-1, ...[...out.values()].map((n) => n.row)) + 1;
  for (const node of spec.nodes) {
    if (out.has(node.slug)) continue;
    out.set(node.slug, { slug: node.slug, kind: node.kind, col: 0, row: bottom });
    bottom += 1;
  }

  const nodes = spec.nodes.map((n) => out.get(n.slug)).filter((n): n is PlacedNode => !!n);
  const edges: PlacedEdge[] = spec.edges.map((e) => {
    const a = out.get(e.from);
    const b = out.get(e.to);
    const main = e.when === successOf(byslug.get(e.from));
    if (!a || !b || back.has(e)) return { ...e, way: "back", main };
    const way: WayKind =
      b.row > a.row ? "down" : b.row === a.row && b.col !== a.col ? "side" : "back";
    return { ...e, way, main };
  });
  return {
    nodes,
    edges,
    rows: Math.max(0, ...nodes.map((n) => n.row)) + 1,
    cols: Math.max(0, ...nodes.map((n) => n.col)) + 1,
    forks,
  };
}

/** The ways back of a step, as its mark says them: `↺ impl`, `↺ impl +1`. */
export function backMark(slug: string, layout: Layout): string | undefined {
  const back = layout.edges.filter((e) => e.from === slug && e.way === "back");
  const first = back[0];
  if (first === undefined) return undefined;
  const others = new Set(back.map((e) => e.to)).size - 1;
  return `↺ ${first.to}${others > 0 ? ` +${others}` : ""}`;
}

/** Seconds as the screens say them: `20s`, `3m`, `1h 12m`. */
export function shortDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/** How often a step fails, as a whole percent of its attempts; none before it was tried. */
export function failRate(stats: PipelineNodeStats | undefined): number | undefined {
  if (stats === undefined || stats.attempts === 0) return undefined;
  return Math.round((stats.failed / stats.attempts) * 100);
}

/** What a step is, for its holder badge: `agent`, `command`, `you`. */
export function holderOf(kind: string): string {
  return kind === "human" ? "you" : kind;
}

/** The one line a step's block says under its title: the step's own description, if the pipeline gives one. */
export function stepLineOf(node: PipelineNodeSpec): string | undefined {
  return node.description;
}

/** The main text of a step: its prompt, its command, or what the person is asked. */
export function workOf(node: PipelineNodeSpec): { field: string; text: string } | undefined {
  for (const field of ["prompt", "command", "instructions"]) {
    const value = node.params[field];
    if (typeof value === "string") return { field, text: value };
  }
  return undefined;
}

/** A check in words: `result: findings table`, `diff: docs/**, changed_only`, `command: bun test`. */
export function checkWords(check: { kind: string; params: Record<string, unknown> }): string {
  const p = check.params;
  switch (check.kind) {
    case "command":
      return String(p.command ?? "");
    case "diff": {
      const paths = Array.isArray(p.paths) ? (p.paths as unknown[]).join(", ") : "";
      return [paths, typeof p.mode === "string" ? p.mode : undefined].filter(Boolean).join(" · ");
    }
    case "result": {
      const columns =
        p.columns !== null && typeof p.columns === "object" ? Object.keys(p.columns) : [];
      return columns.join(" · ");
    }
    case "attachment":
      return String(p.name ?? "");
    default:
      return Object.keys(p).join(", ");
  }
}

/** A column of a result check that fails the step: the values it may take (an enum) and which of them fail it. */
export interface FailWhen {
  column: string;
  values: string[];
  failing: string[];
}

/** Every column of the `fail_when` of a result check or a reviewer, in the order of the file. */
export function failWhenAll(check: { kind: string; params: Record<string, unknown> }): FailWhen[] {
  if (check.kind !== "result" && check.kind !== "agent") return [];
  const columns = check.params.columns as Record<string, unknown> | undefined;
  const when = check.params.fail_when as Record<string, unknown> | undefined;
  if (!columns || !when) return [];
  return Object.keys(when).map((column) => {
    const type = columns[column] as { enum?: unknown } | undefined;
    const values = Array.isArray(type?.enum) ? (type.enum as unknown[]).map(String) : [];
    const failing = Array.isArray(when[column]) ? (when[column] as unknown[]).map(String) : [];
    return { column, values, failing };
  });
}

/** The first column of `fail_when`, with the others (`more`) when it has several. */
export function failWhen(check: {
  kind: string;
  params: Record<string, unknown>;
}): (FailWhen & { more?: FailWhen[] }) | undefined {
  const [first, ...more] = failWhenAll(check);
  if (first === undefined) return undefined;
  return more.length === 0 ? first : { ...first, more };
}

// ── the differences of two texts ─────────────────────────────────────────────

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  /** The line's number in the new text (same, add) or the old one (del). */
  n: number;
}

/** A line diff of two texts (an LCS over lines; a pipeline is a few hundred lines at most). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  // Trim what is the same at both ends, so the table is small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const mid = (() => {
    const x = a.slice(start, endA);
    const y = b.slice(start, endB);
    const t: number[][] = Array.from({ length: x.length + 1 }, () =>
      new Array(y.length + 1).fill(0),
    );
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        const row = t[i] as number[];
        row[j] =
          x[i] === y[j]
            ? ((t[i + 1] as number[])[j + 1] ?? 0) + 1
            : Math.max((t[i + 1] as number[])[j] ?? 0, row[j + 1] ?? 0);
      }
    }
    const lines: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        lines.push({ kind: "same", text: x[i] as string, n: start + j + 1 });
        i += 1;
        j += 1;
      } else if (
        j < y.length &&
        (i >= x.length || ((t[i] as number[])[j + 1] ?? 0) > ((t[i + 1] as number[])[j] ?? 0))
      ) {
        lines.push({ kind: "add", text: y[j] as string, n: start + j + 1 });
        j += 1;
      } else {
        lines.push({ kind: "del", text: x[i] as string, n: start + i + 1 });
        i += 1;
      }
    }
    return lines;
  })();
  return [
    ...a.slice(0, start).map((text, i) => ({ kind: "same" as const, text, n: i + 1 })),
    ...mid,
    ...a.slice(endA).map((text, i) => ({ kind: "same" as const, text, n: endB + i + 1 })),
  ];
}

/** The hunks of a diff: the changed lines with `context` lines around, the rest folded to a count. */
export function hunks(lines: DiffLine[], context = 3): ({ fold: number } | DiffLine)[] {
  const near = new Set<number>();
  lines.forEach((line, i) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++)
      near.add(k);
  });
  const out: ({ fold: number } | DiffLine)[] = [];
  let folded = 0;
  lines.forEach((line, i) => {
    if (near.has(i)) {
      if (folded > 0) out.push({ fold: folded });
      folded = 0;
      out.push(line);
    } else folded += 1;
  });
  if (folded > 0) out.push({ fold: folded });
  return out;
}

/** Lines added and removed. */
export function diffCounts(lines: DiffLine[]): { add: number; del: number } {
  return {
    add: lines.filter((l) => l.kind === "add").length,
    del: lines.filter((l) => l.kind === "del").length,
  };
}

// ── templates ────────────────────────────────────────────────────────────────

/** A start of a new pipeline (`docs/pipelines.md`, "The window"): Plan first is the base, the others say how they differ. */
export interface PipelineTemplate {
  name: string;
  title: string;
  /** One line on the card. */
  text: string;
  /** How it differs from the base, under the preview. */
  note: string;
  recommended?: true;
  /** A one-step pipeline whose prompt is a text the person writes: no diagram is shown for it. */
  skill?: true;
  yaml: string;
}

// The check command of a template is an example: kodel cannot know the project's own.
const CHECK_COMMAND = "bun test";

const REVIEW_COLUMNS = `        columns:
          severity: { enum: [blocker, major, minor] }
          location: location
          description: text
        fail_when: { severity: [blocker, major] }`;

const reviewer = (prompt: string, rounds: number): string => `      - kind: agent
        prompt: |
          ${prompt}
        max_rounds: ${rounds}
        carry_findings: true
${REVIEW_COLUMNS}`;

const PLAN = (reviewers: string[]): string => `  - slug: plan
    name: Plan
    description: The agent reads the code and writes a plan of the task.
    kind: agent
    prompt: |
      Task: {{task}}
      Read the code this task touches and write a plan: the goal, the files it changes, the steps, how it is
      tested, the risks. Do not change any file of the project.
    reports:
      - name: plan.md
        format: |
          ## Goal
          ## Files
          ## Steps
          ## Tests
          ## Risks
    checks:
${reviewers.join("\n")}

  - slug: plan-approval
    name: Review & approve plan
    description: You read the plan and approve it, or send it back with what to change.
    kind: human
    prompt: Read the plan (plan.md). Approve it, or send it back with what to change.
`;

const IMPL = (planned: boolean, reviewers: string[]): string => `  - slug: impl
    name: Implement
    description: The agent makes the change with tests; kodel runs the project's check.
    kind: agent
    prompt: |
      Task: {{task}}
${planned ? "      Implement the approved plan (read plan.md with pipeline_attachment_read), with tests for the changed\n      behaviour." : "      Make the change, with tests for the changed behaviour."}
      Commit it on the run's branch. Do not push: the engine pushes.
    checks:
      # An example: replace it with your project's check.
      - { kind: command, command: ${CHECK_COMMAND} }
${reviewers.join("\n")}
`;

// CI comes before the person's look: a \`ci\` step cannot end a run (each of its outcomes needs a way on), and the
// person approves a change whose checks they can see.
const END = `  - slug: pr
    name: Pull request
    description: kodel pushes the branch and opens its pull request.
    kind: pr
    title: "{{task}}"

  - slug: ci
    name: Wait for CI
    description: kodel waits for the checks of the pull request; a red check goes back to the agent.
    kind: ci

  - slug: final-approval
    name: Review & approve result
    description: You look at the pull request with its checks and approve it, or send it back.
    kind: human
    prompt: Look at the pull request, its checks and the reviewers' notes. Approve it, or send it back with what to change.
`;

const END_EDGES = `  - { from: impl, to: pr }
  - { from: pr, to: ci }
  - { from: pr, to: impl, when: conflicts }
  - { from: pr, to: impl, when: failed }
  - { from: ci, to: final-approval }
  - { from: ci, to: impl, when: failed }
  - { from: final-approval, to: impl, when: rejected }
`;

const PLAN_EDGES = `  - { from: plan, to: plan-approval }
  - { from: plan-approval, to: impl }
  - { from: plan-approval, to: plan, when: rejected }
`;

const PLAN_REVIEW = reviewer(
  "Critique the plan (plan.md) against the task and the code: missing steps, wrong assumptions, risks it does not name.",
  2,
);
const CODE_REVIEW = reviewer(
  "Review the change against the task and the plan: bugs, missing tests, changes the task did not ask for.",
  3,
);

const head = (name: string, description: string) => `version: 1
name: ${name}
description: ${JSON.stringify(description)}

nodes:
`;

export const TEMPLATES: PipelineTemplate[] = [
  {
    name: "plan-first",
    title: "Plan first",
    text: "You approve a plan before any code, and the result with its pull request and CI.",
    note: "The base: the agent plans, a second agent reviews the plan, you approve it; then the change with its check and review, the pull request and CI, and your look.",
    recommended: true,
    yaml: `${head("plan-first", "You approve a plan before any code, and the result with its pull request and CI.")}${PLAN([PLAN_REVIEW])}
${IMPL(true, [CODE_REVIEW])}
${END}
edges:
${PLAN_EDGES}${END_EDGES}`,
  },
  {
    name: "quick-fix",
    title: "Quick fix",
    text: "Plan first without the plan: for small, clear tasks.",
    note: "Plan first without Plan and Review & approve plan, and without a reviewer: the agent starts from the task.",
    yaml: `${head("quick-fix", "A small, clear change: the agent makes it, kodel opens its pull request, you approve it.")}${IMPL(false, [])}
${END}
edges:
${END_EDGES}`,
  },
  {
    name: "careful",
    title: "Careful",
    text: "Plan first with second agents reviewing the plan and the code.",
    note: "Plan first + a second reviewer of the plan and a second reviewer of the code, each in rounds. Slower and dearer, fewer returns at your review.",
    yaml: `${head("careful", "Plan first with two reviewers of the plan and two of the code.")}${PLAN(
      [
        PLAN_REVIEW,
        reviewer(
          "Check that the plan (plan.md) can be done as written: each step names its files, the tests prove the task, nothing is left unsaid.",
          2,
        ),
      ],
    )}
${IMPL(true, [
  CODE_REVIEW,
  reviewer(
    "Look for what the change could break: callers of what it changed, errors it does not handle, secrets or data it exposes.",
    2,
  ),
])}
${END}
edges:
${PLAN_EDGES}${END_EDGES}`,
  },
  {
    name: "skill",
    title: "Just a skill",
    text: "No diagram: the agent works the task by your instructions, as without a pipeline.",
    note: "One instruction instead of steps. kodel checks nothing on the way and nobody waits for you in between: you see the result at the end. Add steps later, when you know which you want.",
    skill: true,
    yaml: `${head("skill", "The agent works the task by one instruction.")}  - slug: work
    name: Work
    description: The agent works the task by your instructions.
    kind: agent
    prompt: |
      Task: {{task}}
`,
  },
];

/** The text of an empty pipeline named `name`: one step, so that it reads as a pipeline at once. */
export function emptyPipeline(name: string): string {
  return `version: 1
name: ${name}
description: ""

nodes:
  - slug: work
    kind: agent
    prompt: |
      Task: {{task}}
`;
}

/** A template's text under another name. */
export function renamed(yaml: string, name: string): string {
  return yaml.replace(/^name: .*$/m, `name: ${name}`);
}

/** A pipeline's name is its file's: lowercase letters, digits and dashes. */
export const PIPELINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** What the agent is asked when the person asks it to change a pipeline in words. */
export function askToChange(name: string, words: string): string {
  return `Change the pipeline "${name}" of this project: ${words.trim()}

Read pipeline_docs first, start from the yaml of pipeline_resolve, and propose the whole new text with pipeline_propose_change (without run_id), with a summary of what changed and why. Do not write any pipeline file yourself: the person reviews the proposal in the window and accepts it there.`;
}

/** What the agent is asked when the person asks it to design a new pipeline. */
export function askToDesign(words: string): string {
  return `/kodel-design ${words.trim()}`.trim();
}

/**
 * Where the pipelines are kept and what a save does there, as the list says it (`docs/pipelines.md`). In the repository
 * the node writes the file in the working copy and commits nothing: the person commits it like any other change.
 */
export function placeText(store: "home" | "project"): string {
  return store === "home"
    ? "Kept on this machine, by the node: not in the repository, so a save needs no commit."
    : "Kept in the repository: a save or an accepted proposal writes the file in the working copy and commits nothing; commit it like any other change.";
}

/**
 * How many steps of the new pipeline (`total`) a change leaves as they are: every step but the ones it adds or changes.
 * A removed step is not among the new pipeline's steps, so it is not taken from them.
 */
export function unchangedSteps(
  changes: readonly { changes: readonly string[] }[],
  total: number,
): number {
  return Math.max(0, total - changes.filter((c) => !c.changes.includes("removed")).length);
}

// ── which pipeline takes a task (`serve.start`, `docs/serve.md`) ─────────────

/** One rule of `serve.start` as the window reads it: its place in the order and what it takes, in words. */
export interface TakeRule {
  /** 0-based place among the project's rules. */
  index: number;
  pipeline: string;
  /** The engine of the agents it starts: the rule's, else claude. */
  engine: string;
  /** The rule names no engine. */
  defaultEngine: boolean;
  /** What tasks it takes, in words: `approved tasks · source github · priority high`. */
  words: string;
}

const listWords = (name: string, values: readonly string[] | undefined): string | undefined =>
  values === undefined || values.length === 0 ? undefined : `${name} ${values.join(" or ")}`;

/** A rule's `match` in words. */
export function matchWords(rule: ServeStartRule): string {
  const m = rule.match ?? {};
  const parts = [
    m.approval === "any" ? "any task" : "approved tasks",
    listWords("source", m.source),
    listWords("status", m.status),
    listWords("priority", m.priority),
    m.parent !== undefined ? `under ${m.parent}` : undefined,
  ].filter((x): x is string => x !== undefined);
  return parts.join(" · ");
}

/** The rules of a project in their order, in words. */
export function takeRules(start: readonly ServeStartRule[]): TakeRule[] {
  return start.map((rule, index) => ({
    index,
    pipeline: rule.pipeline,
    engine: rule.engine ?? "claude",
    defaultEngine: rule.engine === undefined,
    words: matchWords(rule),
  }));
}

/**
 * What the node starts on its own in a project, by its pipelines: `start` absent is no rule at all (one pipeline takes
 * every approved task; several take none), `[]` is "nothing on its own".
 */
export interface Takes {
  /** The rules in order, with a rule of the window's own making when the config writes none and one pipeline takes all. */
  rules: TakeRule[];
  /** What happens to a task no rule takes. */
  leftover: string;
  /** The config writes no rule. */
  implicit: boolean;
}

export function takesOf(
  start: readonly ServeStartRule[] | undefined,
  pipelines: readonly string[],
): Takes {
  if (start === undefined) {
    const only = pipelines.length === 1 ? pipelines[0] : undefined;
    if (only !== undefined) {
      return {
        rules: [
          {
            index: 0,
            pipeline: only,
            engine: "claude",
            defaultEngine: true,
            words: "approved tasks",
          },
        ],
        leftover: "No rule is written: the one pipeline takes every approved task.",
        implicit: true,
      };
    }
    return {
      rules: [],
      leftover:
        pipelines.length === 0
          ? "No pipeline yet: the node starts nothing on its own."
          : `${pipelines.length} pipelines and no rule: the node starts nothing on its own until a rule says which takes a task.`,
      implicit: true,
    };
  }
  if (start.length === 0) {
    return {
      rules: [],
      leftover: "The rules say the node starts nothing on its own.",
      implicit: false,
    };
  }
  return {
    rules: takeRules(start),
    leftover: "A task that fits no rule waits for you to start it.",
    implicit: false,
  };
}

/** The ordinal a rule's place is said with: `1st`, `2nd`, `3rd`, `4th`. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}

// ── the window of a step ─────────────────────────────────────────────────────

/** A tab of a step's window: its name and, where it lists things, how many. */
export interface StepTab {
  id: "basics" | "prompt" | "report" | "reviewers" | "checks" | "message" | "answer";
  label: string;
  count?: number;
}

/** The kinds of step the window knows; any other (a plugin's) shows its Basics only. */
export const KNOWN_KINDS = new Set(["agent", "human", "command", "pr", "ci", "merge"]);

/** The reviewers of a step: its checks of kind `agent`, with their place among the checks. */
export function reviewersOf(
  node: PipelineNodeSpec,
): { check: PipelineNodeSpec["checks"][number]; at: number }[] {
  return node.checks.map((check, at) => ({ check, at })).filter((c) => c.check.kind === "agent");
}

/** The other checks of a step: every one that is not a reviewer. */
export function plainChecksOf(
  node: PipelineNodeSpec,
): { check: PipelineNodeSpec["checks"][number]; at: number }[] {
  return node.checks.map((check, at) => ({ check, at })).filter((c) => c.check.kind !== "agent");
}

/** The reports a step is asked to keep with the run (`params.reports`). */
export function reportsOf(
  node: PipelineNodeSpec,
): { name: string; format?: string; language?: string }[] {
  const r = node.params.reports;
  if (!Array.isArray(r)) return [];
  return r.filter(
    (x): x is { name: string; format?: string; language?: string } =>
      x !== null && typeof x === "object" && typeof (x as { name?: unknown }).name === "string",
  );
}

/**
 * The tabs of a step's window by its kind. An agent with its own `engine:` takes no reviewers and no reports (the
 * engine refuses them there), so it has no such tabs.
 */
export function stepTabs(node: PipelineNodeSpec): StepTab[] {
  switch (node.kind) {
    case "agent": {
      const own = typeof node.params.engine === "string";
      return own
        ? [
            { id: "basics", label: "Basics" },
            { id: "prompt", label: "Prompt" },
            { id: "checks", label: "Checks", count: node.checks.length },
          ]
        : [
            { id: "basics", label: "Basics" },
            { id: "prompt", label: "Prompt" },
            { id: "report", label: "Report", count: reportsOf(node).length },
            { id: "reviewers", label: "Reviewers", count: reviewersOf(node).length },
            { id: "checks", label: "Checks", count: plainChecksOf(node).length },
          ];
    }
    case "human":
      return [
        { id: "basics", label: "Basics" },
        { id: "message", label: "Message" },
        { id: "answer", label: "Answer" },
      ];
    case "command":
      return [
        { id: "basics", label: "Basics" },
        { id: "checks", label: "Checks", count: node.checks.length },
      ];
    default:
      return [{ id: "basics", label: "Basics" }];
  }
}

/** Who does a step, as its block says it: `agent`, `you` or `kodel` (a command or the code host). */
export function roleOf(kind: string): "agent" | "you" | "kodel" {
  return kind === "agent" ? "agent" : kind === "human" ? "you" : "kodel";
}

/** What a step of kodel's own does, in words, for the steps that have no text of their own. */
export function kodelWords(node: PipelineNodeSpec): string | undefined {
  switch (node.kind) {
    case "pr":
      return "kodel pushes the run's branch and opens its pull request on the code host.";
    case "ci":
      return "kodel waits for the checks of the pull request.";
    case "merge":
      return `kodel merges the pull request the person approved at ${String(node.params.approval ?? "the gate")}.`;
    default:
      return undefined;
  }
}

/** A free slug for a step the diagram adds: `step`, `check`, `approval`, then `-2`, `-3`. */
export function newSlug(kind: string, taken: ReadonlySet<string>): string {
  const base = kind === "human" ? "approval" : kind === "command" ? "check" : "step";
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}

/**
 * The way a step the diagram adds goes on a failure: a command (`failed`) or the person's approval (`rejected`) needs
 * one, and it goes back to the step it was added after. The edit appends it after the ways `add_step` writes, so its
 * place is counted as `add_step` counts them (`pipeline-edit.ts`): the ways on from `after` on its success now leave
 * the new step, one per label, and a step with none gets one way to the new step.
 */
export function failureWayOf(
  spec: PipelineSpecView,
  after: string,
  slug: string,
  kind: string,
): PipelineEdit | undefined {
  const when = kind === "command" ? "failed" : kind === "human" ? "rejected" : undefined;
  if (when === undefined) return undefined;
  const success = successOf(spec.nodes.find((n) => n.slug === after));
  const onward = spec.edges.filter((e) => e.from === after && e.when === success);
  const labels = new Set(onward.map((e) => e.when)).size;
  const count = spec.edges.length - (onward.length - labels) + Math.max(onward.length, 1);
  return { op: "set", path: ["edges", count], value: { from: slug, to: after, when } };
}

/**
 * The model and reasoning an engine runs with when a step or a rule names none: the model the engine marks as its
 * default (else its first), and that model's default effort (else its first). Absent until the engine listed its
 * models to the node.
 */
export function defaultChoice(
  models: readonly ModelChoice[] | undefined,
  model?: string,
): { model?: ModelChoice; effort?: string } {
  const list = models ?? [];
  const chosen =
    (model === undefined ? undefined : list.find((m) => m.id === model)) ??
    list.find((m) => m.default) ??
    list[0];
  if (chosen === undefined) return {};
  return { model: chosen, effort: chosen.default_effort ?? chosen.efforts?.[0] };
}

/** A model and its reasoning as a block or a bar says them: `Opus 4.5 · high`. */
export function choiceWords(c: { model?: ModelChoice; effort?: string }): string | undefined {
  if (c.model === undefined) return undefined;
  return c.effort === undefined ? c.model.label : `${c.model.label} · ${c.effort}`;
}
