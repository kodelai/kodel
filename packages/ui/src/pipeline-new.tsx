/** @jsxImportSource preact */
/**
 * A new pipeline (`docs/pipelines.md`, "The window"), a few steps that each ask one thing: where it starts from (Plan
 * first is the base; Just a skill is one step with the person's own text), which agent leads its runs, and its name.
 * The other ways (designed by the agent, an empty one, a copy) are folded under it.
 */
import type { PipelineListView, PipelineSummaryView, WorkerEngine } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { EngineIcon, engineName } from "./icons";
import { Diagram } from "./pipeline-diagram";
import {
  changeDraft,
  draftChanged,
  dropDraft,
  selectStep,
  sessionOf,
  startDraft,
  usePipelineSession,
} from "./pipeline-session";
import {
  askToDesign,
  defaultChoice,
  emptyPipeline,
  failureWayOf,
  newSlug,
  PIPELINE_NAME,
  renamed,
  TEMPLATES,
} from "./pipelines-model";
import {
  AskAgent,
  type Data,
  facts,
  openStepWindow,
  projectsOf,
  Strip,
  useLead,
  useTemplateSpecs,
} from "./pipelines-shared";
import { PLAIN_TEXT } from "./prompt";
import { type ProjectFilter, pipelineHash } from "./workspace-model";

/**
 * The draft of the diagram while the new pipeline has no name yet: kept under a name no pipeline can take, so the
 * window of a step opens on it like on any draft. Its `baseText` is the template it started from.
 */
export const NEW_DRAFT = "+new";

