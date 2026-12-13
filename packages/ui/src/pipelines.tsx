/** @jsxImportSource preact */
/**
 * The pipelines of the node's projects (`docs/pipelines.md`, "The window"): their list, one pipeline as a diagram of
 * its steps with the window of a step on the right, its text and its versions, the person's draft (changed in the
 * form or as YAML, checked by the engine as it is typed) and its save, an agent's proposal with what it changes, and
 * a new pipeline from a template or designed by the agent. The person decides: the agent only proposes.
 */
import type { PipelineProposalView, PipelineSpecView } from "@kodel-ai/node-client";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import { useClient } from "./context";
import { useDraft } from "./draft";
import { EngineIcon } from "./icons";
import { type Changes, Diagram, Roles } from "./pipeline-diagram";
import {
  changeDraft,
  draftChanged,
  draftOf,
  dropDraft,
  loadPipeline,
  type PipelineSession,
  selectStep,
  startDraft,
  updateSession,
  usePipelineSession,
} from "./pipeline-session";
import {
  askToChange,
  choiceWords,
  diffCounts,
  failureWayOf,
  hunks,
  lineDiff,
  newSlug,
  ordinal,
  shortDuration,
  type Takes,
  takesOf,
  unchangedSteps,
} from "./pipelines-model";
import {
  AskAgent,
  autostartStop,
  type Data,
  engineDefault,
  messageOf,
  openStepWindow,
  plural,
  useLead,
  useServe,
} from "./pipelines-shared";
import { PLAIN_TEXT } from "./prompt";
import { pipelineHash } from "./workspace-model";

export { NewPipelineScreen } from "./pipeline-new";
export { StepWindow } from "./pipeline-step";
export { PipelinesScreen } from "./pipelines-list";
export { proposalsWaiting, STEP_WINDOW_EVENT, type StepWindowDetail } from "./pipelines-shared";

// ── one pipeline ─────────────────────────────────────────────────────────────

type View = "steps" | "yaml" | "history" | "review";

/** The text's issues, by the step each is about (`nodes.<i>`), so the diagram marks the step. */
function badSteps(s: PipelineSession): Set<string> {
  const out = new Set<string>();
  const spec = s.spec;
  if (!spec || !s.check || s.check.ok) return out;
  for (const issue of s.check.issues) {
    if (issue.path[0] === "nodes" && typeof issue.path[1] === "number") {
      const slug = spec.nodes[issue.path[1]]?.slug;
      if (slug) out.add(slug);
    }
    const m = /node "([^"]+)"/.exec(issue.message);
    if (m?.[1]) out.add(m[1]);
  }
  return out;
}

