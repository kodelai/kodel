/** @jsxImportSource preact */
/** The list of the pipelines of the node's projects (`docs/pipelines.md`, "The window"). */
import { ApiError, type PipelineListView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { placeText } from "./pipelines-model";
import {
  type Data,
  facts,
  messageOf,
  plural,
  projectsOf,
  proposalsWaiting,
  Strip,
} from "./pipelines-shared";
import { type ProjectFilter, pipelineHash, proposalHash } from "./workspace-model";

// ── the list ─────────────────────────────────────────────────────────────────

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
          {projects.map((project) => {
            const list = lists.get(project);
            return (
              <ProjectPipelines
                key={project}
                project={project}
                list={list}
                caption={projects.length > 1}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ProjectPipelines(props: {
  project: string;
  list: PipelineListView | string | undefined;
  caption: boolean;
}) {
  const { project, list } = props;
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
      <h2 class="pl-h">
        {props.caption ? project : "In this project"}{" "}
        <span class="ws-faint">{list.pipelines.length}</span>
      </h2>
      {empty ? (
        <div class="pl-none">
          <p class="ws-faint">
            No pipeline yet. A run needs one: start from a template, or let the agent design one.
          </p>
          <a class="ws-btn" href={`#/pipeline-new/${encodeURIComponent(project)}`}>
            + New pipeline
          </a>
        </div>
      ) : null}
      {list.pipelines.map((p) => (
        <a key={p.name} class="pl-card" href={pipelineHash(project, p.name)} data-pipeline={p.name}>
          <div class="pl-ctop">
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
        </a>
      ))}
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
