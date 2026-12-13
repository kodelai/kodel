/** @jsxImportSource preact */
/**
 * Where a new pipeline starts from (`docs/pipelines.md`, "The window"), shown only while it is new: the four
 * templates (Plan first is the base, the others say how they differ) and, folded, the other ways: designed by the
 * agent, an empty one, a copy of one of the project's. Each start keeps its own draft, so going back to one keeps the
 * changes made to it.
 */
import type { PipelineListView, PipelineSummaryView } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { askToDesign, emptyPipeline, TEMPLATES } from "./pipelines-model";
import { AskAgent, type Data, facts, Strip } from "./pipelines-shared";

/** The start a draft of a new pipeline came from: a template's name, `empty`, or `copy:<pipeline>`. */
export type Start = string;

/** The text a start begins with, when it needs no reading from the node. */
export function startText(start: Start, name: string): string | undefined {
  if (start === "empty") return emptyPipeline(name);
  return TEMPLATES.find((t) => t.name === start)?.yaml;
}

export function Starts(props: {
  project: string;
  data: Data;
  list: PipelineListView | undefined;
  pick: Start;
  /** `yaml` for a start whose text was read from the node (a copy). */
  onPick: (start: Start, yaml?: string) => void;
}) {
  const [more, setMore] = useState(props.pick === "empty" || props.pick.startsWith("copy:"));
  const chosen = TEMPLATES.find((t) => t.name === props.pick);
  return (
    <div class="pl-starts" id="pl-starts">
      <p class="pl-lead">
        <b>A pipeline is how an agent works a task in this project.</b>
      </p>
      <p class="ws-faint pl-intro">
        The agent does the work, kodel checks every step itself, and you decide where you choose to.
        Pick a start, then change any step below.
      </p>
      <div class="pl-tpls4">
        {TEMPLATES.map((t) => (
          <button
            key={t.name}
            type="button"
            class="pl-tpl"
            data-template={t.name}
            aria-pressed={t.name === props.pick}
            onClick={() => props.onPick(t.name)}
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
      {chosen && !chosen.skill ? (
        <p class="ws-faint pl-small">
          The check of Implement is an example (<span class="mono">bun test</span>): replace it with
          your project's. Pull request and CI need a code host (GitHub) connected to the project.
        </p>
      ) : null}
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
              The agent reads the project (its language, its tests, its CI) and proposes a pipeline.
              It waits for you in Pipelines, as a diagram and a diff, until you accept it.
            </p>
            <AskAgent
              id="pl-design"
              project={props.project}
              data={props.data}
              placeholder="Anything it should know: “a Python service; the e2e tests are slow; I want to look at every plan”…"
              hint={`Starts a session of the agent in ${props.project}.`}
              prompt={askToDesign}
            />
          </div>
          <div class="pl-tpls">
            <button
              type="button"
              class="pl-tpl"
              id="pl-empty"
              aria-pressed={props.pick === "empty"}
              onClick={() => props.onPick("empty")}
            >
              <span class="pl-tname">Empty pipeline</span>
              <span class="pl-tdesc ws-faint">
                One step: write the rest yourself, in the form or as YAML.
              </span>
            </button>
            {(props.list?.pipelines ?? []).map((p) => (
              <CopyCard
                key={p.name}
                project={props.project}
                summary={p}
                picked={props.pick === `copy:${p.name}`}
                onCopy={(yaml) => props.onPick(`copy:${p.name}`, yaml)}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CopyCard(props: {
  project: string;
  summary: PipelineSummaryView;
  picked: boolean;
  onCopy: (yaml: string) => void;
}) {
  const api = useClient();
  const p = props.summary;
  return (
    <button
      type="button"
      class="pl-tpl"
      data-copy={p.name}
      aria-pressed={props.picked}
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