export function PipelineScreen(props: {
  project: string;
  name: string;
  data: Data;
  fresh?: boolean;
}) {
  const api = useClient();
  const { project, name, data } = props;
  const s = usePipelineSession(project, name);
  const [view, setView] = useState<View>("steps");
  const editing = s.draft !== undefined;

  useEffect(() => {
    // A new pipeline that was not saved yet has nothing on the node to read.
    if (s.draft !== undefined && s.draft.base === undefined) return;
    void loadPipeline(api, project, name);
  }, [project, name]);
  // A draft read back from the page's storage is checked again.
  useEffect(() => {
    // A draft the form just started is being checked with its edits: a second check of the bare text would win.
    if (s.draft !== undefined && s.check === undefined && s.checking !== true) {
      void changeDraft(api, project, name, s.draft.text);
    }
  }, [project, name, s.draft !== undefined]);

  const spec = (editing ? s.spec : s.view?.spec) ?? s.view?.spec;
  const stats = useMemo(
    () => new Map((s.view?.stats.nodes ?? []).map((n) => [n.node, n])),
    [s.view?.stats],
  );
  const changes: Changes = useMemo(
    () => new Map((editing ? (s.check?.changes ?? []) : []).map((c) => [c.slug, c.changes])),
    [editing, s.check?.changes],
  );
  const fresh = props.fresh === true || (editing && s.draft?.base === undefined);
  const lead = useLead(project, name);
  const bad = badSteps(s);
  const select = (slug: string) => {
    selectStep(project, name, slug);
    openStepWindow(project, name, slug);
  };
  const edit = () => {
    if (!s.view) return;
    startDraft(project, name, draftOf(s.view));
    void changeDraft(api, project, name, s.view.yaml);
  };
  // A step added from the diagram: the draft starts if it has not, and the new step's window opens.
  const add = (after: string, kind: string) => {
    const text = s.draft?.text ?? s.view?.yaml;
    if (text === undefined || !spec) return;
    if (!editing && s.view) startDraft(project, name, draftOf(s.view));
    const slug = newSlug(kind, new Set(spec.nodes.map((n) => n.slug)));
    const back = failureWayOf(spec, after, slug, kind);
    void changeDraft(api, project, name, text, [
      { op: "add_step", after, slug, kind },
      ...(back ? [back] : []),
    ]).then(() => select(slug));
  };
  const discard = () => {
    dropDraft(project, name);
    setView("steps");
    if (fresh) location.hash = "#/pipelines";
  };

  if (s.error !== undefined && !editing) {
    return (
      <div class="ws-view pl-place">
        <header class="ws-head" data-tauri-drag-region>
          <h1>{name}</h1>
        </header>
        <div class="pl-col">
          <p class="ws-bad" id="pl-error">
            {s.error}
          </p>
          <a class="ws-btn" href="#/pipelines">
            Back to the pipelines
          </a>
        </div>
      </div>
    );
  }
  if (!editing && s.view === undefined) {
    return (
      <p class="ws-faint ws-pad">
        {props.fresh ? "Nothing to edit: start a new pipeline again." : "Reading the pipeline…"}
      </p>
    );
  }

  const place = s.view?.place;
  const lastVersion = s.view?.versions.at(-1)?.n;
  return (
    <div
      class={`ws-view pl-place${editing ? " editing" : ""}`}
      id="ws-pipeline"
      data-pipeline={name}
      data-editing={editing ? "" : undefined}
    >
      <header class="ws-head" data-tauri-drag-region>
        <h1>{name}</h1>
        {editing ? (
          <span class="pl-badge mine">{fresh ? "new · not saved" : "editing"}</span>
        ) : place ? (
          <span class="ws-faint pl-file">
            {place.store === "home" ? "on this machine" : s.view?.file}
            {lastVersion !== undefined ? ` · v${lastVersion}` : ""}
          </span>
        ) : null}
        <span class="ws-sp" />
        {view !== "review" ? (
          <fieldset class="ws-chips" aria-label="View of the pipeline">
            {(["steps", "yaml", ...(fresh ? [] : ["history"])] as View[]).map((v) => (
              <button
                key={v}
                type="button"
                class="ws-chip"
                id={`pl-view-${v}`}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v === "steps" ? "Diagram" : v === "yaml" ? "YAML" : "History"}
              </button>
            ))}
          </fieldset>
        ) : null}
        {editing ? null : s.view?.redacted ? (
          <span
            class="ws-faint"
            title="The text has something that looks like a secret: change it in the file"
          >
            read only
          </span>
        ) : (
          <button type="button" class="ws-btn pl-hbtn" id="pl-edit" onClick={edit}>
            Edit
          </button>
        )}
      </header>
      <div class="pl-scroll" id="pl-scroll">
        {view === "steps" ? (
          <>
            <div class="pl-sub">
              <span>{spec?.description ?? ""}</span>
              <span class="ws-sp" />
              {s.view && s.view.going > 0 ? (
                <span class="pl-going">
                  <span class="ws-dot d-run" />
                  {plural(s.view.going, "run")} going
                </span>
              ) : null}
            </div>
            <Bars project={project} name={name} data={data} />
            {spec ? <Summary spec={spec} s={s} editing={editing} /> : null}
            {spec ? (
              <Diagram
                spec={spec}
                lead={lead}
                stats={editing ? undefined : stats}
                selected={s.selected}
                changes={changes}
                bad={bad}
                onSelect={select}
                {...(s.view?.redacted ? {} : { onAdd: add })}
              />
            ) : (
              <p class="ws-faint ws-pad">
                The engine cannot read the draft: see the problems in YAML.
              </p>
            )}
            <Roles />
          </>
        ) : view === "yaml" ? (
          <YamlView project={project} name={name} s={s} />
        ) : view === "history" ? (
          <HistoryView project={project} name={name} s={s} />
        ) : (
          <ReviewView
            project={project}
            name={name}
            s={s}
            data={data}
            fresh={fresh}
            onBack={() => setView("steps")}
          />
        )}
      </div>
      {view === "review" ? null : (
        <Dock
          project={project}
          name={name}
          s={s}
          data={data}
          fresh={fresh}
          onDiscard={discard}
          onReview={() => setView("review")}
        />
      )}
    </div>
  );
}

