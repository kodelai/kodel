/** @jsxImportSource preact */
/**
 * Where a new pipeline starts from (`docs/pipelines.md`, "The window"), shown only while it is new: one row of the
 * four templates and Other… (designed by the agent, an empty one, a copy of one of the project's), with one line on
 * the chosen start. Each start keeps its own draft, so going back to one keeps the changes made to it.
 */
import type { PipelineListView } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { askToDesign, emptyPipeline, TEMPLATES } from "./pipelines-model";
import { AskAgent, type Data } from "./pipelines-shared";

/** The start a draft of a new pipeline came from: a template's name, `empty`, or `copy:<pipeline>`. */
export type Start = string;

/** The text a start begins with, when it needs no reading from the node. */
export function startText(start: Start, name: string): string | undefined {
  if (start === "empty") return emptyPipeline(name);
  return TEMPLATES.find((t) => t.name === start)?.yaml;
}

/** The one line said of a start that is not a template. */
function otherNote(start: Start): string | undefined {
  if (start === "empty") return "One step: write the rest yourself.";
  if (start.startsWith("copy:")) return `A copy of ${start.slice(5)}.`;
  return undefined;
}

export function Starts(props: {
  project: string;
  data: Data;
  list: PipelineListView | undefined;
  pick: Start;
  /** `yaml` for a start whose text was read from the node (a copy). */
  onPick: (start: Start, yaml?: string) => void;
  /** The draft of this start differs from where it started. */
  changed: boolean;
  onReset: () => void;
}) {
  const api = useClient();
  const other = TEMPLATES.every((t) => t.name !== props.pick);
  const [more, setMore] = useState(other);
  const note = TEMPLATES.find((t) => t.name === props.pick)?.note ?? otherNote(props.pick);
  return (
    <div class="pl-starts" id="pl-starts">
      <fieldset class="ws-seg pl-startseg" aria-label="Start from">
        {TEMPLATES.map((t) => (
          <button
            key={t.name}
            type="button"
            data-template={t.name}
            aria-pressed={t.name === props.pick}
            onClick={() => {
              setMore(false);
              props.onPick(t.name);
            }}
          >
            {t.title}
          </button>
        ))}
        <button
          type="button"
          id="pl-more-starts"
          aria-pressed={other}
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          Other…
        </button>
      </fieldset>
      <p class="pl-startnote">
        <span>{note}</span>
        {props.changed ? (
          <span class="ws-faint">
            {" "}
            · changed ·{" "}
            <button
              type="button"
              class="pl-link pl-linkbtn"
              id="pl-new-reset"
              onClick={props.onReset}
            >
              Reset
            </button>
          </span>
        ) : null}
      </p>
      {more ? (
        <div class="pl-morestarts" id="pl-other-starts">
          <div class="pl-otherrow">
            <button
              type="button"
              class="pl-chipbtn"
              id="pl-empty"
              aria-pressed={props.pick === "empty"}
              onClick={() => props.onPick("empty")}
            >
              Empty
            </button>
            {(props.list?.pipelines ?? []).map((p) => (
              <button
                key={p.name}
                type="button"
                class="pl-chipbtn"
                data-copy={p.name}
                aria-pressed={props.pick === `copy:${p.name}`}
                onClick={() =>
                  void api
                    .pipeline(p.name, props.project)
                    .then((v) => props.onPick(`copy:${p.name}`, v.yaml))
                }
              >
                Copy of {p.name}
              </button>
            ))}
          </div>
          <AskAgent
            id="pl-design"
            project={props.project}
            data={props.data}
            placeholder="Or describe it, and the agent designs one: “a Python service; the e2e tests are slow”…"
            hint="Starts a session of the agent; its proposal waits for you in Pipelines."
            prompt={askToDesign}
          />
        </div>
      ) : null}
    </div>
  );
}
