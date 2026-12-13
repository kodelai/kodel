/** @jsxImportSource preact */
/**
 * The diagram of a pipeline (`docs/pipelines.md`, "The window"): one block per step, in the order a run goes, left
 * to right and wrapping. A block says who does the step (the agent, you, kodel), what it does in one line, and what
 * stands around it (its engine and model, its reviewers, kodel's checks, its report, how long it takes). The ways
 * back and the ways taken only on an outcome are said in words under the blocks. While the person edits, a `+`
 * between two blocks adds a step there.
 */
import type { PipelineNodeSpec, PipelineNodeStats, PipelineSpecView } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { EngineIcon } from "./icons";
import {
  choiceWords,
  failRate,
  kodelWords,
  layoutPipeline,
  plainChecksOf,
  reportsOf,
  reviewersOf,
  roleOf,
  shortDuration,
  stepLineOf,
} from "./pipelines-model";
import { engineDefault, type Lead } from "./pipelines-shared";

/** What the draft changed, by step: `added`, `work`, `checks`, `routing`. */
export type Changes = Map<string, string[]>;

/** The kinds of step the `+` adds, in the person's words. */
const ADDS: { kind: string; title: string; text: string; role: "agent" | "you" | "kodel" }[] = [
  { kind: "agent", title: "Agent step", text: "The agent does something.", role: "agent" },
  {
    kind: "command",
    title: "Check",
    text: "kodel runs a command: tests, a linter, a scanner.",
    role: "kodel",
  },
  { kind: "human", title: "Your approval", text: "The run waits for you.", role: "you" },
];
const LATER: { title: string; text: string }[] = [
  { title: "Reviewer", text: "A second agent looks at the work of the step before." },
  { title: "Describe it", text: "Say it in words; the manager proposes the step." },
];

/** The steps in the order a run goes: the main path first, a step reached only on an outcome after the one it comes from. */
export function stepOrder(spec: PipelineSpecView): {
  node: PipelineNodeSpec;
  side?: { from: string; when: string; fork: boolean; onward: boolean };
}[] {
  const layout = layoutPipeline(spec);
  const by = new Map(spec.nodes.map((n) => [n.slug, n]));
  const placed = [...layout.nodes].sort((a, b) => a.row - b.row || a.col - b.col);
  return placed.flatMap((p) => {
    const node = by.get(p.slug);
    if (node === undefined) return [];
    if (p.col === 0) return [{ node }];
    const into = layout.edges.find((e) => e.to === p.slug && e.way !== "back");
    if (into === undefined) return [{ node }];
    // A head of a fork stands beside the main path; any other way aside goes on one outcome.
    const fork = layout.forks.get(into.from)?.includes(p.slug) === true;
    // A step on after a step aside (its first success) goes on that branch: it says so, not an outcome.
    const onward = by.get(into.from)?.emits.success[0] === into.when;
    return [{ node, side: { from: into.from, when: into.when, fork, onward } }];
  });
}

const titleOf = (n: PipelineNodeSpec | undefined, slug: string) => n?.name ?? slug;

/**
 * The model a block says: the step's own, else the one its engine (the step's, else the lead's) runs by default,
 * with its reasoning. Never "default": a model not known yet says the engine's name.
 */
function modelWords(node: PipelineNodeSpec, lead: Lead | undefined): string {
  const own = typeof node.params.engine === "string" ? node.params.engine : undefined;
  const engine = own ?? lead?.engine ?? "claude";
  const model = typeof node.params.model === "string" ? node.params.model : undefined;
  const choice = own ? engineDefault(lead, engine) : { model: lead?.model, effort: lead?.effort };
  if (model !== undefined) {
    const listed = lead?.engines
      .find((e) => e.name === engine)
      ?.models?.find((m) => m.id === model);
    return listed?.label ?? model;
  }
  return choiceWords(choice) ?? engine;
}

