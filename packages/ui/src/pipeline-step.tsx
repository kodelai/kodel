/** @jsxImportSource preact */
/**
 * The window of one step of a pipeline, on the right of its diagram (`docs/pipelines.md`, "The window"), in tabs by
 * the step's kind: an agent's Basics, Prompt, Report, Reviewers and Checks; a person's Basics, Message and Answer; a
 * command's Basics and Checks; kodel's own steps (`pr`, `ci`, `merge`) and a plugin's kinds only their Basics. A change
 * is an edit of the draft, checked by the engine as it is made; the window opens the draft if there is none.
 */
import type {
  PipelineCheckSpec,
  PipelineEdit,
  PipelineNodeSpec,
  PipelineSpecView,
  WorkerEngine,
} from "@kodel-ai/node-client";
import { type ComponentChildren, Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { EngineIcon, engineName } from "./icons";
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
  choiceWords,
  failRate,
  failureWayOf,
  failWhenAll,
  KNOWN_KINDS,
  kodelWords,
  PIPELINE_NAME,
  plainChecksOf,
  reportsOf,
  reviewersOf,
  roleOf,
  type StepTab,
  shortDuration,
  stepTabs,
} from "./pipelines-model";
import { engineDefault, Field, type Lead, useLead } from "./pipelines-shared";

