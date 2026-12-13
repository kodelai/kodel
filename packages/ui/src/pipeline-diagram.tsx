/** @jsxImportSource preact */
/** The diagram of a pipeline's steps (`docs/pipelines.md`, "The window"). */
import type { PipelineNodeStats, PipelineSpecView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { backMark, failRate, holderOf, type Layout, shortDuration } from "./pipelines-model";

// ── the diagram ──────────────────────────────────────────────────────────────

const COLS = [272, 192, 192, 192];
const COL_GAP = 22;
const PITCH = 52;
const H = 34;
const PADL = 40;
const PADT = 12;

const colX = (c: number) =>
  PADL +
  COLS.slice(0, c).reduce((a, w) => a + w + COL_GAP, 0) +
  (c >= COLS.length ? (c - COLS.length + 1) * 214 : 0);
const colW = (c: number) => COLS[c] ?? 192;
const rowY = (r: number) => PADT + r * PITCH;

export type Changes = Map<string, string[]>;

export function Graph(props: {
  spec: PipelineSpecView;
  layout: Layout;
  stats: Map<string, PipelineNodeStats>;
  showStats: boolean;
  selected: string | undefined;
  changes: Changes;
  bad: Set<string>;
  onSelect: (slug: string) => void;
}) {
  const { spec, layout, stats, showStats, selected, changes, bad } = props;
  const at = new Map(layout.nodes.map((n) => [n.slug, n]));
  const kinds = new Map(spec.nodes.map((n) => [n.slug, n]));
  const width = colX(layout.cols - 1) + colW(layout.cols - 1) + 8;
  const height = rowY(layout.rows - 1) + H + 12;
  const paths: ComponentChildren[] = [];
  const labels: ComponentChildren[] = [];
  // Two ways between the same steps are one line: the way on success, if one of them is.
  const drawn = new Set<string>();
  const pairs = new Set(layout.edges.filter((e) => e.main).map((e) => `${e.from}>${e.to}`));
  layout.edges.forEach((e, i) => {
    const a = at.get(e.from);
    const b = at.get(e.to);
    if (!a || !b) return;
    const pair = `${e.from}>${e.to}`;
    if (e.way !== "back") {
      if (drawn.has(pair) || (!e.main && pairs.has(pair))) return;
      drawn.add(pair);
    }
    const hot = e.way === "back" && e.from === selected;
    if (e.way === "back" && !hot) return;
    const cls = `pl-e${e.main ? "" : " dash"}${hot ? " hot" : ""}`;
    const key = `${e.from}>${e.to}>${e.when}>${i}`;
    if (e.way === "back") {
      const gx = PADL - 18;
      const y1 = rowY(a.row) + H / 2;
      const y2 = rowY(b.row) + H / 2;
      paths.push(
        <path
          key={key}
          class={cls}
          d={`M${colX(a.col)} ${y1} H${gx + 8} Q${gx} ${y1} ${gx} ${y1 - 8} V${y2 + 8} Q${gx} ${y2} ${gx + 8} ${y2} H${colX(b.col) - 2}`}
          marker-end="url(#pl-ahh)"
        />,
      );
      labels.push(
        <span
          key={key}
          class="pl-elabel hot vert"
          style={{ left: `${gx - 7}px`, top: `${(y1 + y2) / 2}px` }}
        >
          {e.when}
        </span>,
      );
      return;
    }
    if (e.way === "side") {
      const right = b.col > a.col;
      const sx = right ? colX(a.col) + colW(a.col) : colX(a.col);
      const ex = right ? colX(b.col) - 1 : colX(b.col) + colW(b.col) + 1;
      const y = rowY(a.row) + H / 2;
      paths.push(<path key={key} class={cls} d={`M${sx} ${y} H${ex}`} marker-end="url(#pl-ah)" />);
      return;
    }
    if (a.col === b.col) {
      const x = colX(a.col) + colW(a.col) / 2;
      paths.push(
        <path
          key={key}
          class={cls}
          d={`M${x} ${rowY(a.row) + H} V${rowY(b.row) - 1}`}
          marker-end="url(#pl-ah)"
        />,
      );
      if (!e.main) {
        labels.push(
          <span
            key={key}
            class="pl-elabel"
            style={{ left: `${x + 6}px`, top: `${rowY(a.row) + H + 1}px` }}
          >
            {e.when}
          </span>,
        );
      }
      return;
    }
    const sy = rowY(a.row) + H;
    const ey = rowY(b.row) - 1;
    const sx = b.col > a.col ? colX(a.col) + colW(a.col) - 30 : colX(a.col) + 30;
    const ex = b.col > a.col ? colX(b.col) + 30 : colX(b.col) + colW(b.col) - 30;
    const my =
      sy + Math.min(PITCH - H, ey - sy) / 2 + (ey - sy > PITCH ? (ey - sy - PITCH + H) / 2 : 0);
    paths.push(
      <path
        key={key}
        class={cls}
        d={`M${sx} ${sy} C${sx} ${my} ${ex} ${my} ${ex} ${ey}`}
        marker-end="url(#pl-ah)"
      />,
    );
    if (!e.main) {
      labels.push(
        <span key={key} class="pl-elabel" style={{ left: `${ex + 7}px`, top: `${ey - 15}px` }}>
          {e.when}
        </span>,
      );
    }
  });
  return (
    <div class="pl-graph" style={{ width: `${width}px`, height: `${height}px` }} id="pl-graph">
      <svg class="pl-svg" width={width} height={height} aria-hidden="true">
        <defs>
          <marker
            id="pl-ah"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0 L8 4 L0 8 z" class="pl-ahead" />
          </marker>
          <marker
            id="pl-ahh"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0 L8 4 L0 8 z" class="pl-ahead hot" />
          </marker>
        </defs>
        {paths}
      </svg>
      {labels}
      {layout.nodes.map((n) => {
        const node = kinds.get(n.slug);
        const s = stats.get(n.slug);
        const rate = failRate(s);
        const back = backMark(n.slug, layout);
        const change = changes.get(n.slug);
        const tags = [
          ...(node?.join ? ["join"] : []),
          ...(layout.forks.has(n.slug) ? ["fork"] : []),
          ...(typeof node?.params.model === "string" ? [node.params.model] : []),
        ];
        const median =
          showStats && s !== undefined && s.median_s > 0 ? shortDuration(s.median_s) : "";
        return (
          <button
            key={n.slug}
            type="button"
            class={`pl-node k-${n.kind}${selected === n.slug ? " sel" : ""}${change?.includes("added") ? " d-new" : ""}${bad.has(n.slug) ? " bad" : ""}`}
            style={{
              left: `${colX(n.col)}px`,
              top: `${rowY(n.row)}px`,
              width: `${colW(n.col)}px`,
              height: `${H}px`,
            }}
            data-step={n.slug}
            aria-pressed={selected === n.slug}
            title={`${n.slug} · ${holderOf(n.kind)}`}
            onClick={() => props.onSelect(n.slug)}
          >
            <span class="pl-nname">{n.slug}</span>
            {tags.map((t) => (
              <span key={t} class="pl-tag">
                {t}
              </span>
            ))}
            {change && !change.includes("added") ? (
              <span class="pl-diff changed">changed</span>
            ) : null}
            {change?.includes("added") ? <span class="pl-diff new">new</span> : null}
            <span class="ws-sp" />
            {back ? (
              <span class="pl-back" title="Where it goes back on a failure, and how often it fails">
                {back}
                {showStats && rate !== undefined && rate > 0 ? ` ${rate}%` : ""}
              </span>
            ) : null}
            {median ? <span class="pl-stat">{median}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function Legend() {
  return (
    <div class="pl-legend">
      <span class="k-agent">agent</span>
      <span class="k-command">command</span>
      <span class="k-human">you decide</span>
      <span class="pl-lgdash">only on that outcome</span>
      <span>↺ goes back · how often it fails</span>
      <span>time: median</span>
    </div>
  );
}
