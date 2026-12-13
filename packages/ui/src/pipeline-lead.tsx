/** @jsxImportSource preact */
/**
 * The agent that leads the runs of a new pipeline (`docs/pipelines.md`, "The window"): the node's engines, ready or
 * not, with the model and reasoning each would run with. Shown, not kept yet: a pipeline keeps its lead agent once
 * that lands in kodel (C2); until then the project's rules choose the engine.
 */
import type { WorkerEngine } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { EngineIcon, engineName } from "./icons";
import { defaultChoice } from "./pipelines-model";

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
export function LeadAgent(props: { project: string; engine?: string }) {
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
        setEngine(
          (list.find((e) => e.name === props.engine) ?? list.find((e) => e.default) ?? list[0])
            ?.name,
        );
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
        Not kept yet: for now the project's rules choose the engine of its runs.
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