function Block(props: {
  node: PipelineNodeSpec;
  side?: { from: string; when: string; fork: boolean; onward: boolean };
  fromName?: string;
  stats?: PipelineNodeStats;
  selected: boolean;
  change?: string[];
  bad: boolean;
  lead?: Lead;
  /** A new pipeline's checks are the template's examples: they say their command, marked as one. */
  examples?: boolean;
  onSelect?: () => void;
}) {
  const { node, stats, change } = props;
  const role = roleOf(node.kind);
  const engine = typeof node.params.engine === "string" ? node.params.engine : undefined;
  const model = typeof node.params.model === "string" ? node.params.model : undefined;
  const reviewers = node.kind === "agent" ? reviewersOf(node).length : 0;
  const checks = plainChecksOf(node).length;
  const report = reportsOf(node)[0];
  const line = stepLineOf(node) ?? kodelWords(node);
  const median = stats && stats.median_s > 0 ? shortDuration(stats.median_s) : "";
  const rate = failRate(stats);
  const added = change?.includes("added") === true;
  const cls = [
    "pl-blk",
    `r-${role}`,
    props.selected ? "sel" : "",
    added ? "added" : change ? "changed" : "",
    props.bad ? "bad" : "",
    props.onSelect ? "" : "still",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      class={cls}
      data-step={node.slug}
      aria-pressed={props.selected}
      disabled={props.onSelect === undefined}
      onClick={props.onSelect}
    >
      <span class="pl-btop">
        <span class="pl-bt">{titleOf(node, node.slug)}</span>
        {added ? (
          <span class="pl-diff new">new</span>
        ) : change ? (
          <span class="pl-diff changed">changed</span>
        ) : null}
      </span>
      {props.side ? (
        <span class="pl-bonly">
          {props.side.fork
            ? `also after ${props.fromName}, beside it`
            : props.side.onward
              ? `after ${props.fromName}, on its branch`
              : `only when ${props.fromName} ends ${props.side.when}`}
        </span>
      ) : null}
      {line ? <span class="pl-bd">{line}</span> : null}
      <span class="pl-bchips">
        {node.kind === "agent" &&
        (engine !== undefined || typeof node.params.model === "string") ? (
          <span
            class="pl-chip eng"
            title={engine ? "The step's own engine" : "The run's lead agent"}
          >
            <EngineIcon engine={engine ?? props.lead?.engine ?? "claude"} size={12} />
            {modelWords(node, props.lead)}
          </span>
        ) : null}
        {reviewers > 0 ? (
          <span class="pl-chip rev">
            {reviewers} reviewer{reviewers > 1 ? "s" : ""}
          </span>
        ) : null}
        {checks > 0 && props.examples
          ? plainChecksOf(node)
              .filter((c) => c.check.kind === "command")
              .map((c) => (
                <span
                  key={c.at}
                  class="pl-chip mono"
                  title="An example: replace it with your project's check"
                >
                  {String(c.check.params.command ?? "")} · example
                </span>
              ))
          : null}
        {checks > 0 && !props.examples ? (
          <span class="pl-chip">
            {checks} check{checks > 1 ? "s" : ""} by kodel
          </span>
        ) : null}
        {report ? <span class="pl-chip">report: {report.name}</span> : null}
        {node.kind === "command" && typeof node.params.command === "string" ? (
          <span class="pl-chip mono">{node.params.command.split("\n")[0]?.slice(0, 32)}</span>
        ) : null}
      </span>
      {median || (rate !== undefined && rate > 0) ? (
        <span class="pl-bfoot">
          {median ? <span>usually {median}</span> : null}
          {rate !== undefined && rate > 0 ? <span>fails {rate}%</span> : null}
        </span>
      ) : null}
    </button>
  );
}