/** The bottom of the screen: the draft's bar, and a message to the agent. */
function Dock(props: {
  project: string;
  name: string;
  s: PipelineSession;
  data: Data;
  fresh: boolean;
  onDiscard: () => void;
  onReview: () => void;
}) {
  const { s } = props;
  const editing = s.draft !== undefined;
  const problems = s.check && !s.check.ok ? s.check.issues.length : 0;
  const changedSteps = s.check?.changes?.length ?? 0;
  const changed = draftChanged(s);
  return (
    <div class="ws-composer tf-dock pl-dock">
      <div class="ws-comp">
        {editing ? (
          <div class={`tf-pin pl-draft${problems ? " bad" : ""}`} id="pl-draft">
            <div class="tf-pin-bar">
              {s.checking ? (
                <span class="tf-st running">…</span>
              ) : problems ? (
                <span class="tf-st failed">✕</span>
              ) : (
                <span class="tf-st passed">✓</span>
              )}
              <span class="tf-pin-name">
                {props.fresh ? "New pipeline " : "Your draft of "}
                <b>{props.name}</b>
                {props.fresh
                  ? ""
                  : ` · ${changed ? (changedSteps > 0 ? `${plural(changedSteps, "step")} changed` : "changed") : "no change yet"}`}
                {problems ? <span class="t-bad"> · {plural(problems, "problem")}</span> : null}
              </span>
              <span class="tf-pin-acts">
                <button type="button" class="ws-btn" id="pl-discard" onClick={props.onDiscard}>
                  Discard
                </button>
                <button
                  type="button"
                  class="ws-btn primary"
                  id="pl-review"
                  disabled={problems > 0 || s.checking || (!props.fresh && !changed)}
                  onClick={props.onReview}
                >
                  Review and save
                </button>
              </span>
            </div>
          </div>
        ) : null}
        {props.fresh ? null : (
          <AskAgent
            project={props.project}
            data={props.data}
            placeholder={`Ask the agent to change ${props.name}…`}
            hint="It writes a proposal: nothing changes until you accept it."
            prompt={(words) => askToChange(props.name, words)}
          />
        )}
      </div>
    </div>
  );
}

// ── YAML ─────────────────────────────────────────────────────────────────────

