/** @jsxImportSource preact */
/** The window of one step of a pipeline, on the right of its diagram (`docs/pipelines.md`, "The window"). */
import type { PipelineEdit, PipelineNodeSpec, PipelineSpecView } from "@kodel-ai/node-client";
import { Fragment } from "preact";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import {
  changeDraft,
  draftOf,
  type PipelineSession,
  REDACTED_EDIT,
  startDraft,
  usePipelineSession,
} from "./pipeline-session";
import {
  checkWords,
  failRate,
  failWhenAll,
  holderOf,
  PIPELINE_NAME,
  shortDuration,
  workOf,
} from "./pipelines-model";

import { Field } from "./pipelines-shared";
import { PLAIN_TEXT } from "./prompt";

// ── the window of a step ─────────────────────────────────────────────────────

export function StepWindow(props: { project: string; pipeline: string; slug: string }) {
  const api = useClient();
  const { project, pipeline, slug } = props;
  const s = usePipelineSession(project, pipeline);
  const editing = s.draft !== undefined;
  const spec = (editing ? s.spec : s.view?.spec) ?? s.view?.spec;
  const index = spec?.nodes.findIndex((n) => n.slug === slug) ?? -1;
  const node = index >= 0 ? spec?.nodes[index] : undefined;
  if (!spec || !node) {
    return (
      <p class="ws-faint">
        {spec
          ? "This step is not in the pipeline any more."
          : "Open the pipeline to see its steps."}
      </p>
    );
  }
  // A step is edited by its place in the steps the engine last read. While the text does not read, those are of an
  // older text, and a place in them may be another step's in the text: the form waits for the YAML to be fixed.
  const unread = editing && s.check?.ok === false;
  const edit = (edits: PipelineEdit[]) => {
    if (unread) return;
    const text = s.draft?.text ?? s.view?.yaml;
    if (text === undefined) return;
    if (!editing && s.view) startDraft(project, pipeline, draftOf(s.view));
    void changeDraft(api, project, pipeline, text, edits);
  };
  const set = (path: (string | number)[], value: unknown) =>
    edit([
      { op: "set", path: ["nodes", index, ...path], ...(value === undefined ? {} : { value }) },
    ]);
  return (
    <div class="pl-step" data-step={slug}>
      {unread ? (
        <p class="ws-faint pl-small" id="pl-step-unread">
          {s.check?.issues[0]?.message === REDACTED_EDIT
            ? `${REDACTED_EDIT}.`
            : "The YAML does not read: fix it there first."}{" "}
          This is the step as it last read.
        </p>
      ) : null}
      <StepBody
        spec={spec}
        node={node}
        index={index}
        s={s}
        editing={editing && !s.view?.redacted && !unread}
        set={set}
        edit={edit}
        project={project}
        pipeline={pipeline}
      />
    </div>
  );
}

