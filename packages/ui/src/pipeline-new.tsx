/** @jsxImportSource preact */
/** A new pipeline: from a template, a copy, an empty one or designed by the agent (`docs/pipelines.md`). */
import type { PipelineListView, PipelineSummaryView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { changeDraft, sessionOf, startDraft } from "./pipeline-session";
import { askToDesign, emptyPipeline, PIPELINE_NAME, renamed, TEMPLATES } from "./pipelines-model";

import { AskAgent, type Data, facts, projectsOf, Strip } from "./pipelines-shared";
import { PLAIN_TEXT } from "./prompt";
import { type ProjectFilter, pipelineHash } from "./workspace-model";

// ── a new pipeline ───────────────────────────────────────────────────────────

export function NewPipelineScreen(props: { project?: string; data: Data; filter: ProjectFilter }) {
  const api = useClient();
  const { data } = props;
  const projects = projectsOf(data, props.filter);
  const [project, setProject] = useState(props.project ?? data.project ?? projects[0] ?? "");
  const [list, setList] = useState<PipelineListView | undefined>();
  const [name, setName] = useState("");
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
  const problem =
    name === ""
      ? undefined
      : !PIPELINE_NAME.test(name)
        ? "Lowercase letters, digits and dashes: it is also the file's name."
        : taken.has(name)
          ? `There is a pipeline named ${name} already.`
          : drafted(name)
            ? `There is a draft named ${name} not saved yet: open it, or pick another name.`
            : undefined;
  const draftOpen = problem !== undefined && PIPELINE_NAME.test(name) && !taken.has(name);
  const begin = (yaml: string, suggested: string) => {
    const chosen = name !== "" && problem === undefined ? name : suggested;
    let final = chosen;
    for (let n = 2; taken.has(final) || drafted(final); n++) final = `${chosen}-${n}`;
    const text = renamed(yaml, final);
    startDraft(project, final, { text });
    void changeDraft(api, project, final, text);
    location.hash = `${pipelineHash(project, final)}`;
  };
  const empty = list !== undefined && list.pipelines.length === 0;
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
          <span class="ws-faint">{project}</span>
        )}
      </header>
      <div class="pl-scroll">
        <div class="pl-col narrow">
          {empty ? (
            <div class="pl-empty">
              <div class="pl-eicon">
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <rect x="8" y="3" width="8" height="5" rx="1.5" />
                  <rect x="3" y="16" width="8" height="5" rx="1.5" />
                  <rect x="13" y="16" width="8" height="5" rx="1.5" />
                  <path d="M12 8v4M7 16v-2h10v2" />
                </svg>
              </div>
              <h2>{project} has no pipeline yet</h2>
              <p class="ws-faint">
                A pipeline is the way a task goes in this project: the steps the agent does, the
                checks the engine runs on its work, and where you decide. A run cannot start without
                one.
              </p>
            </div>
          ) : null}
          <div class="pl-design">
            <div class="pl-dtitle">
              <b>Design it with the agent</b>
              <span class="ws-faint"> · /kodel-design</span>
            </div>
            <p class="ws-faint">
              The agent reads the project (its language, its tests, its CI) and proposes a pipeline.
              It waits for you in Pipelines, as a diagram and a diff, until you accept it.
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
          <div class="pl-namerow">
            <span class="ws-faint">Name</span>
            <input
              class="ws-ap-input"
              id="pl-new-name"
              placeholder="taken from the template"
              aria-label="Name of the new pipeline"
              value={name}
              {...PLAIN_TEXT}
              onInput={(e) => setName((e.target as HTMLInputElement).value.trim().toLowerCase())}
            />
            {problem ? <span class="ws-bad pl-nameerr">{problem}</span> : null}
            {draftOpen ? (
              <a class="ws-btn pl-hbtn" id="pl-new-draft" href={pipelineHash(project, name)}>
                Open the draft
              </a>
            ) : null}
          </div>
          <h2 class="pl-h">Or start from a template</h2>
          <div class="pl-tpls">
            {TEMPLATES.map((t) => (
              <button
                key={t.name}
                type="button"
                class="pl-tpl"
                data-template={t.name}
                disabled={problem !== undefined}
                onClick={() => begin(t.yaml, t.name)}
              >
                <span class="pl-tname">{t.title}</span>
                <span class="pl-tdesc ws-faint">{t.text}</span>
              </button>
            ))}
          </div>
          {(list?.pipelines ?? []).length > 0 ? (
            <>
              <h2 class="pl-h">Or copy one of {project}</h2>
              <div class="pl-tpls">
                {(list?.pipelines ?? []).map((p) => (
                  <CopyCard
                    key={p.name}
                    project={project}
                    summary={p}
                    disabled={problem !== undefined}
                    onCopy={(yaml) => begin(yaml, `${p.name}-copy`)}
                  />
                ))}
              </div>
            </>
          ) : null}
          <button
            type="button"
            class="pl-add wide"
            id="pl-empty"
            disabled={problem !== undefined}
            onClick={() => begin(emptyPipeline(name || "pipeline"), name || "pipeline")}
          >
            Empty pipeline <span class="ws-faint">· write it yourself, in the form or as YAML</span>
          </button>
        </div>
      </div>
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
      <span class="pl-tname">{p.name}</span>
      <span class="pl-tdesc ws-faint">A copy of this project's {p.name}.</span>
      <span class="pl-tbot">
        <Strip strip={p.strip} />
      </span>
      <span class="ws-faint pl-cfacts">{facts(p)}</span>
    </button>
  );
}