export function NewPipelineScreen(props: {
  project?: string;
  template?: string;
  data: Data;
  filter: ProjectFilter;
}) {
  const api = useClient();
  const { data } = props;
  const projects = projectsOf(data, props.filter);
  const [project, setProject] = useState(props.project ?? data.project ?? projects[0] ?? "");
  const [list, setList] = useState<PipelineListView | undefined>();
  const [pick, setPick] = useState(
    TEMPLATES.find((t) => t.name === props.template)?.name ?? TEMPLATES[0]?.name ?? "",
  );
  const [skill, setSkill] = useState("");
  const [name, setName] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  const specs = useTemplateSpecs(project);
  const lead = useLead(project, undefined);
  useEffect(() => {
    if (project === "") return;
    let live = true;
    setList(undefined);
    api.pipelines(project).then(
      (v) => live && setList(v),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project]);
  const taken = new Set(list?.pipelines.map((p) => p.name) ?? []);
  // A new pipeline not saved yet is a draft of the page under its name: a template never starts over it.
  const drafted = (n: string) => sessionOf(project, n).draft !== undefined;
  const free = (base: string) => {
    let final = base;
    for (let n = 2; taken.has(final) || drafted(final); n++) final = `${base}-${n}`;
    return final;
  };
  const chosen = TEMPLATES.find((t) => t.name === pick) ?? TEMPLATES[0];
  const named = name ?? free(chosen?.name ?? "pipeline");
  const problem =
    named === ""
      ? "Give it a name."
      : !PIPELINE_NAME.test(named)
        ? "Lowercase letters, digits and dashes: it is also the file's name."
        : taken.has(named)
          ? `There is a pipeline named ${named} already.`
          : drafted(named)
            ? `There is a draft named ${named} not saved yet: open it, or pick another name.`
            : undefined;
  const draftOpen = problem !== undefined && PIPELINE_NAME.test(named) && !taken.has(named);
  const begin = (yaml: string, final: string, skillText?: string) => {
    const text = renamed(yaml, final);
    startDraft(project, final, { text });
    const edits =
      skillText === undefined || skillText.trim() === ""
        ? undefined
        : [
            {
              op: "set" as const,
              path: ["nodes", 0, "prompt"],
              value: `Task: {{task}}\n\n${skillText.trim()}\n`,
            },
          ];
    void changeDraft(api, project, final, text, edits);
    location.hash = pipelineHash(project, final);
  };
  const s = usePipelineSession(project, NEW_DRAFT);
  // The diagram starts from the chosen template; a draft of the same template (a step changed, the page read again)
  // is kept, another template starts it over.
  const restart = () => {
    if (chosen === undefined || chosen.skill) return;
    startDraft(project, NEW_DRAFT, { text: chosen.yaml, baseText: chosen.yaml });
    void changeDraft(api, project, NEW_DRAFT, chosen.yaml);
  };
  useEffect(() => {
    if (project === "" || chosen === undefined || chosen.skill) return;
    if (s.draft?.baseText === chosen.yaml) {
      if (s.check === undefined && s.checking !== true) {
        void changeDraft(api, project, NEW_DRAFT, s.draft.text);
      }
      return;
    }
    restart();
  }, [project, pick]);
  const ours = s.draft !== undefined && s.draft.baseText === chosen?.yaml;
  const spec = (ours ? s.spec : undefined) ?? (chosen ? specs.get(chosen.name) : undefined);
  const changed = ours && draftChanged(s);
  const problems = ours && s.check && !s.check.ok ? s.check.issues : [];
  const select = (slug: string) => {
    selectStep(project, NEW_DRAFT, slug);
    openStepWindow(project, NEW_DRAFT, slug);
  };
  const add = (after: string, kind: string) => {
    const text = s.draft?.text;
    if (text === undefined || spec === undefined) return;
    const slug = newSlug(kind, new Set(spec.nodes.map((n) => n.slug)));
    const back = failureWayOf(spec, after, slug, kind);
    void changeDraft(api, project, NEW_DRAFT, text, [
      { op: "add_step", after, slug, kind },
      ...(back ? [back] : []),
    ]).then(() => select(slug));
  };
  const create = () => {
    if (chosen === undefined) return;
    if (chosen.skill) {
      begin(chosen.yaml, named, skill);
      return;
    }
    begin(ours && s.draft ? s.draft.text : chosen.yaml, named);
    dropDraft(project, NEW_DRAFT);
  };
  return (
    <div class="ws-view pl-place" id="ws-pipeline-new">
      <header class="ws-head" data-tauri-drag-region>
        <h1>New pipeline</h1>
        {projects.length > 1 ? (
          <select
            class="pl-select"
            aria-label="Project"
            value={project}
            onChange={(e) => setProject((e.target as HTMLSelectElement).value)}
          >
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        ) : (
          <span class="ws-faint">{project} · not saved</span>
        )}
      </header>
      <div class="pl-scroll">
        <div class="pl-col pl-newcol">
          <p class="pl-lead">
            <b>A pipeline is how an agent works a task in this project.</b>
          </p>
          <p class="ws-faint pl-intro">
            The agent does the work, kodel checks every step itself, and you decide where you choose
            to. Pick a start; you change any step later.
          </p>

          <h2 class="pl-h2">1 · Start from</h2>
          <div class="pl-tpls4">
            {TEMPLATES.map((t) => (
              <button
                key={t.name}
                type="button"
                class="pl-tpl"
                data-template={t.name}
                aria-pressed={t.name === pick}
                onClick={() => setPick(t.name)}
              >
                <span class="pl-tname">
                  {t.title}
                  {t.recommended ? <span class="pl-base">recommended</span> : null}
                </span>
                <span class="pl-tdesc ws-faint">{t.text}</span>
              </button>
            ))}
          </div>
          {chosen ? <p class="pl-note">{chosen.note}</p> : null}
          {chosen?.skill ? (
            <div class="pl-skill">
              <label class="pl-flabel" for="pl-skill-text">
                Skill text
              </label>
              <textarea
                id="pl-skill-text"
                class="pl-ta"
                rows={9}
                placeholder="How the agent works a task here: what to read first, how to test, what to never touch…"
                value={skill}
                {...PLAIN_TEXT}
                onInput={(e) => setSkill((e.target as HTMLTextAreaElement).value)}
              />
              <p class="ws-faint pl-small">
                It becomes the prompt of the one step, after the task. A text that looks like a
                secret (a key, a token) is refused when you save.
              </p>
            </div>
          ) : spec ? (
            <div class="pl-newdia" id="pl-new-diagram">
              <p class="ws-faint pl-small pl-newhelp">
                Click a step to see what it does and change it; + between steps adds one.
                {changed ? (
                  <>
                    {" "}
                    <b>{chosen?.title} with your changes</b> ·{" "}
                    <button
                      type="button"
                      class="pl-link pl-linkbtn"
                      id="pl-new-reset"
                      onClick={restart}
                    >
                      Reset to the template
                    </button>
                  </>
                ) : null}
              </p>
              <Diagram
                spec={spec}
                lead={lead}
                selected={ours ? s.selected : undefined}
                onSelect={ours ? select : undefined}
                {...(ours ? { onAdd: add } : {})}
              />
              {problems.length > 0 ? (
                <p class="ws-bad pl-small" id="pl-new-problems">
                  {problems[0]?.message}
                  {problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""}
                </p>
              ) : null}
            </div>
          ) : (
            <p class="ws-faint pl-small">Reading the template…</p>
          )}
          {chosen && !chosen.skill ? (
            <p class="ws-faint pl-small">
              The check of Implement is an example (<span class="mono">bun test</span>): replace it
              with your project's. Pull request and CI need a code host (GitHub) connected to the
              project.
            </p>
          ) : null}

          <h2 class="pl-h2">2 · Lead agent</h2>
          <LeadAgent project={project} />

          <h2 class="pl-h2">3 · Name</h2>
          <div class="pl-namerow">
            <input
              class="ws-ap-input"
              id="pl-new-name"
              aria-label="Name of the new pipeline"
              value={named}
              {...PLAIN_TEXT}
              onInput={(e) => setName((e.target as HTMLInputElement).value.trim().toLowerCase())}
            />
            {draftOpen ? (
              <a class="ws-btn pl-hbtn" id="pl-new-draft" href={pipelineHash(project, named)}>
                Open the draft
              </a>
            ) : null}
          </div>
          {problem ? <p class="ws-bad pl-nameerr">{problem}</p> : null}

          <div class="pl-cta">
            <button
              type="button"
              class="ws-btn primary"
              id="pl-create"
              disabled={problem !== undefined || chosen === undefined || problems.length > 0}
              title={
                problem ??
                (problems.length > 0 ? "Fix the problem of the diagram first" : undefined)
              }
              onClick={create}
            >
              Create
            </button>
            <span class="ws-faint pl-small">
              Opens it as a draft: nothing is saved until you review and save it.
            </span>
          </div>

          <button
            type="button"
            class="pl-fold"
            id="pl-more-starts"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            {more ? "▾" : "▸"} More ways to start
          </button>
          {more ? (
            <div class="pl-morestarts">
              <div class="pl-design">
                <div class="pl-dtitle">
                  <b>Design it with the agent</b>
                  <span class="ws-faint"> · /kodel-design</span>
                </div>
                <p class="ws-faint">
                  The agent reads the project (its language, its tests, its CI) and proposes a
                  pipeline. It waits for you in Pipelines, as a diagram and a diff, until you accept
                  it.
                </p>
                <AskAgent
                  id="pl-design"
                  project={project}
                  data={data}
                  placeholder="Anything it should know: “a Python service; the e2e tests are slow; I want to look at every plan”…"
                  hint={`Starts a session of the agent in ${project}.`}
                  prompt={askToDesign}
                />
              </div>
              <div class="pl-tpls">
                <button
                  type="button"
                  class="pl-tpl"
                  id="pl-empty"
                  disabled={problem !== undefined}
                  title={problem}
                  onClick={() => begin(emptyPipeline(named), named)}
                >
                  <span class="pl-tname">Empty pipeline</span>
                  <span class="pl-tdesc ws-faint">
                    One step: write the rest yourself, in the form or as YAML.
                  </span>
                </button>
                {(list?.pipelines ?? []).map((p) => (
                  <CopyCard
                    key={p.name}
                    project={project}
                    summary={p}
                    disabled={problem !== undefined}
                    onCopy={(yaml) => begin(yaml, name ?? free(`${p.name}-copy`))}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The state of an engine in words. */
function engineState(e: WorkerEngine): { text: string; ok: boolean } {
  if (e.installed === false) return { text: "not installed on this node", ok: false };
  if (e.signed_in === "no") return { text: "not signed in", ok: false };
  if (e.ready === false) return { text: e.why ?? "not available", ok: false };
  if (e.signed_in === "unknown") return { text: "sign-in not known", ok: true };
  return { text: "ready", ok: true };
}

/**
 * The agent that leads the runs: its engine, model and effort. Nothing here is saved yet: a pipeline keeps its lead
 * agent once that lands in the pipeline's file (C2); until then the project's rules choose the engine.
 */
function LeadAgent(props: { project: string }) {
  const api = useClient();
  const [engines, setEngines] = useState<WorkerEngine[] | string | undefined>();
  const [engine, setEngine] = useState<string | undefined>();
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  useEffect(() => {
    if (props.project === "") return;
    let live = true;
    setEngines(undefined);
    api.workerEngines(props.project).then(
      (list) => {
        if (!live) return;
        setEngines(list);
        setEngine((list.find((e) => e.default) ?? list[0])?.name);
      },
      (e) => live && setEngines(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [props.project]);
  if (engines === undefined) return <p class="ws-faint pl-small">Reading the engines…</p>;
  if (typeof engines === "string") return <p class="ws-bad pl-small">{engines}</p>;
  if (engines.length === 0) {
    return <p class="ws-faint pl-small">This node has no engine to start agents with.</p>;
  }
  const current = engines.find((e) => e.name === engine);
  const models = current?.models ?? [];
  // A concrete model and reasoning, never "the default": the engine's own default is preselected.
  const picked = defaultChoice(models, model === "" ? undefined : model);
  const efforts = picked.model?.efforts ?? [];
  const effortShown =
    effort !== "" && efforts.includes(effort as never) ? effort : (picked.effort ?? "");
  const logins = engines.filter((e) => e.signed_in === "no" && e.login);
  return (
    <div class="pl-lead-agent" id="pl-lead-agent">
      <div class="pl-eng">
        {engines.map((e) => {
          const st = engineState(e);
          return (
            <button
              key={e.name}
              type="button"
              class={st.ok ? undefined : "off"}
              data-engine={e.name}
              aria-pressed={e.name === engine}
              onClick={() => {
                setEngine(e.name);
                setModel("");
                setEffort("");
              }}
            >
              <b>
                <EngineIcon engine={e.name} />
                {engineName(e.name)}
              </b>
              <span>
                {st.text}
                {e.version ? ` · ${e.version}` : ""}
              </span>
            </button>
          );
        })}
      </div>
      <div class="pl-frow">
        <label class="pl-flabel" for="pl-lead-model">
          Model
        </label>
        {models.length > 0 ? (
          <select
            id="pl-lead-model"
            class="pl-select"
            value={picked.model?.id ?? ""}
            onChange={(e) => {
              setModel((e.target as HTMLSelectElement).value);
              setEffort("");
            }}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        ) : (
          <span class="ws-faint pl-small" id="pl-lead-model">
            not known yet: {engineName(current?.name ?? "the engine")} lists its models to the node
            once it is signed in
          </span>
        )}
      </div>
      <div class="pl-frow">
        <label class="pl-flabel" for="pl-lead-effort">
          Reasoning
        </label>
        {efforts.length > 0 ? (
          <select
            id="pl-lead-effort"
            class="pl-select"
            value={effortShown}
            onChange={(e) => setEffort((e.target as HTMLSelectElement).value)}
          >
            {efforts.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        ) : (
          <span class="ws-faint pl-small" id="pl-lead-effort">
            {picked.model ? `${picked.model.label} takes no reasoning level` : "not known yet"}
          </span>
        )}
      </div>
      <p class="pl-note" id="pl-lead-note">
        Not saved yet: a pipeline keeps its lead agent once that lands in kodel. For now its runs
        use the project's rules (claude unless a rule names another engine).
      </p>
      {logins.length > 0 ? (
        <details class="pl-small">
          <summary>How to sign an engine in</summary>
          <p class="ws-faint">
            The window cannot sign an engine in yet. On the node's machine, run:
          </p>
          {logins.map((e) => (
            <p key={e.name} class="mono">
              {e.login}
            </p>
          ))}
        </details>
      ) : null}
    </div>
  );
}

function CopyCard(props: {
  project: string;
  summary: PipelineSummaryView;
  disabled: boolean;
  onCopy: (yaml: string) => void;
}) {
  const api = useClient();
  const p = props.summary;
  return (
    <button
      type="button"
      class="pl-tpl"
      data-copy={p.name}
      disabled={props.disabled}
      onClick={() => void api.pipeline(p.name, props.project).then((v) => props.onCopy(v.yaml))}
    >
      <span class="pl-tname">Copy of {p.name}</span>
      <span class="pl-tdesc ws-faint">A copy of this project's {p.name}.</span>
      <span class="pl-tbot">
        <Strip strip={p.strip} />
      </span>
      <span class="ws-faint pl-cfacts">{facts(p)}</span>
    </button>
  );
}