function StepBody(props: {
  spec: PipelineSpecView;
  node: PipelineNodeSpec;
  index: number;
  s: PipelineSession;
  editing: boolean;
  set: (path: (string | number)[], value: unknown) => void;
  edit: (edits: PipelineEdit[]) => void;
  project: string;
  pipeline: string;
}) {
  const { spec, node, s, editing, set, edit } = props;
  const work = workOf(node);
  const ways = spec.edges.map((e, i) => ({ ...e, i })).filter((e) => e.from === node.slug);
  const stats = s.view?.stats.nodes.find((n) => n.node === node.slug);
  const rate = failRate(stats);
  const model = typeof node.params.model === "string" ? node.params.model : undefined;
  const engine = typeof node.params.engine === "string" ? node.params.engine : undefined;
  const fresh = node.params.fresh_context === true;
  const others = spec.nodes.map((n) => n.slug).filter((x) => x !== node.slug);
  const issues = (s.check?.issues ?? []).filter(
    (i) =>
      (i.path[0] === "nodes" && i.path[1] === props.index) || i.message.includes(`"${node.slug}"`),
  );
  return (
    <>
      <div class="pl-shead">
        <span class={`pl-holder big${node.kind === "human" ? " you" : ""}`}>
          {holderOf(node.kind)}
        </span>
        {fresh ? <span class="pl-tag">fresh context</span> : null}
        {node.join ? <span class="pl-tag">join: all</span> : null}
        <span class="ws-sp" />
        {node.kind === "agent" ? (
          <span class="ws-faint">
            {engine ? `runs as ${engine}` : "the run's agent"}
            {model ? ` · ${model}` : " · its choice of model"}
          </span>
        ) : null}
      </div>
      {issues.length > 0 ? (
        <div class="pl-err" id="pl-step-issues">
          {issues.map((i, k) => (
            <p key={k}>{i.message}</p>
          ))}
        </div>
      ) : null}
      {work ? (
        <section class="tf-sec">
          <h3>
            {work.field === "prompt"
              ? node.kind === "human"
                ? "The question"
                : "Prompt"
              : work.field === "command"
                ? "Command"
                : "Instructions"}
          </h3>
          {editing ? (
            <Field
              key={`${node.slug}:${work.field}`}
              id="pl-step-work"
              value={work.text}
              mono={work.field === "command"}
              onCommit={(v) => set([work.field], v)}
            />
          ) : (
            <div class={`pl-prompt${work.field === "command" ? " mono" : ""}`}>{work.text}</div>
          )}
        </section>
      ) : null}
      {node.kind === "human" &&
      typeof node.params.instructions === "string" &&
      work?.field !== "instructions" ? (
        <section class="tf-sec">
          <h3>Instructions to the agent</h3>
          {editing ? (
            <Field
              key={`${node.slug}:instructions`}
              value={node.params.instructions}
              onCommit={(v) => set(["instructions"], v)}
            />
          ) : (
            <div class="pl-prompt">{node.params.instructions}</div>
          )}
        </section>
      ) : null}
      {editing && node.kind === "agent" ? (
        <section class="tf-sec pl-form">
          <div class="pl-row">
            <div class="pl-rname">Context</div>
            <div class="pl-rval">
              <fieldset class="ws-seg" aria-label="Context of the step">
                <button
                  type="button"
                  aria-pressed={!fresh}
                  onClick={() => set(["fresh_context"], undefined)}
                >
                  Continues the run
                </button>
                <button
                  type="button"
                  aria-pressed={fresh}
                  id="pl-fresh"
                  onClick={() => set(["fresh_context"], true)}
                >
                  Fresh
                </button>
              </fieldset>
            </div>
          </div>
          <div class="pl-row">
            <div class="pl-rname">Model</div>
            <div class="pl-rval">
              <Field
                key={`${node.slug}:model`}
                id="pl-step-model"
                line
                value={model ?? ""}
                placeholder="the agent's choice"
                list="pl-models"
                onCommit={(v) => set(["model"], v.trim() === "" ? undefined : v.trim())}
              />
              <datalist id="pl-models">
                {["fable", "opus", "sonnet", "haiku"].map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
          </div>
        </section>
      ) : null}
      {node.checks.length > 0 || editing ? (
        <section class="tf-sec">
          <h3>Done when</h3>
          {node.checks.length === 0 ? (
            <p class="ws-faint pl-small">
              {node.kind === "human"
                ? "You decide."
                : node.kind === "command"
                  ? "The command ends with 0."
                  : "The agent hands it in: no check."}
            </p>
          ) : null}
          {node.checks.map((c, ci) => {
            const fws = failWhenAll(c);
            return (
              <div class="pl-check" key={ci}>
                <span class="pl-ck">{c.kind}</span>
                <span class="pl-cwords">
                  {c.kind === "command" && editing ? (
                    <Field
                      key={`${node.slug}:check:${ci}`}
                      value={String(c.params.command ?? "")}
                      mono
                      onCommit={(v) => set(["checks", ci, "command"], v)}
                    />
                  ) : (
                    <span class={c.kind === "command" ? "mono" : undefined}>{checkWords(c)}</span>
                  )}
                  {fws.length > 0 ? (
                    <span class="pl-fails">
                      {fws.map((fw, fi) => (
                        <Fragment key={fw.column}>
                          <span class="ws-faint">
                            {fi === 0 ? "fails on " : " or "}
                            {fws.length > 1 ? `${fw.column} ` : ""}
                          </span>
                          {(fw.values.length > 0 ? fw.values : fw.failing).map((v) => {
                            const on = fw.failing.includes(v);
                            return editing ? (
                              <button
                                key={v}
                                type="button"
                                class={`pl-pill${on ? " on" : ""}`}
                                aria-pressed={on}
                                onClick={() => {
                                  const next = on
                                    ? fw.failing.filter((x) => x !== v)
                                    : [...fw.failing, v];
                                  set(
                                    ["checks", ci, "fail_when", fw.column],
                                    next.length > 0 ? next : undefined,
                                  );
                                }}
                              >
                                {v}
                              </button>
                            ) : on ? (
                              <span key={v} class="pl-pill on">
                                {v}
                              </span>
                            ) : null;
                          })}
                        </Fragment>
                      ))}
                      {c.on_fail !== "failed" ? <span class="ws-faint"> → {c.on_fail}</span> : null}
                    </span>
                  ) : c.on_fail !== "failed" ? (
                    <span class="ws-faint"> → {c.on_fail}</span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {editing ? <p class="ws-faint pl-small">Other changes of the checks: in YAML.</p> : null}
        </section>
      ) : null}
      <section class="tf-sec">
        <h3>Then</h3>
        {ways.length === 0 ? <p class="ws-faint pl-small">The run ends here.</p> : null}
        {ways.map((w) => {
          const good = node.emits.success.includes(w.when);
          const known = good || node.emits.failure.includes(w.when);
          return (
            <div class={`pl-route${known ? "" : " bad"}`} key={w.i}>
              <span class={`pl-when ${good ? "ok" : "bad"}`}>{w.when}</span>
              <span class="pl-arrow">→</span>
              {editing ? (
                <select
                  class="pl-select sm"
                  aria-label={`Where ${w.when} leads`}
                  value={w.to}
                  onChange={(e) =>
                    edit([
                      {
                        op: "set",
                        path: ["edges", w.i, "to"],
                        value: (e.target as HTMLSelectElement).value,
                      },
                    ])
                  }
                >
                  {others.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              ) : (
                <b>{w.to}</b>
              )}
            </div>
          );
        })}
      </section>
      <section class="tf-sec">
        <h3>Limits</h3>
        <div class="tf-kv">
          <span>Attempt</span>
          <span>{node.timeout !== undefined ? shortDuration(node.timeout) : "the default"}</span>
          <span>Failures in a row</span>
          <span>{node.max_consecutive_failures}, then the run pauses</span>
          <span>All attempts</span>
          <span>{node.max_attempts}</span>
        </div>
      </section>
      {stats && stats.attempts > 0 ? (
        <section class="tf-sec">
          <h3>
            History <span class="ws-faint pl-h3n">on this version</span>
          </h3>
          <div class="pl-bars">
            <div>
              <span>Fails</span>
              <i style={{ "--w": `${rate ?? 0}%`, "--c": "var(--ws-fail)" }} />
              <b>
                {stats.failed} of {stats.attempts}
              </b>
            </div>
            <div>
              <span>Median time</span>
              <i
                style={{
                  "--w": `${Math.min(100, (stats.median_s / Math.max(1, ...(s.view?.stats.nodes ?? []).map((n) => n.median_s))) * 100)}%`,
                  "--c": "var(--ws-run)",
                }}
              />
              <b>{shortDuration(stats.median_s) || "—"}</b>
            </div>
          </div>
          {stats.top_failure ? (
            <p class="pl-insight">
              Most often: <span class="ws-faint">{stats.top_failure}</span>
            </p>
          ) : null}
        </section>
      ) : null}
      {editing ? (
        <section class="tf-sec pl-stepacts">
          <AddStep
            slug={node.slug}
            taken={new Set(spec.nodes.map((n) => n.slug))}
            onAdd={(slug, kind) => edit([{ op: "add_step", after: node.slug, slug, kind }])}
          />
          <button
            type="button"
            class="ws-btn danger"
            id="pl-remove-step"
            disabled={spec.nodes.length < 2}
            onClick={() => edit([{ op: "remove_step", slug: node.slug }])}
          >
            Remove the step
          </button>
        </section>
      ) : null}
    </>
  );
}

function AddStep(props: {
  slug: string;
  taken: Set<string>;
  onAdd: (slug: string, kind: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState("agent");
  if (!open) {
    return (
      <button type="button" class="ws-btn" id="pl-add-step" onClick={() => setOpen(true)}>
        + Step after {props.slug}
      </button>
    );
  }
  const problem =
    slug === ""
      ? ""
      : !PIPELINE_NAME.test(slug)
        ? "lowercase letters, digits, dashes"
        : props.taken.has(slug)
          ? "taken"
          : "";
  return (
    <div class="pl-addstep">
      <input
        class="ws-ap-input"
        id="pl-new-step"
        placeholder="slug"
        aria-label="Slug of the new step"
        value={slug}
        {...PLAIN_TEXT}
        onInput={(e) => setSlug((e.target as HTMLInputElement).value.trim().toLowerCase())}
      />
      <select
        class="pl-select"
        aria-label="Kind of the new step"
        value={kind}
        onChange={(e) => setKind((e.target as HTMLSelectElement).value)}
      >
        <option value="agent">agent</option>
        <option value="command">command</option>
        <option value="human">you decide</option>
      </select>
      <button
        type="button"
        class="ws-btn primary"
        disabled={slug === "" || problem !== ""}
        onClick={() => {
          props.onAdd(slug, kind);
          setOpen(false);
          setSlug("");
        }}
      >
        Add
      </button>
      {problem ? <span class="ws-bad pl-small">{problem}</span> : null}
    </div>
  );
}
