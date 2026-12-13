/** @jsxImportSource preact */
/**
 * What the screens of the pipelines share (`docs/pipelines.md`, "The window"): the projects a list covers, the step's
 * window event, the strip of a card, a message to the agent and a text field the person edits.
 */

import type {
  Me,
  PipelineSpecView,
  PipelineSummaryView,
  ServeStartRule,
  WorkerEngine,
} from "@kodel-ai/node-client";
import type { ModelChoice } from "@kodel-ai/pipeline-core";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { useDraft } from "./draft";
import type { NodeData } from "./node-data";
import { defaultChoice, TEMPLATES } from "./pipelines-model";
import { PLAIN_TEXT } from "./prompt";
import { type ProjectFilter, stepWinId, workerHash } from "./workspace-model";

export type Data = NodeData & { me: Me };

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A step's window opens on the right: the workspace listens for it, as for a file's. */
export const STEP_WINDOW_EVENT = "kodel:step-window";
export interface StepWindowDetail {
  project: string;
  id: string;
}
export function openStepWindow(project: string, pipeline: string, slug: string) {
  window.dispatchEvent(
    new CustomEvent<StepWindowDetail>(STEP_WINDOW_EVENT, {
      detail: { project, id: stepWinId(pipeline, slug) },
    }),
  );
}

/** The projects a list of pipelines covers: the one the filter names, else every one the node serves. */
export function projectsOf(data: Data, filter: ProjectFilter): string[] {
  if (!filter.all) return [filter.project];
  return data.projects.filter((p) => p.state === "active" || p.state === "idle").map((p) => p.id);
}

/** How many proposals of pipelines wait in the projects the filter shows. */
export function proposalsWaiting(data: NodeData, filter: ProjectFilter): number {
  let n = 0;
  for (const [project, runs] of data.runs) {
    if (filter.all || filter.project === project) n += runs.proposals;
  }
  return n;
}

// ── the strip of a card ──────────────────────────────────────────────────────

