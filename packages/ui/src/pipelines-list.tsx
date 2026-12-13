/** @jsxImportSource preact */
/**
 * The pipelines of the node's projects (`docs/pipelines.md`, "The window"), in the order the project's rules give
 * them a task (`serve.start`, `docs/serve.md`): the first that fits takes it. A project with no pipeline yet shows
 * what a pipeline is and the starts a new one can take.
 */
import { ApiError, type PipelineListView, type PipelineSummaryView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { EngineIcon } from "./icons";
import { Diagram, Roles } from "./pipeline-diagram";
import { placeText, type TakeRule, TEMPLATES, takesOf } from "./pipelines-model";
import {
  autostartStop,
  type Data,
  facts,
  messageOf,
  plural,
  projectsOf,
  proposalsWaiting,
  Strip,
  useLead,
  useServe,
  useTemplateSpecs,
} from "./pipelines-shared";
import { type ProjectFilter, pipelineHash, proposalHash } from "./workspace-model";

export function PipelinesScreen(props: { data: Data; filter: ProjectFilter }) {
  const api = useClient();
  const { data, filter } = props;
  const projects = projectsOf(data, filter);
  const [lists, setLists] = useState<Map<string, PipelineListView | string>>(new Map());
  const waiting = proposalsWaiting(data, filter);
  const key = projects.join("\u0000");
  useEffect(() => {
    let live = true;
    for (const project of projects) {
      api.pipelines(project).then(
        (view) => live && setLists((old) => new Map(old).set(project, view)),
        (e) =>
          live &&
          setLists((old) =>
            new Map(old).set(
              project,
              e instanceof ApiError && e.status === 404
                ? "This node does not serve pipelines yet: it runs an older kodel."
                : messageOf(e),
            ),
          ),
      );
    }
    return () => {
      live = false;
    };
  }, [key, waiting]);

  const one = projects.length === 1 ? projects[0] : undefined;
  const firstList = one === undefined ? undefined : lists.get(one);
  return (
    <div class="ws-view pl-place" id="ws-pipelines">
      <header class="ws-head" data-tauri-drag-region>
        <h1>Pipelines</h1>
        <span class="ws-faint">
          {one === undefined
            ? "all projects"
            : typeof firstList === "object"
              ? `${one} · ${firstList.place.store === "home" ? "on this machine" : "in the project"}`
              : one}
        </span>
        <span class="ws-sp" />
        <a
          class="ws-btn primary pl-hbtn"
          id="pl-new"
          href={one === undefined ? "#/pipeline-new" : `#/pipeline-new/${encodeURIComponent(one)}`}
        >
          + New pipeline
        </a>
      </header>
      <div class="pl-scroll">
        <div class="pl-col">
          {projects.length === 0 ? <p class="ws-faint">No project is served here.</p> : null}
          {projects.map((project) => (
            <ProjectPipelines
              key={project}
              project={project}
              list={lists.get(project)}
              caption={projects.length > 1}
              data={data}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function ProjectPipelines(props: {
  project: string;
  list: PipelineListView | string | undefined;
  caption: boolean;
  data: Data;
}) {
  const { project, list } = props;
  const serve = useServe(project);
  if (list === undefined) return <p class="ws-faint pl-loading">Reading the pipelines…</p>;
  if (typeof list === "string") {
    return (
      <section class="pl-proj" data-project={project}>
        {props.caption ? <h2 class="pl-h">{project}</h2> : null}
        <p class="ws-bad">{list}</p>
      </section>
    );
  }
  const empty = list.pipelines.length === 0 && list.problems.length === 0;
  return (
    <section class="pl-proj" data-project={project}>
      {list.proposals.length > 0 ? (
        <>
          <h2 class="pl-h">Waiting for you{props.caption ? ` · ${project}` : ""}</h2>
          {list.proposals.map((p) => (
            <a
              key={p.name}
              class="pl-wait"
              href={proposalHash(project, p.name)}
              data-proposal={p.name}
            >
              <span class="tf-st waiting">!</span>
              <span class="pl-wtext">
                <b>{p.name}</b> · {p.kind === "new" ? "new pipeline" : "change"} proposed by the
                agent
                <br />
                <span class="ws-faint">{p.summary}</span>
              </span>
              <span class="ws-btn">Review</span>
            </a>
          ))}
        </>
      ) : null}
      {empty ? (
        <>
          {props.caption ? <h2 class="pl-h">{project}</h2> : null}
          <Onboarding project={project} />
        </>
      ) : (
        <Ordered
          project={project}
          list={list}
          caption={props.caption}
          serve={serve}
          stop={autostartStop(props.data, project)}
        />
      )}
      {list.problems.map((p) => (
        <div key={p.file} class="pl-card bad" data-problem={p.file}>
          <div class="pl-ctop">
            <span class="pl-cname">{p.file.replace(/\.ya?ml$/, "")}</span>
            <span class="pl-badge bad">cannot be read</span>
          </div>
          <p class="pl-cerr">
            <span class="mono">{p.file}</span> {p.message.replace(/^pipeline is invalid: /, "")}. No
            run can start on it until it is fixed.
          </p>
        </div>
      ))}
      <p class="pl-foot ws-faint">
        {placeText(list.place.store)} Folder: <span class="mono">{list.place.folder}</span> ·{" "}
        <a class="pl-link" href={`#/settings/${encodeURIComponent(project)}`}>
          change in the settings
        </a>
      </p>
    </section>
  );
}

/** The pipelines in the order the rules give them a task, then the ones no rule names. */
function Ordered(props: {
  project: string;
  list: PipelineListView;
  caption: boolean;
  serve: ReturnType<typeof useServe>;
  stop: string | undefined;
}) {
  const { project, list, serve } = props;
  const names = list.pipelines.map((p) => p.name);
  const read = typeof serve === "object" ? serve : undefined;
  // Rules that do not read say nothing of who takes a task: the banner says why.
  const takes = read === undefined || read.problem ? undefined : takesOf(read.start, names);
  const rulesOf = new Map<string, TakeRule[]>();
  for (const r of takes?.rules ?? [])
    rulesOf.set(r.pipeline, [...(rulesOf.get(r.pipeline) ?? []), r]);
  const byName = new Map(list.pipelines.map((p) => [p.name, p]));
  const ordered: PipelineSummaryView[] = [];
  for (const r of takes?.rules ?? []) {
    const p = byName.get(r.pipeline);
    if (p && !ordered.includes(p)) ordered.push(p);
  }
  const rest = list.pipelines.filter((p) => !ordered.includes(p));
  return (
    <>
      <h2 class="pl-h">
        {props.caption ? `${project} · ` : ""}Which pipeline takes a task{" "}
        <span class="ws-faint">the first that fits</span>
      </h2>
      {serve === undefined ? <p class="ws-faint pl-small">Reading the rules…</p> : null}
      {typeof serve === "string" ? (
        <p class="ws-bad pl-small" id="pl-rules-error">
          The rules of the project cannot be read: {serve}
        </p>
      ) : null}
      {read?.problem ? (
        <p class="pl-banner bad" id="pl-rules-problem">
          The project's rules do not read: {read.problem}{" "}
          <a class="pl-link" href={`#/settings/${encodeURIComponent(project)}`}>
            Open the settings
          </a>
        </p>
      ) : null}
      {props.stop && (takes?.rules.length ?? 0) > 0 ? (
        <p class="pl-banner" id="pl-autostart-off">
          {props.stop} The rules below wait until the node starts tasks again.{" "}
          <a class="pl-link" href="#/">
            Open the board
          </a>
        </p>
      ) : null}
      {ordered.map((p) => (
        <Card key={p.name} project={project} p={p} rules={rulesOf.get(p.name) ?? []} />
      ))}
      {rest.map((p) => (
        <Card key={p.name} project={project} p={p} rules={[]} unruled={takes !== undefined} />
      ))}
      {takes ? <p class="pl-leftover ws-faint">{takes.leftover}</p> : null}
    </>
  );
}

function Card(props: {
  project: string;
  p: PipelineSummaryView;
  rules: TakeRule[];
  /** The rules were read and none names it. */
  unruled?: boolean;
}) {
  const { p, rules } = props;
  const first = rules[0];
  return (
    <a class="pl-card" href={pipelineHash(props.project, p.name)} data-pipeline={p.name}>
      <div class="pl-ctop">
        {first ? <span class="pl-order">{first.index + 1}</span> : null}
        <span class="pl-cname">{p.name}</span>
        {p.proposal ? <span class="pl-badge wait">proposal</span> : null}
        <span class="ws-sp" />
        <span class="pl-cstats">
          {p.going > 0 ? (
            <span class="pl-going">
              <span class="ws-dot d-run" />
              {plural(p.going, "run")} going
            </span>
          ) : null}
          <span>{p.runs === 0 ? "not run yet" : plural(p.runs, "run")}</span>
        </span>
      </div>
      {p.description ? <p class="pl-cdesc">{p.description}</p> : null}
      <div class="pl-cbot">
        <Strip strip={p.strip} />
        <span class="ws-faint pl-cfacts">{facts(p)}</span>
      </div>
      <div class="pl-ctakes">
        {first ? (
          <>
            <span class="pl-chip eng">
              <EngineIcon engine={first.engine} size={12} />
              {first.engine}
              {first.defaultEngine ? " (the rule names none)" : ""}
            </span>
            <span>takes {rules.map((r) => r.words).join("; or ")}</span>
          </>
        ) : props.unruled ? (
          <span class="ws-faint">takes no task on its own: you start its runs</span>
        ) : null}
      </div>
    </a>
  );
}

/** A project with no pipeline: what one is, and the four starts. */
function Onboarding(props: { project: string }) {
  const specs = useTemplateSpecs(props.project);
  const lead = useLead(props.project, undefined);
  const [pick, setPick] = useState(TEMPLATES[0]?.name ?? "");
  const chosen = TEMPLATES.find((t) => t.name === pick) ?? TEMPLATES[0];
  const spec = chosen ? specs.get(chosen.name) : undefined;
  const newHash = (t: string) => `#/pipeline-new/${encodeURIComponent(props.project)}/${t}`;
  return (
    <div class="pl-onb" id="pl-onboarding">
      <p class="pl-lead">
        <b>A pipeline is how an agent works a task in this project.</b>
      </p>
      <p class="ws-faint pl-intro">
        The agent does the work, kodel checks every step itself, and you decide where you choose to.
        {` ${props.project}`} has none yet: a run needs one. Pick a start; you change any step
        later.
      </p>
      <Roles />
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
      {chosen?.skill ? null : spec ? (
        <Diagram spec={spec} lead={lead} preview />
      ) : (
        <p class="ws-faint pl-small">Reading the template…</p>
      )}
      <div class="pl-cta">
        <a class="ws-btn primary" id="pl-onb-start" href={newHash(pick)}>
          Start from {chosen?.title ?? "it"}
        </a>
        <a class="ws-btn" href={`#/pipeline-new/${encodeURIComponent(props.project)}`}>
          Other ways to start
        </a>
      </div>
    </div>
  );
}
