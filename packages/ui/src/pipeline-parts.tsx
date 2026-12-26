/** @jsxImportSource preact */
/**
 * The parts the screen of an agent's proposal (`pipelines.tsx`) and the panel of a change of a run's pipeline
 * (`pipeline-change.tsx`) both draw: what changes per step, and the text as a diff.
 */
import { hunks, type lineDiff, unchangedSteps } from "./pipelines-model";

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function DiffBox(props: { lines: ReturnType<typeof lineDiff> }) {
  const parts = hunks(props.lines);
  if (!props.lines.some((l) => l.kind !== "same")) return <p class="ws-faint">The same text.</p>;
  return (
    <div class="pl-diffbox diff">
      {parts.map((p, i) =>
        "fold" in p ? (
          <div class="d-hunk" key={i}>
            ⋯ {plural(p.fold, "line")} the same
          </div>
        ) : (
          <div
            key={i}
            class={`d-row ${p.kind === "add" ? "d-add" : p.kind === "del" ? "d-del" : ""}`}
          >
            <span class="d-num">{p.n}</span>
            <span class="d-sign">{p.kind === "add" ? "+" : p.kind === "del" ? "−" : ""}</span>
            <span class="d-code">{p.text}</span>
          </div>
        ),
      )}
    </div>
  );
}

const CHANGE_WORDS: Record<string, string> = {
  added: "new",
  removed: "removed",
  work: "work",
  checks: "checks",
  routing: "ways on",
};

export function ChangesList(props: {
  changes: { slug: string; changes: string[] }[];
  total: number;
}) {
  const same = unchangedSteps(props.changes, props.total);
  return (
    <div class="pl-changes" id="pl-changes">
      {props.changes.map((c) => (
        <div class="pl-chg" key={c.slug}>
          <span class="pl-cslug">{c.slug}</span>
          {c.changes.map((k) => (
            <span
              key={k}
              class={`pl-diff ${k === "added" ? "new" : k === "removed" ? "gone" : "changed"}`}
            >
              {CHANGE_WORDS[k] ?? k}
            </span>
          ))}
        </div>
      ))}
      {same > 0 ? (
        <div class="pl-chg none">
          <span class="ws-faint">
            {plural(same, "other step")} and their ways stay as they are.
          </span>
        </div>
      ) : null}
    </div>
  );
}