/** The `+` between two blocks, and what it adds. */
function Plus(props: { after: string; onAdd: (after: string, kind: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <span class="pl-darrow">
      <span aria-hidden="true">→</span>
      <button
        type="button"
        class={`pl-plus${open ? " open" : ""}`}
        aria-label={`Add a step after ${props.after}`}
        aria-expanded={open}
        data-after={props.after}
        onClick={() => setOpen(!open)}
      >
        +
      </button>
      {open ? (
        <span class="pl-pop" role="menu">
          <span class="pl-pcap">Add a step here</span>
          {ADDS.map((a) => (
            <button
              key={a.kind}
              type="button"
              role="menuitem"
              data-add={a.kind}
              onClick={() => {
                setOpen(false);
                props.onAdd(props.after, a.kind);
              }}
            >
              <i class={`r-${a.role}`} />
              <b>{a.title}</b>
              <span>{a.text}</span>
            </button>
          ))}
          {LATER.map((a) => (
            <button
              key={a.title}
              type="button"
              role="menuitem"
              disabled
              title="Coming in the next stage"
            >
              <i class="r-later" />
              <b>{a.title}</b>
              <span>{a.text} Coming in the next stage.</span>
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** The ways that are not "on to the next block": back to a step, or on an outcome to a step aside. */
function Ways(props: { spec: PipelineSpecView; folded?: boolean }) {
  const [open, setOpen] = useState(false);
  const by = new Map(props.spec.nodes.map((n) => [n.slug, n]));
  const layout = layoutPipeline(props.spec);
  const ways = layout.edges.filter((e) => !e.main);
  if (ways.length === 0) return null;
  const back = ways.filter((e) => e.way === "back").length;
  if (props.folded && !open) {
    return (
      <button type="button" class="pl-fold pl-waysfold" id="pl-ways" onClick={() => setOpen(true)}>
        ▸ {back > 0 ? `${back} way${back > 1 ? "s" : ""} back` : ""}
        {back > 0 && ways.length > back ? ", " : ""}
        {ways.length > back ? `${ways.length - back} on an outcome` : ""}
      </button>
    );
  }
  return (
    <div class="pl-ways" id="pl-ways">
      {ways.map((e, i) => (
        <span key={i} class={e.way === "back" ? "back" : undefined}>
          {e.way === "back" ? "↺ " : ""}
          {titleOf(by.get(e.from), e.from)} → <b>{titleOf(by.get(e.to), e.to)}</b>
          <span class="ws-faint"> when {e.when}</span>
        </span>
      ))}
    </div>
  );
}

export function Diagram(props: {
  spec: PipelineSpecView;
  stats?: Map<string, PipelineNodeStats>;
  selected?: string;
  changes?: Changes;
  bad?: Set<string>;
  onSelect?: (slug: string) => void;
  /** While the person edits: a `+` between the blocks. */
  onAdd?: (after: string, kind: string) => void;
  /** A preview (a template): no ways under it. */
  preview?: boolean;
  /** A new pipeline: the ways back folded into one line, the checks shown as the template's examples. */
  quiet?: boolean;
  /** The run's lead agent: the model a step without one of its own runs on. */
  lead?: Lead;
}) {
  const { spec } = props;
  const by = new Map(spec.nodes.map((n) => [n.slug, n]));
  const order = stepOrder(spec);
  return (
    <div
      class={`pl-dia${props.preview ? " preview" : ""}`}
      id={props.preview ? undefined : "pl-diagram"}
    >
      <div class="pl-flow">
        {order.map(({ node, side }, i) => (
          <span class="pl-bwrap" key={node.slug}>
            {i > 0 ? (
              props.onAdd ? (
                <Plus after={order[i - 1]?.node.slug ?? node.slug} onAdd={props.onAdd} />
              ) : (
                <span class="pl-darrow">
                  <span aria-hidden="true">→</span>
                </span>
              )
            ) : null}
            <Block
              node={node}
              side={side}
              fromName={side ? titleOf(by.get(side.from), side.from) : undefined}
              stats={props.stats?.get(node.slug)}
              selected={props.selected === node.slug}
              change={props.changes?.get(node.slug)}
              bad={props.bad?.has(node.slug) === true}
              lead={props.lead}
              examples={props.quiet}
              onSelect={props.onSelect ? () => props.onSelect?.(node.slug) : undefined}
            />
          </span>
        ))}
        {props.onAdd && order.length > 0 ? (
          <span class="pl-bwrap">
            <Plus after={order.at(-1)?.node.slug ?? ""} onAdd={props.onAdd} />
          </span>
        ) : null}
      </div>
      {props.preview ? null : <Ways spec={spec} folded={props.quiet} />}
    </div>
  );
}

/** The three roles, as the person reads the colours. */
export function Roles() {
  return (
    <div class="pl-roles">
      <span class="r-agent">the agent does</span>
      <span class="r-you">you decide</span>
      <span class="r-kodel">kodel checks by itself</span>
    </div>
  );
}