function YamlView(props: { project: string; name: string; s: PipelineSession }) {
  const api = useClient();
  const { project, name, s } = props;
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [local, setLocal] = useState<string | undefined>(undefined);
  const editing = s.draft !== undefined;
  const text = editing ? (local ?? s.draft?.text ?? "") : (s.view?.yaml ?? "");
  useEffect(() => {
    // The form changed the draft: the text here follows it.
    if (
      local !== undefined &&
      s.draft?.text !== undefined &&
      !s.checking &&
      local !== s.draft.text
    ) {
      setLocal(undefined);
    }
  }, [s.draft?.text]);
  const lines = text.split("\n");
  const issueLines = new Set(
    (s.check?.issues ?? []).map((i) => i.line).filter((n): n is number => n !== undefined),
  );
  const goTo = (line: number) => {
    const el = area.current;
    if (!el) return;
    const at = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    el.focus();
    el.setSelectionRange(at, at + (lines[line - 1]?.length ?? 0));
    el.scrollTop = Math.max(0, (line - 4) * 20);
  };
  if (!editing) {
    return (
      <div class="pl-yaml" id="pl-yaml">
        {lines.map((line, i) => (
          <div class="y-row" key={i}>
            <span class="y-n">{i + 1}</span>
            <span class="y-t">{line || " "}</span>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div class="pl-yedit">
      {s.check && !s.check.ok ? (
        <div class="pl-issues" id="pl-issues">
          {s.check.issues.map((issue, i) => (
            <div class="pl-issue" key={i}>
              <span class="tf-st failed">✕</span>
              <span>
                {issue.line !== undefined ? (
                  <button type="button" class="pl-linelink" onClick={() => goTo(issue.line ?? 1)}>
                    line {issue.line}
                  </button>
                ) : null}
                {issue.message}
              </span>
            </div>
          ))}
          <p class="ws-faint pl-pnote">
            Checked by the engine's own validator, the one a run starts with: what passes here
            starts.
          </p>
        </div>
      ) : null}
      <div class="pl-ybox">
        <div class="pl-ygutter" ref={gutter} aria-hidden="true">
          {lines.map((_, i) => (
            <div key={i} class={issueLines.has(i + 1) ? "bad" : undefined}>
              {i + 1}
            </div>
          ))}
        </div>
        <textarea
          ref={area}
          class="pl-ytext"
          id="pl-ytext"
          wrap="off"
          aria-label="The pipeline as YAML"
          value={text}
          {...PLAIN_TEXT}
          onScroll={(e) => {
            if (gutter.current)
              gutter.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop;
          }}
          onInput={(e) => {
            const value = (e.target as HTMLTextAreaElement).value;
            setLocal(value);
            updateSession(project, name, (old) => ({
              draft: { ...(old.draft ?? { text: value }), text: value },
              checking: true,
            }));
            clearTimeout(timer.current);
            timer.current = setTimeout(() => void changeDraft(api, project, name, value), 350);
          }}
        />
      </div>
    </div>
  );
}

// ── history ──────────────────────────────────────────────────────────────────

const BY: Record<string, string> = {
  person: "you",
  agent: "the agent, accepted by you",
  before: "as it was before",
};

function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function HistoryView(props: { project: string; name: string; s: PipelineSession }) {
  const api = useClient();
  const { project, name, s } = props;
  const versions = [...(s.view?.versions ?? [])].reverse();
  const [open, setOpen] = useState<{ n: number; text: string } | undefined>();
  const [error, setError] = useState<string>();
  const show = (n: number) => {
    setError(undefined);
    api.pipelineVersion(name, n, project).then(
      (text) => setOpen({ n, text }),
      (e) => setError(messageOf(e)),
    );
  };
  if (versions.length === 0) {
    return (
      <div class="pl-col">
        <p class="ws-faint" id="pl-no-versions">
          No version is kept yet. The node keeps one each time you save this pipeline here or accept
          an agent's proposal of it
          {s.view?.place.store === "project" ? "; the repository's history has the commits" : ""}.
        </p>
      </div>
    );
  }
  const current = s.view?.yaml ?? "";
  // What restoring the version would change in the pipeline as it is now.
  const diff = open ? lineDiff(current, open.text) : [];
  const counts = diffCounts(diff);
  const same = counts.add === 0 && counts.del === 0;
  return (
    <div class="pl-col">
      <div class="pl-vers" id="pl-versions">
        {versions.map((v, i) => (
          <button
            key={v.n}
            type="button"
            class={`pl-ver${open?.n === v.n ? " cur" : ""}`}
            onClick={() => show(v.n)}
          >
            <span class={`ws-dot ${i === 0 ? "d-done" : "d-off"}`} />
            <span class="pl-vt">
              <b>
                {v.summary ??
                  (v.by === "before" ? "The text before kodel kept versions" : `Version ${v.n}`)}
              </b>
              <span class="ws-faint">
                v{v.n} · {BY[v.by] ?? v.by} · {when(v.at)}
                {i === 0 ? " · now" : ""}
              </span>
            </span>
          </button>
        ))}
      </div>
      {error ? <p class="ws-bad">{error}</p> : null}
      {open ? (
        <section class="pl-vopen">
          <div class="pl-vhead">
            <b>v{open.n}</b>
            <span class="ws-faint">
              {same
                ? " · the pipeline as it is now"
                : ` · restoring it changes +${counts.add} −${counts.del}`}
            </span>
            <span class="ws-sp" />
            {s.view?.redacted || same ? null : (
              <button
                type="button"
                class="ws-btn"
                id="pl-restore"
                onClick={() => {
                  if (!s.view) return;
                  startDraft(project, name, { ...draftOf(s.view), text: open.text });
                  void changeDraft(api, project, name, open.text);
                }}
              >
                Restore as a draft
              </button>
            )}
          </div>
          {same ? null : <DiffBox lines={diff} />}
        </section>
      ) : null}
    </div>
  );
}

function DiffBox(props: { lines: ReturnType<typeof lineDiff> }) {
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

function ChangesList(props: { changes: { slug: string; changes: string[] }[]; total: number }) {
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

// ── review and save ──────────────────────────────────────────────────────────

function ReviewView(props: {
  project: string;
  name: string;
  s: PipelineSession;
  data: Data;
  fresh: boolean;
  onBack: () => void;
}) {
  const api = useClient();
  const { project, name, s, data } = props;
  const [summary, setSummary] = useDraft(
    `pipeline-summary.${project}.${name}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const text = s.draft?.text ?? "";
  const diff = lineDiff(s.draft?.baseText ?? "", text);
  const counts = diffCounts(diff);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.savePipeline(
        {
          yaml: text,
          ...(s.draft?.base === undefined ? {} : { base_hash: s.draft.base }),
          ...(summary.trim() === "" ? {} : { summary: summary.trim() }),
        },
        project,
      );
      if (!saved.ok) {
        setError(saved.message);
        return;
      }
      dropDraft(project, name);
      setSummary("");
      data.notify(`${saved.name} is saved.`, true);
      await loadPipeline(api, project, saved.name);
      if (saved.name !== name) location.hash = pipelineHash(project, saved.name);
      else props.onBack();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const going = s.view?.going ?? 0;
  return (
    <div class="pl-col" id="pl-review-view">
      <h2 class="pl-h">{props.fresh ? "The new pipeline" : "What changes"}</h2>
      {props.fresh ? (
        <p class="ws-faint">
          {plural(s.spec?.nodes.length ?? 0, "step")}, kept{" "}
          {s.view?.place.store === "project" ? "in the project" : "on this machine"} once you save
          it.
        </p>
      ) : (
        <ChangesList changes={s.check?.changes ?? []} total={s.spec?.nodes.length ?? 0} />
      )}
      {going > 0 ? (
        <div class="pl-runsnote">
          <span class="ws-dot d-run" />
          <span>
            {plural(going, "run")} going on <b>{name}</b> keep the version they started with. New
            runs take this one.
          </span>
        </div>
      ) : null}
      <h2 class="pl-h">
        YAML{" "}
        <span class="ws-faint">
          +{counts.add} −{counts.del}
        </span>
      </h2>
      <DiffBox lines={diff} />
      <div class="pl-savebar">
        <input
          class="ws-ap-input pl-summary"
          id="pl-summary"
          placeholder="What changed, in a few words (kept with the version)"
          aria-label="What changed"
          maxLength={300}
          value={summary}
          {...PLAIN_TEXT}
          onInput={(e) => setSummary((e.target as HTMLInputElement).value)}
        />
        <button type="button" class="ws-btn" onClick={props.onBack}>
          Back to the draft
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="pl-save"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {error ? (
        <p class="ws-bad" id="pl-save-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// ── a proposal ───────────────────────────────────────────────────────────────

export function ProposalScreen(props: { project: string; name: string; data: Data }) {
  const api = useClient();
  const { project, name, data } = props;
  const [p, setP] = useState<PipelineProposalView | string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.pipelineProposal(name, project).then(
      (v) => live && setP(v),
      (e) => live && setP(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [project, name]);
  if (p === undefined) return <p class="ws-faint ws-pad">Reading the proposal…</p>;
  if (typeof p === "string") {
    return (
      <div class="ws-view pl-place">
        <header class="ws-head" data-tauri-drag-region>
          <h1>Proposal for {name}</h1>
        </header>
        <div class="pl-col">
          <p class="ws-bad">{p}</p>
          <a class="ws-btn" href="#/pipelines">
            Back to the pipelines
          </a>
        </div>
      </div>
    );
  }
  const accept = async () => {
    // Part of the text is hidden: what would be accepted is not what the person read.
    if (p.redacted) return;
    setBusy(true);
    try {
      await api.acceptProposal(name, p.hash, project);
      data.notify(`${name} is accepted.`, true);
      location.hash = pipelineHash(project, name);
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    setBusy(true);
    try {
      await api.discardProposal(name, project);
      data.notify("The proposal is dropped.", true);
      location.hash = "#/pipelines";
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  const editFirst = () => {
    if (p.kind === "new") {
      startDraft(project, name, { text: p.yaml });
    } else {
      startDraft(project, name, {
        text: p.yaml,
        ...(p.base_yaml === undefined ? {} : { baseText: p.base_yaml }),
      });
      // The base is the pipeline as the node has it now: read before the draft is saved over it.
      void api.pipeline(name, project).then((v) => {
        updateSession(project, name, (old) => ({
          view: v,
          ...(old.draft ? { draft: { ...old.draft, base: v.hash, baseText: v.yaml } } : {}),
        }));
      });
    }
    location.hash = pipelineHash(project, name);
  };
  const diff = lineDiff(p.base_yaml ?? "", p.yaml);
  const counts = diffCounts(diff);
  const fresh = p.commands.filter((c) => c.is_new);
  return (
    <div class="ws-view pl-place" id="ws-proposal" data-proposal={name}>
      <header class="ws-head" data-tauri-drag-region>
        <h1>
          {p.kind === "new" ? "New pipeline" : "Proposal for"} {name}
        </h1>
        <span class="ws-faint">by the agent · {when(p.at)}</span>
      </header>
      <div class="pl-scroll">
        <div class="pl-col">
          <div class="pl-agent">
            <span class="pl-who">Agent</span>
            {p.summary}
          </div>
          {p.refused ? (
            <p class="ws-bad" id="pl-refused">
              {p.refused}
            </p>
          ) : null}
          {p.redacted ? (
            <p class="ws-bad" id="pl-redacted">
              {REDACTED_ACCEPT}: <code>kodel pipeline proposals apply {name}</code>
            </p>
          ) : null}
          <h2 class="pl-h">What changes</h2>
          {p.kind === "new" ? (
            <p class="ws-faint">
              A new pipeline: {plural(p.spec?.nodes.length ?? 0, "step")},{" "}
              {plural(p.spec?.nodes.filter((n) => n.kind === "human").length ?? 0, "gate")}.
            </p>
          ) : (
            <ChangesList changes={p.changes ?? []} total={p.spec?.nodes.length ?? 0} />
          )}
          {fresh.length > 0 ? (
            <>
              <h2 class="pl-h">Commands it would run that are new</h2>
              <div class="pl-cmds">
                {fresh.map((c) => (
                  <div key={`${c.where}:${c.command}`} class="pl-cmd">
                    <span class="ws-faint">{c.where}</span>
                    <code>{c.command}</code>
                  </div>
                ))}
              </div>
            </>
          ) : null}
          <h2 class="pl-h">
            YAML{" "}
            <span class="ws-faint">
              +{counts.add} −{counts.del}
            </span>
          </h2>
          <DiffBox lines={diff} />
        </div>
      </div>
      <div class="ws-composer tf-dock pl-dock">
        <div class="ws-comp">
          <div class="tf-pin gate" id="pl-proposal-pin">
            <div class="tf-pin-bar">
              <span class="tf-st waiting">!</span>
              <span class="tf-pin-name">
                Waiting for you:{" "}
                <b>{p.kind === "new" ? `the new pipeline ${name}` : `the change of ${name}`}</b>
              </span>
              <span class="tf-pin-acts">
                <button
                  type="button"
                  class="ws-btn"
                  id="pl-discard-proposal"
                  disabled={busy}
                  onClick={() => void discard()}
                >
                  Discard
                </button>
                {p.redacted ? null : (
                  <button
                    type="button"
                    class="ws-btn"
                    id="pl-edit-proposal"
                    disabled={busy}
                    onClick={editFirst}
                  >
                    Edit first
                  </button>
                )}
                <button
                  type="button"
                  class="ws-btn primary"
                  id="pl-accept"
                  disabled={busy || p.refused !== undefined || p.redacted === true}
                  title={p.redacted ? REDACTED_ACCEPT : undefined}
                  onClick={() => void accept()}
                >
                  Accept
                </button>
              </span>
            </div>
          </div>
          <AskAgent
            project={project}
            data={data}
            placeholder="Ask the agent for another version…"
            hint="Its new proposal replaces this one."
            prompt={(words) =>
              askToChange(name, `${words} (this replaces the proposal that waits)`)
            }
          />
        </div>
      </div>
    </div>
  );
}

/** Why a proposal with a part hidden by the redaction is not accepted in the window. */
const REDACTED_ACCEPT =
  "Part of this text looks like a secret and is hidden here, so it is accepted at a terminal in the project's folder, where it is shown whole";

// ── what stands over the diagram ─────────────────────────────────────────────

/** Where the person is needed, and how long a run usually takes. */
function Summary(props: { spec: PipelineSpecView; s: PipelineSession; editing: boolean }) {
  const { spec, s } = props;
  const gates = spec.nodes.filter((n) => n.kind === "human");
  const reviewers = spec.nodes.reduce(
    (n, node) => n + node.checks.filter((c) => c.kind === "agent").length,
    0,
  );
  const stats = s.view?.stats;
  const waits = stats
    ? stats.nodes
        .filter((n) => gates.some((g) => g.slug === n.node))
        .reduce((t, n) => t + n.median_s, 0)
    : 0;
  return (
    <div class="pl-sum" id="pl-summary">
      <div>
        <b>{gates.length}</b>
        <span>{gates.length === 1 ? "place where you decide" : "places where you decide"}</span>
      </div>
      <div>
        <b>
          {stats && stats.runs > 0 && !props.editing ? `~${shortDuration(stats.median_s)}` : "—"}
        </b>
        <span>
          {stats && stats.runs > 0 && !props.editing
            ? `a usual run${waits > 0 ? `, ~${shortDuration(waits)} of it waits for you` : ""}`
            : props.editing
              ? "times show on the saved version"
              : "not run yet"}
        </span>
      </div>
      <div>
        <b>{reviewers}</b>
        <span>{reviewers === 1 ? "reviewer" : "reviewers"} of the agent's work</span>
      </div>
    </div>
  );
}

/** Runs with and Takes a task: what the project's rules say of this pipeline. Read only in this version. */
function Bars(props: { project: string; name: string; data: Data }) {
  const api = useClient();
  const serve = useServe(props.project);
  const lead = useLead(props.project, props.name);
  const [names, setNames] = useState<string[] | undefined>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    api.pipelines(props.project).then(
      (l) => live && setNames(l.pipelines.map((p) => p.name)),
      () => live && setNames([]),
    );
    return () => {
      live = false;
    };
  }, [props.project]);
  if (serve === undefined || names === undefined) {
    return <p class="ws-faint pl-small">Reading the project's rules…</p>;
  }
  if (typeof serve === "string") {
    return <p class="ws-bad pl-small">The project's rules cannot be read: {serve}</p>;
  }
  const takes: Takes = takesOf(
    serve.start,
    names.includes(props.name) ? names : [...names, props.name],
  );
  const mine = takes.rules.filter((r) => r.pipeline === props.name);
  const first = mine[0];
  const stop = autostartStop(props.data, props.project);
  const toggle = () => setOpen(!open);
  return (
    <>
      <div class="pl-runs" id="pl-bars">
        <button type="button" id="pl-runs-with" aria-expanded={open} onClick={toggle}>
          <span class="k">Runs with</span>
          <span class="v">
            <EngineIcon engine={first?.engine ?? "claude"} />
            {first?.engine ?? "claude"}
            <small>
              {choiceWords(engineDefault(lead, first?.engine ?? "claude")) ??
                "model not known yet: the engine lists its models once it is signed in"}
            </small>
          </span>
          <span class="h">
            {first === undefined
              ? "No rule starts it: a run you start uses claude"
              : first.defaultEngine
                ? "The rule names no engine: claude"
                : `As rule ${first.index + 1} says`}
          </span>
        </button>
        <button type="button" id="pl-takes" aria-expanded={open} onClick={toggle}>
          <span class="k">Takes a task</span>
          <span class="v">
            {first ? mine.map((r) => r.words).join("; or ") : "none on its own"}
          </span>
          <span class="h">
            {serve.problem
              ? "The rules do not read"
              : stop && first
                ? stop
                : first
                  ? `${ordinal(first.index + 1)} of ${takes.rules.length} ${takes.rules.length === 1 ? "rule" : "rules"}, the first that fits takes it`
                  : takes.leftover}
          </span>
        </button>
      </div>
      {open ? (
        <div class="pl-rules" id="pl-rules">
          <h3>Which pipeline takes a task · the first that fits</h3>
          {serve.problem ? <p class="ws-bad pl-small">{serve.problem}</p> : null}
          {stop ? <p class="pl-banner">{stop}</p> : null}
          {takes.rules.length === 0 ? <p class="ws-faint pl-small">No rule.</p> : null}
          {takes.rules.map((r) => (
            <div key={r.index} class={`pl-rule${r.pipeline === props.name ? " me" : ""}`}>
              <i>{r.index + 1}</i>
              <b>{r.pipeline}</b>
              <span>
                <EngineIcon engine={r.engine} size={12} /> {r.engine}
                {r.defaultEngine ? " (the rule names none)" : ""} · takes {r.words}
              </span>
            </div>
          ))}
          <p class="ws-faint pl-small">{takes.leftover}</p>
          <p class="pl-note">
            These are the <span class="mono">serve.start</span> rules of the project's config
            {takes.implicit ? " (none is written: this is what the node does without them)" : ""}.
            Change them in the config for now: the engine of a rule counts only once committed.
            Changing them here comes in the next stage.
          </p>
        </div>
      ) : null}
    </>
  );
}
