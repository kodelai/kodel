/** @jsxImportSource preact */
/**
 * Whether a pipeline of the project has a step that opens the pull request, and the way into adding one (G-27): the
 * plugin's tools go only to a step that names it, so turning GitHub on is not enough for a pull request.
 */
import type { PipelineSummaryView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { draftPullRequestStep } from "./pipeline-session";
import { openStepWindow } from "./pipelines";
import { hasPullRequest } from "./pipelines-model";
import { pipelineHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PullRequestStep(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [pipelines, setPipelines] = useState<PipelineSummaryView[] | undefined>(undefined);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api.pipelines(project).then(
      (l) => live && setPipelines(l.pipelines),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project]);
  if (pipelines === undefined) return null;
  const having = pipelines.filter((p) => hasPullRequest(p.strip));
  if (having.length > 0) {
    return (
      <p class="pp-prstep" id="pp-pr-step">
        {/* One item of the flex row: its gap stays out of the list. */}
        <span>
          In{" "}
          {having.map((p, i) => (
            <span key={p.name}>
              {i > 0 ? ", " : ""}
              <a href={pipelineHash(project, p.name)}>{p.name}</a>
            </span>
          ))}
        </span>
      </p>
    );
  }
  const target = chosen === "" ? pipelines[0]?.name : chosen;
  const add = async () => {
    if (target === undefined) {
      location.hash = `#/pipeline-new/${encodeURIComponent(project)}`;
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const slug = await draftPullRequestStep(api, project, target);
      location.hash = pipelineHash(project, target);
      openStepWindow(project, target, slug);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="pp-prstep" id="pp-pr-step">
      <span>No pipeline has one yet</span>
      {pipelines.length > 1 ? (
        <select
          class="pl-select"
          aria-label="Pipeline to add the step to"
          value={target}
          onChange={(e) => setChosen((e.target as HTMLSelectElement).value)}
        >
          {pipelines.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </select>
      ) : null}
      <button
        type="button"
        class="ws-btn"
        id="pp-pr-step-add"
        data-track="step_add"
        disabled={busy}
        onClick={() => void add()}
      >
        {busy ? "Adding…" : "Add a pull request step"}
      </button>
      {error === undefined ? null : <span class="ws-bad">{error}</span>}
    </div>
  );
}