export function Strip(props: { strip: PipelineSummaryView["strip"] }) {
  return (
    <span class="pl-strip" aria-hidden="true">
      {props.strip.map((s, i) =>
        Array.isArray(s) ? (
          <span class="pl-sfork" key={i}>
            <i class={`k-${s[0]}`} />
            <i class={`k-${s[1]}`} />
          </span>
        ) : (
          <i key={i} class={`k-${s}`} />
        ),
      )}
    </span>
  );
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function facts(p: { steps: number; gates: number; forks: number }): string {
  return [
    plural(p.steps, "step"),
    plural(p.gates, "gate"),
    ...(p.forks > 0 ? [plural(p.forks, "fork")] : []),
  ].join(" · ");
}

/** A message that starts a session of the agent in the project, with the words of the person. */
export function AskAgent(props: {
  project: string;
  data: Data;
  placeholder: string;
  hint: string;
  prompt: (words: string) => string;
  id?: string;
}) {
  const api = useClient();
  const [text, setText] = useDraft(
    `pipeline-ask.${props.project}.${props.id ?? props.placeholder}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const words = text.trim();
    if (words === "" || busy) return;
    setBusy(true);
    try {
      const answer = await api.startWorker(
        { text: props.prompt(words), request_id: `pl-${Date.now()}` },
        props.project,
      );
      if ("worker" in answer) {
        props.data.refreshWorkers(props.project);
        props.data.notify("The agent is on it: its proposal will wait for you here.", true);
        setText("");
        location.hash = workerHash(props.project, answer.worker.wid);
      } else {
        props.data.notify(
          "The engine settings differ from the commit: start the session from the board to confirm them.",
          false,
        );
      }
    } catch (e) {
      props.data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="ws-cbox tf-cbox" id={props.id}>
      <textarea
        rows={1}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={text}
        {...PLAIN_TEXT}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div class="ws-cbar">
        <span class="ws-hint">{props.hint}</span>
        <button
          type="button"
          class="ws-send"
          aria-label="Send"
          disabled={busy || text.trim() === ""}
          onClick={() => void send()}
        >
          ↑
        </button>
      </div>
    </div>
  );
}

/** A text the person edits, sent as an edit when they leave it (or press ⌘↩). */
export function Field(props: {
  value: string;
  onCommit: (value: string) => void;
  mono?: boolean;
  line?: boolean;
  id?: string;
  placeholder?: string;
  list?: string;
}) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  const commit = () => {
    if (text !== props.value) props.onCommit(text);
  };
  if (props.line) {
    return (
      <input
        class="ws-ap-input pl-line"
        id={props.id}
        value={text}
        placeholder={props.placeholder}
        list={props.list}
        {...PLAIN_TEXT}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    );
  }
  return (
    <textarea
      class={`pl-ta${props.mono ? " mono" : ""}`}
      id={props.id}
      rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
      value={text}
      placeholder={props.placeholder}
      {...PLAIN_TEXT}
      onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
      }}
    />
  );
}

/**
 * What the node starts in a project on its own (`serve.start`, `docs/serve.md`): the rules as the project's settings
 * keep them, read once per project and screen. `undefined` while it reads; a string when it cannot.
 */
export function useServe(
  project: string,
): { start?: ServeStartRule[]; problem?: string } | string | undefined {
  const api = useClient();
  const [serve, setServe] = useState<
    { start?: ServeStartRule[]; problem?: string } | string | undefined
  >();
  useEffect(() => {
    if (project === "") return;
    let live = true;
    setServe(undefined);
    api.projectSettings(project).then(
      (v) => live && setServe(v.settings.serve ?? {}),
      (e) => live && setServe(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [project]);
  return serve;
}

/** Why the node starts nothing in a project now (its autostart off, a queue paused), in kodel's words. */
export function autostartStop(data: NodeData, project: string): string | undefined {
  const why = data.projects.find((p) => p.id === project)?.autostart?.why?.trim();
  if (why === undefined || why === "") return undefined;
  const sentence = `${why.charAt(0).toUpperCase()}${why.slice(1)}`;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

const templateSpecs = new Map<string, PipelineSpecView>();

/** The steps of each template, as the engine of the project's node reads them: for the previews of the templates. */
export function useTemplateSpecs(project: string): Map<string, PipelineSpecView> {
  const api = useClient();
  const [specs, setSpecs] = useState(() => new Map(templateSpecs));
  useEffect(() => {
    if (project === "") return;
    let live = true;
    for (const t of TEMPLATES) {
      if (templateSpecs.has(t.name)) continue;
      api.checkPipeline(t.yaml, undefined, undefined, project).then(
        (c) => {
          if (c.spec === undefined) return;
          templateSpecs.set(t.name, c.spec);
          if (live) setSpecs(new Map(templateSpecs));
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [project]);
  return specs;
}

/**
 * The agent that leads the runs of a pipeline, as the node starts it now: the engine of the project's rule that names
 * the pipeline (claude without one), and that engine's default model and reasoning as the engine listed them.
 */
export interface Lead {
  engine: string;
  model?: ModelChoice;
  effort?: string;
  /** Every engine of the project, for the choices of a step and a reviewer. */
  engines: WorkerEngine[];
}

export function useLead(project: string, pipeline: string | undefined): Lead | undefined {
  const api = useClient();
  const serve = useServe(project);
  const [engines, setEngines] = useState<WorkerEngine[] | undefined>();
  useEffect(() => {
    if (project === "") return;
    let live = true;
    api.workerEngines(project).then(
      (list) => live && setEngines(list),
      () => live && setEngines([]),
    );
    return () => {
      live = false;
    };
  }, [project]);
  if (engines === undefined || serve === undefined) return undefined;
  const rule =
    typeof serve === "object" && pipeline !== undefined
      ? serve.start?.find((r) => r.pipeline === pipeline)
      : undefined;
  const engine = rule?.engine ?? "claude";
  return { engine, engines, ...defaultChoice(engines.find((e) => e.name === engine)?.models) };
}

/** The model and reasoning an engine of the project runs with by default, as `Lead` says them. */
export function engineDefault(
  lead: Lead | undefined,
  engine: string,
): { model?: ModelChoice; effort?: string } {
  return defaultChoice(lead?.engines.find((e) => e.name === engine)?.models);
}
