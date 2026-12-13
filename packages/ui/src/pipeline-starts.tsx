/** @jsxImportSource preact */
/**
 * How a new pipeline starts (`docs/pipelines.md`, "The window"), a step of its own before the pipeline's screen: one of
 * four ways (from a template, with the agent, from scratch, a skill), then, from a template, which one. The pipeline's
 * screen opens on the choice; the agent's way is a message to the agent, whose proposal waits in Pipelines.
 */
import type { PipelineSpecView } from "@kodel-ai/node-client";
import { stepOrder } from "./pipeline-diagram";
import { askToDesign, emptyPipeline, roleOf, TEMPLATES } from "./pipelines-model";
import { AskAgent, type Data, useTemplateSpecs } from "./pipelines-shared";

/** The start a draft of a new pipeline came from: a template's name (`skill` among them) or `empty`. */
export type Start = string;

/** The text a start begins with. */
export function startText(start: Start, name: string): string | undefined {
  if (start === "empty") return emptyPipeline(name);
  return TEMPLATES.find((t) => t.name === start)?.yaml;
}

/** The words a start is named by in the head of the pipeline's screen. */
export function startTitle(start: Start): string {
  if (start === "empty") return "From scratch";
  return TEMPLATES.find((t) => t.name === start)?.title ?? start;
}

const hashOf = (project: string, rest?: string) =>
  `#/pipeline-new/${encodeURIComponent(project)}${rest === undefined ? "" : `/${rest}`}`;

/** Where the choice of a start goes back to: the templates for a template, else the four ways. */
export function chooserHash(project: string, start: Start): string {
  const t = TEMPLATES.find((x) => x.name === start);
  return t && !t.skill ? hashOf(project, "template") : hashOf(project);
}

const WAYS: { id: string; title: string; text: string }[] = [
  {
    id: "template",
    title: "From a template",
    text: "Start from a pipeline kodel ships: a plan you approve, then the change, its checks and its pull request. Change any step after.",
  },
  {
    id: "agent",
    title: "With the agent",
    text: "Describe the project and how you want to work; the agent reads the code and proposes a pipeline for you to accept.",
  },
  {
    id: "empty",
    title: "From scratch",
    text: "One step, and you add the rest yourself, on the diagram or as YAML.",
  },
  {
    id: "skill",
    title: "A skill",
    text: "One instruction instead of steps: the agent works the task by your text, and you see the result at the end.",
  },
];

interface Where {
  project: string;
  projects: string[];
  onProject: (p: string) => void;
}

/** The four ways a new pipeline starts. */
export function NewChooser(props: Where) {
  return (
    <div class="ws-view pl-place" id="ws-pipeline-new">
      <Head title="New pipeline" {...props} />
      <div class="pl-scroll">
        <div class="pl-col pl-choose">
          <p class="pl-lead">
            <b>A pipeline is how an agent works a task in this project.</b>
          </p>
          <p class="ws-faint pl-intro">
            The agent does the work, kodel checks every step itself, and you decide where you choose
            to. How do you want to start?
          </p>
          <div class="pl-ways4">
            {WAYS.map((w) => (
              <a key={w.id} class="pl-way" data-way={w.id} href={hashOf(props.project, w.id)}>
                <b>{w.title}</b>
                <span>{w.text}</span>
              </a>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The templates kodel ships, as big cards: what each does, and its steps in a line. */
export function TemplateChooser(props: Where) {
  const specs = useTemplateSpecs(props.project);
  return (
    <div class="ws-view pl-place" id="ws-pipeline-new">
      <Head title="New pipeline · from a template" back={hashOf(props.project)} {...props} />
      <div class="pl-scroll">
        <div class="pl-col pl-choose">
          <p class="ws-faint pl-intro">
            Plan first is the base; the others say how they differ. You change any step once it is
            open.
          </p>
          <div class="pl-tplbig">
            {TEMPLATES.filter((t) => !t.skill).map((t) => (
              <a
                key={t.name}
                class="pl-way"
                data-template={t.name}
                href={hashOf(props.project, t.name)}
              >
                <b>
                  {t.title}
                  {t.recommended ? <span class="pl-base">recommended</span> : null}
                </b>
                <span>{t.note}</span>
                <Mini spec={specs.get(t.name)} />
              </a>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A template's steps in a line, coloured by who does each. */
function Mini(props: { spec: PipelineSpecView | undefined }) {
  if (props.spec === undefined) return <span class="pl-mini" />;
  return (
    <span class="pl-mini" aria-hidden="true">
      {stepOrder(props.spec).map(({ node }) => (
        <i key={node.slug} class={`r-${roleOf(node.kind)}`}>
          {node.name ?? node.slug}
        </i>
      ))}
    </span>
  );
}

/** The agent designs the pipeline: what happens, and the message to it at the bottom, as on the manager's screens. */
export function DesignWithAgent(props: Where & { data: Data }) {
  return (
    <div class="ws-view pl-place" id="ws-pipeline-new">
      <Head title="New pipeline · with the agent" back={hashOf(props.project)} {...props} />
      <div class="pl-scroll">
        <div class="pl-col pl-choose">
          <p class="pl-lead">
            <b>Tell the agent about the project and how you want to work.</b>
          </p>
          <p class="ws-faint pl-intro">
            It reads the code (its language, its tests, its CI) and proposes a pipeline. The
            proposal waits for you in Pipelines, as a diagram and a diff: nothing is created until
            you accept it.
          </p>
          <p class="ws-faint pl-small">
            For example: “a Python service; the e2e tests are slow; I want to look at every plan”.
          </p>
        </div>
      </div>
      <div class="ws-composer tf-dock pl-dock">
        <div class="ws-comp">
          <AskAgent
            id="pl-design"
            project={props.project}
            data={props.data}
            placeholder="Describe the project and how you want to work…"
            hint={`Starts a session of the agent in ${props.project}.`}
            prompt={askToDesign}
          />
        </div>
      </div>
    </div>
  );
}

function Head(props: Where & { title: string; back?: string }) {
  return (
    <header class="ws-head" data-tauri-drag-region>
      {props.back ? (
        <a class="ws-btn pl-hbtn" href={props.back} aria-label="Back">
          ‹
        </a>
      ) : null}
      <h1>{props.title}</h1>
      {props.projects.length > 1 ? (
        <select
          class="pl-select"
          aria-label="Project"
          value={props.project}
          onChange={(e) => props.onProject((e.target as HTMLSelectElement).value)}
        >
          {props.projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      ) : (
        <span class="ws-faint">{props.project}</span>
      )}
    </header>
  );
}