type Set_ = (path: (string | number)[], value: unknown) => void;
const NEXT_STAGE = "Coming in the next stage";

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
        key={slug}
        spec={spec}
        node={node}
        index={index}
        s={s}
        editing={!s.view?.redacted && !unread}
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
  set: Set_;
  edit: (edits: PipelineEdit[]) => void;
  project: string;
  pipeline: string;
}) {
  const { node, s } = props;
  const tabs = stepTabs(node);
  const [tab, setTab] = useState<StepTab["id"]>("basics");
  const lead = useLead(props.project, props.pipeline);
  const engines = lead?.engines ?? [];
  const issues = (s.check?.issues ?? []).filter(
    (i) =>
      (i.path[0] === "nodes" && i.path[1] === props.index) || i.message.includes(`"${node.slug}"`),
  );
  const role = roleOf(node.kind);
  return (
    <>
      <div class="pl-shead">
        <span class={`pl-holder big r-${role}`}>
          {role === "agent" ? "the agent does" : role === "you" ? "you decide" : "kodel does"}
        </span>
        <span class="ws-faint mono">{node.slug}</span>
      </div>
      {issues.length > 0 ? (
        <div class="pl-err" id="pl-step-issues">
          {issues.map((i, k) => (
            <p key={k}>{i.message}</p>
          ))}
        </div>
      ) : null}
      {tabs.length > 1 ? (
        <div class="pl-ptabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`pl-tab-${t.id}`}
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.count !== undefined ? <span>{t.count}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {tab === "basics" ? (
        <Basics {...props} engines={engines} lead={lead} tabs={tabs} onTab={setTab} />
      ) : tab === "prompt" ? (
        <Text
          title="What the agent is told"
          help="{{task}} is the task's text."
          value={String(node.params.prompt ?? "")}
          editing={props.editing}
          id="pl-step-prompt"
          k={`${node.slug}:prompt`}
          onCommit={(v) => props.set(["prompt"], v)}
        />
      ) : tab === "report" ? (
        <Reports node={node} editing={props.editing} set={props.set} />
      ) : tab === "reviewers" ? (
        <Reviewers
          node={node}
          editing={props.editing}
          set={props.set}
          engines={engines}
          lead={lead}
        />
      ) : tab === "checks" ? (
        <Checks node={node} editing={props.editing} set={props.set} />
      ) : tab === "message" ? (
        <>
          <Text
            title="What you are asked"
            help="The question of the gate: you approve or send back."
            value={String(node.params.prompt ?? "")}
            editing={props.editing}
            id="pl-step-question"
            k={`${node.slug}:prompt`}
            onCommit={(v) => props.set(["prompt"], v)}
          />
          <Text
            title="What you are shown"
            help="What the agent's message at the gate holds and in which order; the agent says it in its own words."
            value={typeof node.params.instructions === "string" ? node.params.instructions : ""}
            editing={props.editing}
            id="pl-step-instructions"
            k={`${node.slug}:instructions`}
            placeholder="Nothing beyond the question"
            onCommit={(v) => props.set(["instructions"], v.trim() === "" ? undefined : v)}
          />
        </>
      ) : (
        <Answer node={node} />
      )}
    </>
  );
}

/** A text of the step: a field while the person can edit, else the text as it is. */
function Text(props: {
  title: string;
  help?: string;
  value: string;
  editing: boolean;
  id: string;
  k: string;
  mono?: boolean;
  placeholder?: string;
  onCommit: (v: string) => void;
}) {
  return (
    <section class="tf-sec">
      <h3 title={props.help}>{props.title}</h3>
      {props.editing ? (
        <Field
          key={props.k}
          id={props.id}
          value={props.value}
          mono={props.mono}
          placeholder={props.placeholder}
          onCommit={props.onCommit}
        />
      ) : props.value ? (
        <div class={`pl-prompt${props.mono ? " mono" : ""}`}>{props.value}</div>
      ) : (
        <p class="ws-faint pl-small">{props.placeholder ?? "Nothing."}</p>
      )}
    </section>
  );
}

function Row(props: { label: string; children: ComponentChildren; help?: string }) {
  return (
    <div class="pl-row">
      <div class="pl-rname" title={props.help}>
        {props.label}
      </div>
      <div class="pl-rval">{props.children}</div>
    </div>
  );
}

function Basics(props: {
  spec: PipelineSpecView;
  node: PipelineNodeSpec;
  s: PipelineSession;
  editing: boolean;
  set: Set_;
  edit: (edits: PipelineEdit[]) => void;
  engines: WorkerEngine[];
  lead: Lead | undefined;
  tabs: StepTab[];
  onTab: (t: StepTab["id"]) => void;
}) {
  const { spec, node, s, editing, set, edit } = props;
  const ways = spec.edges.map((e, i) => ({ ...e, i })).filter((e) => e.from === node.slug);
  const stats = s.view?.stats.nodes.find((n) => n.node === node.slug);
  const rate = failRate(stats);
  const model = typeof node.params.model === "string" ? node.params.model : undefined;
  const engine = typeof node.params.engine === "string" ? node.params.engine : undefined;
  const fresh = node.params.fresh_context === true;
  const others = spec.nodes.map((n) => n.slug).filter((x) => x !== node.slug);
  const known = KNOWN_KINDS.has(node.kind);
  const models = props.engines.find((e) => e.name === (engine ?? props.lead?.engine))?.models ?? [];
  // What the step runs on when it names nothing: its engine's default model, or the lead agent's, never "default".
  const runs = engine
    ? engineDefault(props.lead, engine)
    : { model: props.lead?.model, effort: props.lead?.effort };
  const runsModel =
    runs.model?.label ??
    (engine ? `${engine}'s model, not known yet` : "the lead agent's model, not known yet");
  const leadWords = `${props.lead?.engine ?? "claude"}${choiceWords({ model: props.lead?.model, effort: props.lead?.effort }) ? ` · ${choiceWords({ model: props.lead?.model, effort: props.lead?.effort })}` : ""}`;
  const glance = props.tabs.filter((t) => t.id !== "basics");
  return (
    <>
      <section class="tf-sec pl-form">
        <Row label="Name">
          {editing ? (
            <Field
              key={`${node.slug}:name`}
              id="pl-step-name"
              line
              value={node.name ?? ""}
              placeholder={node.slug}
              onCommit={(v) => set(["name"], v.trim() === "" ? undefined : v.trim())}
            />
          ) : (
            <span>{node.name ?? node.slug}</span>
          )}
        </Row>
        <Row label="What it does" help="One line under the step's title on the diagram.">
          {editing ? (
            <Field
              key={`${node.slug}:description`}
              id="pl-step-description"
              line
              value={node.description ?? ""}
              placeholder="One line on the diagram"
              onCommit={(v) => set(["description"], v.trim() === "" ? undefined : v.trim())}
            />
          ) : (
            <span class={node.description ? undefined : "ws-faint"}>{node.description ?? "—"}</span>
          )}
        </Row>
        {node.kind === "agent" ? (
          <>
            <Row
              label="Engine"
              help="Without one, the run's own agent does the step. An engine of its own starts that program for this step only."
            >
              {editing ? (
                <select
                  class="pl-select"
                  id="pl-step-engine"
                  value={engine ?? ""}
                  onChange={(e) => {
                    const v = (e.target as HTMLSelectElement).value;
                    set(["engine"], v === "" ? undefined : v);
                  }}
                >
                  <option value="">the lead agent ({leadWords})</option>
                  {props.engines.map((e) => (
                    <option key={e.name} value={e.name}>
                      {engineName(e.name)}
                    </option>
                  ))}
                  {engine && !props.engines.some((e) => e.name === engine) ? (
                    <option value={engine}>{engine}</option>
                  ) : null}
                </select>
              ) : (
                <span>
                  <EngineIcon engine={engine ?? props.lead?.engine ?? "claude"} />{" "}
                  {engine ?? `the lead agent (${leadWords})`}
                </span>
              )}
            </Row>
            <Row label="Model">
              {editing ? (
                <Field
                  key={`${node.slug}:model`}
                  id="pl-step-model"
                  line
                  value={model ?? ""}
                  placeholder={runsModel}
                  list="pl-models"
                  onCommit={(v) => set(["model"], v.trim() === "" ? undefined : v.trim())}
                />
              ) : (
                <span>{model ?? runsModel}</span>
              )}
              <datalist id="pl-models">
                {(models.length > 0
                  ? models.map((m) => m.id)
                  : ["fable", "opus", "sonnet", "haiku"]
                ).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              {engine ? null : (
                <p class="ws-faint pl-small">
                  A request to the run's agent: Claude Code hands the step to a subagent on that
                  model; codex and opencode do it themselves.
                </p>
              )}
            </Row>
            <Row label="Reasoning">
              <span class="ws-faint" title={NEXT_STAGE}>
                {runs.effort ?? "not known yet"} · choosing it: {NEXT_STAGE.toLowerCase()}
              </span>
            </Row>
            <Row label="Context">
              {editing ? (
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
              ) : (
                <span>{fresh ? "Fresh" : "Continues the run"}</span>
              )}
            </Row>
          </>
        ) : null}
        {node.kind === "human" ? (
          <p class="ws-faint pl-small">
            The run waits for you here: you approve, or send it back with what to change.
          </p>
        ) : null}
        {node.kind === "command" ? (
          <Row label="Command">
            {editing ? (
              <Field
                key={`${node.slug}:command`}
                id="pl-step-work"
                value={String(node.params.command ?? "")}
                mono
                onCommit={(v) => set(["command"], v)}
              />
            ) : (
              <div class="pl-prompt mono">{String(node.params.command ?? "")}</div>
            )}
          </Row>
        ) : null}
        {kodelWords(node) ? <p class="pl-note">{kodelWords(node)}</p> : null}
        {node.kind !== "agent" && node.kind !== "human" && node.kind !== "command" ? (
          <ParamsList node={node} known={known} />
        ) : null}
        {node.join ? (
          <p class="ws-faint pl-small">Waits for all its branches (join: all).</p>
        ) : null}
        {Array.isArray(node.params.outcomes) ? (
          <Row label="Outcomes">
            <span>{(node.params.outcomes as unknown[]).map(String).join(", ")}</span>
          </Row>
        ) : null}
      </section>
      {glance.length > 0 ? (
        <section class="tf-sec">
          <h3>At a glance</h3>
          <div class="pl-glance">
            {glance.map((t) => (
              <button key={t.id} type="button" onClick={() => props.onTab(t.id)}>
                <b>{t.label}</b>
                <span>{glanceOf(t.id, node)}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <section class="tf-sec">
        <h3>Then</h3>
        {ways.length === 0 ? <p class="ws-faint pl-small">The run ends here.</p> : null}
        {ways.map((w) => {
          const good = node.emits.success.includes(w.when);
          const fits = good || node.emits.failure.includes(w.when);
          return (
            <div class={`pl-route${fits ? "" : " bad"}`} key={w.i}>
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
            onAdd={(slug, kind) => {
              const back = failureWayOf(spec, node.slug, slug, kind);
              edit([{ op: "add_step", after: node.slug, slug, kind }, ...(back ? [back] : [])]);
            }}
          />
          <button
            type="button"
            class="ws-btn"
            id="pl-duplicate-step"
            onClick={() => edit([{ op: "duplicate_step", slug: node.slug }])}
          >
            Duplicate
          </button>
          <button type="button" class="ws-btn" disabled title={NEXT_STAGE}>
            Move
          </button>
          <button type="button" class="ws-btn" disabled title={NEXT_STAGE}>
            Reset to the template
          </button>
          <button
            type="button"
            class="ws-btn danger"
            id="pl-remove-step"
            disabled={spec.nodes.length < 2}
            title={spec.nodes.length < 2 ? "A pipeline needs a step" : undefined}
            onClick={() => edit([{ op: "remove_step", slug: node.slug }])}
          >
            Remove the step
          </button>
          <p class="ws-faint pl-small">
            Move and Reset to the template: {NEXT_STAGE.toLowerCase()}.
          </p>
        </section>
      ) : null}
    </>
  );
}

/** What a tab holds, in a few words, for the glance of Basics. */
function glanceOf(tab: StepTab["id"], node: PipelineNodeSpec): string {
  switch (tab) {
    case "prompt":
      return (
        String(node.params.prompt ?? "")
          .split("\n")
          // The task's own line says nothing of the step: the first line after it does.
          .find((l) => l.trim() !== "" && !/^Task:\s*\{\{task\}\}$/.test(l.trim())) ?? "—"
      );
    case "report": {
      const r = reportsOf(node);
      return r.length === 0 ? "none" : r.map((x) => x.name).join(", ");
    }
    case "reviewers": {
      const r = reviewersOf(node);
      return r.length === 0 ? "none" : `${r.length}, each in rounds`;
    }
    case "checks": {
      const c = plainChecksOf(node);
      return c.length === 0
        ? "none"
        : c.map((x) => checkWords(x.check) || x.check.kind).join(" · ");
    }
    case "message":
      return String(node.params.prompt ?? "");
    case "answer":
      return "approve, or send back with comments";
    default:
      return "";
  }
}

/** The settings of a step kodel does itself, or of a kind the window does not know, as they are. */
function ParamsList(props: { node: PipelineNodeSpec; known: boolean }) {
  const entries = Object.entries(props.node.params).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return null;
  return (
    <div class="tf-kv" id="pl-step-params">
      {entries.map(([k, v]) => (
        <Fragment key={k}>
          <span>{k}</span>
          <span class="mono">{typeof v === "string" ? v : JSON.stringify(v)}</span>
        </Fragment>
      ))}
      {props.known ? null : (
        <span class="ws-faint pl-small pl-span2">A step of a plugin: change it in YAML.</span>
      )}
    </div>
  );
}

function Reports(props: { node: PipelineNodeSpec; editing: boolean; set: Set_ }) {
  const reports = reportsOf(props.node);
  const { editing, set } = props;
  return (
    <section class="tf-sec" id="pl-step-reports">
      <h3>The report you get</h3>
      <p class="ws-faint pl-small">
        A file the agent keeps with the run, shown to you at the gates. Its format is a
        recommendation in the step's text, not a check.
      </p>
      {reports.length === 0 ? <p class="ws-faint pl-small">No report.</p> : null}
      {reports.map((r, i) => (
        <div class="pl-card2" key={`${i}:${r.name}`}>
          <Row label="File">
            {editing ? (
              <Field
                key={`report:${i}:name`}
                line
                value={r.name}
                onCommit={(v) => v.trim() !== "" && set(["reports", i, "name"], v.trim())}
              />
            ) : (
              <span class="mono">{r.name}</span>
            )}
          </Row>
          <Row label="Language">
            {editing ? (
              <Field
                key={`report:${i}:language`}
                line
                value={r.language ?? ""}
                placeholder="as the agent writes"
                onCommit={(v) =>
                  set(["reports", i, "language"], v.trim() === "" ? undefined : v.trim())
                }
              />
            ) : (
              <span>{r.language ?? "as the agent writes"}</span>
            )}
          </Row>
          <Row label="Format">
            {editing ? (
              <Field
                key={`report:${i}:format`}
                value={r.format ?? ""}
                mono
                placeholder={"## Goal\n## Steps"}
                onCommit={(v) => set(["reports", i, "format"], v.trim() === "" ? undefined : v)}
              />
            ) : r.format ? (
              <div class="pl-prompt mono">{r.format}</div>
            ) : (
              <span class="ws-faint">free</span>
            )}
          </Row>
          {editing ? (
            <button
              type="button"
              class="ws-btn danger"
              onClick={() => set(["reports", i], undefined)}
            >
              Remove the report
            </button>
          ) : null}
        </div>
      ))}
      {editing ? (
        <button
          type="button"
          class="ws-btn"
          id="pl-add-report"
          onClick={() =>
            set(
              ["reports"],
              [
                ...reports,
                { name: reports.length === 0 ? "report.md" : `report-${reports.length + 1}.md` },
              ],
            )
          }
        >
          + Add a report
        </button>
      ) : null}
    </section>
  );
}

function Reviewers(props: {
  node: PipelineNodeSpec;
  editing: boolean;
  set: Set_;
  engines: WorkerEngine[];
  lead: Lead | undefined;
}) {
  const { node, editing, set } = props;
  const list = reviewersOf(node);
  return (
    <section class="tf-sec" id="pl-step-reviewers">
      <h3>Who reviews it</h3>
      <p class="ws-faint pl-small">
        A second agent looks at the work when the step is handed in; its findings send the step
        back, in rounds. When the rounds run out, you decide. Without an engine, the run's own
        engine reviews.
      </p>
      {list.length === 0 ? <p class="ws-faint pl-small">No reviewer.</p> : null}
      {list.map(({ check, at }) => {
        const engine = typeof check.params.engine === "string" ? check.params.engine : undefined;
        const runs = engineDefault(props.lead, engine ?? props.lead?.engine ?? "claude");
        const runsModel = runs.model?.label ?? "not known yet";
        return (
          <div class="pl-card2" key={at} data-reviewer={at}>
            <Text
              title="What it checks"
              value={String(check.params.prompt ?? "")}
              editing={editing}
              id={`pl-rev-${at}-prompt`}
              k={`${node.slug}:rev:${at}:prompt`}
              onCommit={(v) => set(["checks", at, "prompt"], v)}
            />
            <Row label="Engine">
              {editing ? (
                <select
                  class="pl-select"
                  value={typeof check.params.engine === "string" ? check.params.engine : ""}
                  onChange={(e) => {
                    const v = (e.target as HTMLSelectElement).value;
                    set(["checks", at, "engine"], v === "" ? undefined : v);
                  }}
                >
                  <option value="">the lead agent's ({props.lead?.engine ?? "claude"})</option>
                  {props.engines.map((e) => (
                    <option key={e.name} value={e.name}>
                      {engineName(e.name)}
                    </option>
                  ))}
                </select>
              ) : (
                <span>{engine ?? `the lead agent's (${props.lead?.engine ?? "claude"})`}</span>
              )}
            </Row>
            <Row label="Model">
              {editing ? (
                <Field
                  key={`${node.slug}:rev:${at}:model`}
                  line
                  value={typeof check.params.model === "string" ? check.params.model : ""}
                  placeholder="the engine's default"
                  onCommit={(v) =>
                    set(["checks", at, "model"], v.trim() === "" ? undefined : v.trim())
                  }
                />
              ) : (
                <span>
                  {typeof check.params.model === "string" ? check.params.model : runsModel}
                </span>
              )}
            </Row>
            <Row
              label="Rounds"
              help={`At most; fewer than the step's ${node.max_attempts} attempts.`}
            >
              {editing ? (
                <Field
                  key={`${node.slug}:rev:${at}:rounds`}
                  line
                  value={String(check.params.max_rounds ?? "")}
                  placeholder="3"
                  onCommit={(v) => {
                    const n = Number.parseInt(v, 10);
                    set(["checks", at, "max_rounds"], Number.isFinite(n) && n > 0 ? n : undefined);
                  }}
                />
              ) : (
                <span>{String(check.params.max_rounds ?? 3)}</span>
              )}
            </Row>
            <Row label="Reasoning">
              <span class="ws-faint">
                {runs.effort ?? "not known yet"} · choosing it: {NEXT_STAGE.toLowerCase()}
              </span>
            </Row>
            <FailsOn check={check} at={at} editing={editing} set={set} />
            {editing ? (
              <button
                type="button"
                class="ws-btn danger"
                onClick={() => set(["checks", at], undefined)}
              >
                Remove the reviewer
              </button>
            ) : null}
          </div>
        );
      })}
      <button type="button" class="ws-btn" disabled title={NEXT_STAGE}>
        + Add a reviewer
      </button>
      <p class="ws-faint pl-small">
        Adding a reviewer here: {NEXT_STAGE.toLowerCase()}; in YAML now.
      </p>
    </section>
  );
}

/** The values of a column that fail a check, as pills the person turns on and off. */
function FailsOn(props: { check: PipelineCheckSpec; at: number; editing: boolean; set: Set_ }) {
  const fws = failWhenAll(props.check);
  if (fws.length === 0) return null;
  return (
    <span class="pl-fails">
      {fws.map((fw, fi) => (
        <Fragment key={fw.column}>
          <span class="ws-faint">
            {fi === 0 ? "sends back on " : " or "}
            {fws.length > 1 ? `${fw.column} ` : ""}
          </span>
          {(fw.values.length > 0 ? fw.values : fw.failing).map((v) => {
            const on = fw.failing.includes(v);
            return props.editing ? (
              <button
                key={v}
                type="button"
                class={`pl-pill${on ? " on" : ""}`}
                aria-pressed={on}
                onClick={() => {
                  const next = on ? fw.failing.filter((x) => x !== v) : [...fw.failing, v];
                  props.set(
                    ["checks", props.at, "fail_when", fw.column],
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
    </span>
  );
}

function Checks(props: { node: PipelineNodeSpec; editing: boolean; set: Set_ }) {
  const { node, editing, set } = props;
  const list =
    node.kind === "agent" ? plainChecksOf(node) : node.checks.map((check, at) => ({ check, at }));
  return (
    <section class="tf-sec" id="pl-step-checks">
      <h3>Done when</h3>
      <p class="ws-faint pl-small">kodel checks these itself when the step is handed in.</p>
      {list.length === 0 ? (
        <p class="ws-faint pl-small">
          {node.kind === "command"
            ? "The command ends with 0."
            : "The agent hands it in: no check."}
        </p>
      ) : null}
      {list.map(({ check: c, at }) => (
        <div class="pl-check" key={at}>
          <span class="pl-ck">{c.kind}</span>
          <span class="pl-cwords">
            {c.kind === "command" && editing ? (
              <Field
                key={`${node.slug}:check:${at}`}
                value={String(c.params.command ?? "")}
                mono
                onCommit={(v) => set(["checks", at, "command"], v)}
              />
            ) : (
              <span class={c.kind === "command" ? "mono" : undefined}>{checkWords(c)}</span>
            )}
            <FailsOn check={c} at={at} editing={editing} set={set} />
            {c.on_fail !== "failed" ? <span class="ws-faint"> → {c.on_fail}</span> : null}
          </span>
        </div>
      ))}
      {editing ? <p class="ws-faint pl-small">Other changes of the checks: in YAML.</p> : null}
    </section>
  );
}

/** How the person answers at a gate: approve, or send back with comments in the gate's columns. */
function Answer(props: { node: PipelineNodeSpec }) {
  const results = props.node.params.results as { columns?: Record<string, unknown> } | undefined;
  const columns = Object.keys(results?.columns ?? { location: 1, description: 1 });
  return (
    <section class="tf-sec" id="pl-step-answer">
      <h3>How you answer</h3>
      <div class="pl-glance">
        <button type="button" disabled>
          <b>Approve</b>
          <span>The run goes on.</span>
        </button>
        <button type="button" disabled>
          <b>Send back</b>
          <span>With your comments: the step it goes back to gets them.</span>
        </button>
      </div>
      <p class="ws-faint pl-small">
        Your comments are kept in columns: {columns.join(", ")}
        {results ? "" : " (the default)"}. Changing them: in YAML.
      </p>
    </section>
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
        + Step after this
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
        onInput={(e) => setSlug((e.target as HTMLInputElement).value.trim().toLowerCase())}
      />
      <select
        class="pl-select"
        aria-label="Kind of the new step"
        value={kind}
        onChange={(e) => setKind((e.target as HTMLSelectElement).value)}
      >
        <option value="agent">Agent step</option>
        <option value="command">Check by kodel</option>
        <option value="human">Your approval</option>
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
