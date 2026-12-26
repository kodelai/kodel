/** @jsxImportSource preact */
/**
 * The first card of a run's feed (TASK-8K3T): how its workspace was prepared, stage by stage with their times, the
 * log of its commands on demand, and the advice to build an image of one's own when the commands before the clone
 * took long. Open while it prepares or when it failed; one line once it is ready.
 */
import type { WorkspaceItemView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  prepTotal,
  slowBeforeClone,
  spanText,
  stageLine,
  workspaceOfRun,
} from "./workspace-setups-model";

export function WorkspacePrepCard(props: { project: string; runId: string }) {
  const api = useClient();
  const [workspace, setWorkspace] = useState<WorkspaceItemView | undefined>(undefined);
  const [open, setOpen] = useState<boolean | undefined>(undefined);
  const [log, setLog] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const read = () =>
      api.workspaces(props.project).then(
        (list) => live && setWorkspace(workspaceOfRun(list, props.runId)),
        () => undefined,
      );
    void read();
    // While it prepares, the node is asked again every two seconds.
    const timer = setInterval(() => {
      if (workspace?.status === "preparing") void read();
    }, 2_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [props.project, props.runId, workspace?.status]);
  if (workspace === undefined || (workspace.setup ?? []).length === 0) return null;
  const stages = workspace.setup ?? [];
  const failed = workspace.status === "failed";
  const shown = open ?? (workspace.status === "preparing" || failed);
  const total = prepTotal(stages);
  const slow = slowBeforeClone(stages);
  return (
    <section
      class={`tf-card${failed ? " failed" : workspace.status === "preparing" ? " running" : ""}${shown ? " open" : ""}`}
      id="tf-workspace"
    >
      <button type="button" class="tf-ch" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <span class="tf-chev">▶</span>
        <span
          class={`tf-st ${failed ? "rejected" : workspace.status === "preparing" ? "running" : "approved"}`}
        >
          {failed ? "✕" : workspace.status === "preparing" ? "●" : "✓"}
        </span>
        <span class="tf-name">Workspace</span>
        <span class="tf-holder">
          {workspace.template === undefined ? "no setup" : `setup ${workspace.template}`}
          {workspace.setup_mode === undefined ? "" : ` · ${workspace.setup_mode}`}
        </span>
        <span class="tf-meta">{total === undefined ? null : <span>{spanText(total)}</span>}</span>
      </button>
      {shown ? (
        <div class="tf-cb">
          <ol class="ws-setup-stages">
            {stages.map((s, i) => {
              const line = stageLine(s);
              return (
                <li key={`${i}-${s.stage}`} class={line.state}>
                  <b>{line.mark}</b>
                  <span>{line.text}</span>
                  <span class="ws-faint">{line.span ?? ""}</span>
                </li>
              );
            })}
          </ol>
          {failed && workspace.error_message !== undefined ? (
            <pre class="ws-setup-log ws-bad">{workspace.error_message}</pre>
          ) : null}
          {log !== undefined ? (
            <pre class="ws-setup-log">{log === "" ? "Nothing was written." : log}</pre>
          ) : null}
          {slow !== undefined ? (
            <p class="ws-src-notice t-wait">
              <span>
                “Before the clone” took {spanText(slow)} of this start, as in every new workspace.
                If it rarely changes, build it into an image of your own: Settings › Workspaces.
              </span>
            </p>
          ) : null}
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn quiet"
              onClick={() =>
                void api
                  .workspaceSetupLog(props.project, workspace.id)
                  .then(setLog, (e: unknown) => setLog(e instanceof Error ? e.message : String(e)))
              }
            >
              Whole log
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
