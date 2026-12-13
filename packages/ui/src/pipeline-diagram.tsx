/** @jsxImportSource preact */
/**
 * The diagram of a pipeline (`docs/pipelines.md`, "The window"): one block per step, in the order a run goes, left
 * to right and wrapping. A block says who does the step (the agent, you, kodel), what it does in one line, and what
 * stands around it (its engine and model, its reviewers, kodel's checks, its report, how long it takes). The ways
 * back and the ways taken only on an outcome are said in words under the blocks. While the person edits, a `+`
 * between two blocks adds a step there.
 */
import type { PipelineNodeSpec, PipelineNodeStats, PipelineSpecView } from "@kodel-ai/node-client";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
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
  // Where the menu opens: under the button, in the window, so the scrolled row does not cut it off.
  const [open, setOpen] = useState<{ left: number; top: number } | undefined>();
  return (
    <span class="pl-darrow">
      <span aria-hidden="true">→</span>
      <button
        type="button"
        class={`pl-plus${open ? " open" : ""}`}
        aria-label={`Add a step after ${props.after}`}
        aria-expanded={open !== undefined}
        data-after={props.after}
        onClick={(e) => {
          if (open) {
            setOpen(undefined);
            return;
          }
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setOpen({ left: Math.max(8, r.left + r.width / 2 - 135), top: r.bottom + 6 });
        }}
      >
        +
      </button>
      {open ? (
        <span class="pl-pop" role="menu" style={{ left: `${open.left}px`, top: `${open.top}px` }}>
          <span class="pl-pcap">Add a step here</span>
          {ADDS.map((a) => (
            <button
              key={a.kind}
              type="button"
              role="menuitem"
              data-add={a.kind}
              onClick={() => {
                setOpen(undefined);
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

/** A block's place in the flow, measured after it is drawn. */
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One drawn way: its line, and where its label stands (by the step it leaves). */
interface ArcWay {
  e: ReturnType<typeof layoutPipeline>["edges"][number];
  path: string;
  lx: number;
  ly: number;
  /** The gap it runs in (the top of the row under it), and its lane there. */
  gap: number;
  lane: number;
}

const LANE = 13;
const FIRST_LANE = 14;

/**
 * Where each way off the main path runs. A way within a row runs in the gap under it; a way to a row above runs in the
 * gap over the step it leaves; a way to a row below runs in the gap under it. The ways of one gap take lanes one under
 * the other, and the ways leaving or entering one step spread over its width, so no two lines run on each other.
 */
function arcWays(spec: PipelineSpecView, boxes: Map<string, Box>, vertical = false): ArcWay[] {
  const layout = layoutPipeline(spec);
  const ways = layout.edges.filter((e) => !e.main);
  const outs = new Map<string, number>();
  const ins = new Map<string, number>();
  for (const e of ways) {
    outs.set(e.from, (outs.get(e.from) ?? 0) + 1);
    ins.set(e.to, (ins.get(e.to) ?? 0) + 1);
  }
  const outAt = new Map<string, number>();
  const inAt = new Map<string, number>();
  const lanes = new Map<number, number>();
  const spread = (box: Box, i: number, n: number) => box.x + (box.w * (i + 1)) / (n + 1);
  const spreadY = (box: Box, i: number, n: number) => box.y + (box.h * (i + 1)) / (n + 1);
  // A column (a phone): every way runs in lanes right of the blocks.
  const right = Math.max(0, ...[...boxes.values()].map((x) => x.x + x.w));
  let lane = 0;
  return ways.flatMap((e) => {
    const a = boxes.get(e.from);
    const b = boxes.get(e.to);
    if (a === undefined || b === undefined) return [];
    const oi = outAt.get(e.from) ?? 0;
    outAt.set(e.from, oi + 1);
    const ii = inAt.get(e.to) ?? 0;
    inAt.set(e.to, ii + 1);
    if (vertical) {
      const sy = spreadY(a, oi, outs.get(e.from) ?? 1);
      const ty = spreadY(b, ii, ins.get(e.to) ?? 1);
      const x = right + FIRST_LANE + lane * LANE;
      const way: ArcWay = {
        e,
        gap: 0,
        lane,
        path: `M${a.x + a.w} ${sy} H${x} V${ty} H${b.x + b.w + 2}`,
        lx: a.x + a.w + 4,
        ly: sy - 3,
      };
      lane += 1;
      return [way];
    }
    const sx = spread(a, oi, outs.get(e.from) ?? 1);
    const tx = spread(b, ii, ins.get(e.to) ?? 1);
    const sameRow = Math.abs(a.y - b.y) < 4;
    const up = !sameRow && b.y < a.y;
    // The gap a way runs in, named by the bottom of the row over it: for a way up, the row over the step it leaves.
    const over = Math.max(
      ...[...boxes.values()].filter((x) => x.y + x.h <= a.y + 1).map((x) => x.y + x.h),
      0,
    );
    const top = up ? over : Math.max(a.y + a.h, sameRow ? b.y + b.h : 0);
    const gap = Math.round(top);
    const at = lanes.get(gap) ?? 0;
    lanes.set(gap, at + 1);
    const d = FIRST_LANE + at * LANE;
    if (sameRow) {
      const y = Math.max(a.y + a.h, b.y + b.h) + d;
      return [
        {
          e,
          gap,
          lane: at,
          path: `M${sx} ${a.y + a.h} V${y} H${tx} V${b.y + b.h + 2}`,
          lx: sx + 4,
          ly: a.y + a.h + 11,
        },
      ];
    }
    if (up) {
      const y = top + d;
      return [
        {
          e,
          gap,
          lane: at,
          path: `M${sx} ${a.y} V${y} H${tx} V${b.y + b.h + 2}`,
          lx: sx + 4,
          ly: a.y - 4,
        },
      ];
    }
    const y = a.y + a.h + d;
    return [
      {
        e,
        gap,
        lane: at,
        path: `M${sx} ${a.y + a.h} V${y} H${tx} V${b.y - 2}`,
        lx: sx + 4,
        ly: a.y + a.h + 11,
      },
    ];
  });
}

/** The room the arrows need between rows and under the last: the most lanes of one gap. */
function arcRoom(spec: PipelineSpecView, boxes: Map<string, Box>, vertical: boolean): number {
  const most = new Map<number, number>();
  for (const w of arcWays(spec, boxes, vertical))
    most.set(w.gap, Math.max(most.get(w.gap) ?? 0, w.lane + 1));
  const lanes = Math.max(0, ...most.values());
  return lanes === 0 ? 0 : FIRST_LANE + lanes * LANE + 6;
}

/**
 * The ways that are not "on to the next block", drawn as arrows under the blocks: a way back (a rejection, a
 * failure) and a way on one outcome to a step aside. A way within a row runs under it; a way to a row above runs in
 * the gap over the step it leaves; a way to a row below runs in the gap under it. The ways of the chosen step stand
 * out; the others are faint.
 */
function Arcs(props: {
  spec: PipelineSpecView;
  boxes: Map<string, Box>;
  width: number;
  height: number;
  selected?: string;
  vertical: boolean;
}) {
  const ways = arcWays(props.spec, props.boxes, props.vertical);
  const paths = ways.map((w) => {
    const hot =
      props.selected !== undefined && (w.e.from === props.selected || w.e.to === props.selected);
    const cls = `pl-arc${w.e.way === "back" ? " back" : " side"}${hot ? " hot" : ""}`;
    return (
      <g
        key={`${w.e.from}>${w.e.to}>${w.e.when}`}
        class={cls}
        data-from={w.e.from}
        data-to={w.e.to}
      >
        <path d={w.path} marker-end={hot ? "url(#pl-arrow-hot)" : "url(#pl-arrow)"} />
        <text x={w.lx} y={w.ly}>
          {w.e.when}
        </text>
      </g>
    );
  });
  if (paths.length === 0) return null;
  return (
    <svg
      class="pl-arcs"
      width={props.width}
      height={props.height}
      aria-hidden="true"
      style={{ width: `${props.width}px`, height: `${props.height}px` }}
    >
      <defs>
        <marker
          id="pl-arrow"
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M0 0 L8 4 L0 8 z" class="pl-arrowhead" />
        </marker>
        <marker
          id="pl-arrow-hot"
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M0 0 L8 4 L0 8 z" class="pl-arrowhead hot" />
        </marker>
      </defs>
      {paths}
    </svg>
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
  /** A new pipeline: the checks shown as the template's examples. */
  quiet?: boolean;
  /** The run's lead agent: the model a step without one of its own runs on. */
  lead?: Lead;
}) {
  const { spec } = props;
  const by = new Map(spec.nodes.map((n) => [n.slug, n]));
  const order = stepOrder(spec);
  const flow = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState<{
    boxes: Map<string, Box>;
    w: number;
    h: number;
    room: number;
    vertical: boolean;
  }>();
  // Shades at the edges while more of the row is past them.
  const [edges, setEdges] = useState({ left: false, right: false });
  const arrows = !props.preview && spec.edges.length > 0;
  // The arrows follow the blocks: measured after they are drawn, again whenever the flow changes its size.
  useLayoutEffect(() => {
    const el = flow.current;
    if (el === null || !arrows) return;
    const measure = () => {
      const base = el.getBoundingClientRect();
      const boxes = new Map<string, Box>();
      for (const b of el.querySelectorAll<HTMLElement>(".pl-blk[data-step]")) {
        const r = b.getBoundingClientRect();
        const slug = b.dataset.step;
        if (slug)
          boxes.set(slug, { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height });
      }
      const vertical = getComputedStyle(el).flexDirection === "column";
      setGeo({
        boxes,
        w: el.scrollWidth,
        h: el.scrollHeight,
        room: arcRoom(spec, boxes, vertical),
        vertical,
      });
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [spec, arrows]);
  const shade = () => {
    const sc = scroller.current;
    if (sc === null) return;
    const left = sc.scrollLeft > 2;
    const right = sc.scrollLeft + sc.clientWidth < sc.scrollWidth - 2;
    setEdges((old) => (old.left === left && old.right === right ? old : { left, right }));
  };
  useLayoutEffect(() => {
    shade();
    const sc = scroller.current;
    if (sc === null) return;
    const watch = new ResizeObserver(shade);
    watch.observe(sc);
    return () => watch.disconnect();
  }, [spec]);
  // The chosen step is brought into view.
  useEffect(() => {
    if (props.selected === undefined) return;
    scroller.current
      ?.querySelector<HTMLElement>(`.pl-blk[data-step="${CSS.escape(props.selected)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [props.selected]);
  // A drag on the empty part of the row scrolls it.
  const drag = (e: PointerEvent) => {
    const sc = scroller.current;
    if (sc === null || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, a, input, textarea, select")) return;
    const x0 = e.clientX;
    const left0 = sc.scrollLeft;
    const move = (m: PointerEvent) => {
      sc.scrollLeft = left0 - (m.clientX - x0);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      class={`pl-dia${props.preview ? " preview" : ""}`}
      id={props.preview ? undefined : "pl-diagram"}
    >
      {edges.left ? <span class="pl-edge left" aria-hidden="true" /> : null}
      {edges.right ? <span class="pl-edge right" aria-hidden="true" /> : null}
      <div class="pl-scrollx" ref={scroller} onScroll={shade} onPointerDown={drag}>
        <div
          class={`pl-flow${arrows ? " arcs" : ""}`}
          ref={flow}
          style={
            arrows && geo && geo.room > 0
              ? geo.vertical
                ? { paddingRight: `${geo.room}px` }
                : { paddingBottom: `${geo.room}px` }
              : undefined
          }
        >
          {arrows && geo ? (
            <Arcs
              spec={spec}
              boxes={geo.boxes}
              width={geo.w}
              height={geo.h}
              selected={props.selected}
              vertical={geo.vertical}
            />
          ) : null}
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
      </div>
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
