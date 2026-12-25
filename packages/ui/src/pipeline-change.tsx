/** @jsxImportSource preact */
/**
 * A change of the pipeline of a run that waits for the person: the agent's proposal, or an edit of the run's own
 * pipeline file. On the run it is one line (`PipelineChangePin`) with Open, Discard and Accept; Open shows it in a
 * panel beside the run (`PipelineChangePanel`), built from the parts of the proposal screen of Pipelines
 * (`pipeline-parts.tsx`): what the agent says, what changes, what runs again, and the text as a diff. A decision is
 * written only for what was shown: the node refuses a change that moved on since (`modified`), and the window then
 * reads it again.
 */
import { ApiError, type PipelineChangeView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { bannerOf, panelStateOf, pipelineChangeWinId } from "./pipeline-change-model";
import { ChangesList, DiffBox } from "./pipeline-parts";
import { diffCounts, lineDiff } from "./pipelines-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A run's change opens in the view panel, by where it was clicked. */
export const PIPELINE_CHANGE_WINDOW_EVENT = "kodel:pipeline-change-window";
export interface PipelineChangeWindowDetail {
  project: string;
  id: string;
}
export function openPipelineChangeWindow(project: string, runId: string): void {
  window.dispatchEvent(
    new CustomEvent<PipelineChangeWindowDetail>(PIPELINE_CHANGE_WINDOW_EVENT, {
      detail: { project, id: pipelineChangeWinId(runId) },
    }),
  );
}

/** A change was accepted or dropped: the panel that shows it has nothing left to show and closes. */
export const PIPELINE_CHANGE_DONE_EVENT = "kodel:pipeline-change-done";

/** Tells the pins and panels of a run that its change was decided, so that each reads it again. */
export const CHANGE_POLL_MS = 4000;
const CHANGE_DECIDED_EVENT = "kodel:pipeline-change-decided";

type ChangeApi = ReturnType<typeof useClient>;
interface Shared {
  change: PipelineChangeView | undefined | null;
  error: string | undefined;
  /** The version the person first saw; another one later is said so, not swapped in silently. */
  seen: string | undefined;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | undefined;
  load: () => void;
}
/** One reading per run and client, so that the pin and the panel always show the same version. */
const shared = new WeakMap<ChangeApi, Map<string, Shared>>();

function sharedOf(api: ChangeApi, project: string | undefined, runId: string): Shared {
  let byRun = shared.get(api);
  if (!byRun) {
    byRun = new Map();
    shared.set(api, byRun);
  }
  const key = `${project ?? ""}\n${runId}`;
  let entry = byRun.get(key);
  if (entry) return entry;
  const made: Shared = {
    change: null,
    error: undefined,
    seen: undefined,
    listeners: new Set(),
    timer: undefined,
    load: () => {
      api.pipelineChange(runId, project).then(
        (c) => {
          made.change = c;
          made.error = undefined;
          if (c === undefined) made.seen = undefined;
          else if (made.seen === undefined) made.seen = c.hash;
          for (const l of made.listeners) l();
        },
        (e) => {
          made.error = messageOf(e);
          for (const l of made.listeners) l();
        },
      );
    },
  };
  entry = made;
  byRun.set(key, entry);
  return entry;
}

/** The change of the run as the node has it now; `undefined` when none waits, `null` while it is read. */
function useChange(project: string | undefined, runId: string) {
  const api = useClient();
  const entry = sharedOf(api, project, runId);
  const [, bump] = useState(0);
  useEffect(() => {
    const again = () => bump((n) => n + 1);
    entry.listeners.add(again);
    if (entry.listeners.size === 1) {
      entry.load();
      // The agent may take its proposal back, the file may be put right, the run may move on, or the change may be
      // decided at the node: read it again while it is shown, so that the buttons never outlive it.
      entry.timer = setInterval(entry.load, CHANGE_POLL_MS);
    } else again();
    const decided = (e: Event) => {
      if ((e as CustomEvent<string>).detail === runId) entry.load();
    };
    window.addEventListener(CHANGE_DECIDED_EVENT, decided);
    return () => {
      window.removeEventListener(CHANGE_DECIDED_EVENT, decided);
      entry.listeners.delete(again);
      if (entry.listeners.size === 0) {
        clearInterval(entry.timer);
        entry.timer = undefined;
        // Nobody looks: the next look starts afresh.
        entry.change = null;
        entry.seen = undefined;
      }
    };
  }, [entry, runId]);
  const updated =
    entry.change !== null &&
    entry.change !== undefined &&
    entry.seen !== undefined &&
    entry.seen !== entry.change.hash;
  return { change: entry.change, error: entry.error, load: entry.load, updated };
}

/** Discard and Accept of a change, the second press asked for where the banner says so. */
function Decide(props: {
  project: string | undefined;
  runId: string;
  change: PipelineChangeView;
  canDecide: boolean;
  notify: (text: string, ok: boolean) => void;
  onDecided: () => void;
}) {
  const api = useClient();
  const { change } = props;
  const banner = bannerOf(change);
  const [asking, setAsking] = useState<"accept" | "discard" | undefined>();
  const [busy, setBusy] = useState(false);
  const run = async (what: "accept" | "discard") => {
    setBusy(true);
    try {
      if (what === "accept") {
        await api.acceptPipelineChange(
          props.runId,
          {
            source: change.source,
            hash: change.hash,
            standing: change.standing,
            ...(change.file_hash === undefined ? {} : { file_hash: change.file_hash }),
          },
          props.project,
        );
        props.notify("The change is accepted: the run goes on with the new pipeline.", true);
      } else {
        await api.discardPipelineChange(
          props.runId,
          { source: change.source, hash: change.hash },
          props.project,
        );
        props.notify(
          change.source === "file"
            ? "The pipeline file is back as it was."
            : "The proposal is dropped.",
          true,
        );
      }
      window.dispatchEvent(
        new CustomEvent<{ project: string | undefined; id: string }>(PIPELINE_CHANGE_DONE_EVENT, {
          detail: { project: props.project, id: pipelineChangeWinId(props.runId) },
        }),
      );
    } catch (e) {
      props.notify(
        e instanceof ApiError && e.code === "modified"
          ? "The change moved on since you looked at it. It is shown again; nothing was written."
          : messageOf(e),
        false,
      );
    } finally {
      setAsking(undefined);
      setBusy(false);
      window.dispatchEvent(new CustomEvent<string>(CHANGE_DECIDED_EVENT, { detail: props.runId }));
      props.onDecided();
    }
  };
  const press = (what: "accept" | "discard") => {
    if (banner.confirm[what] !== undefined && asking !== what) setAsking(what);
    else void run(what);
  };
  if (!props.canDecide) return null;
  if (asking !== undefined) {
    return (
      <>
        <span class="tf-pin-why">{banner.confirm[asking]}</span>
        <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsking(undefined)}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn primary"
          disabled={busy}
          onClick={() => void run(asking)}
        >
          Yes
        </button>
      </>
    );
  }
  return (
    <>
      <button
        type="button"
        class="ws-btn pc-discard"
        disabled={busy}
        onClick={() => press("discard")}
      >
        {banner.discard}
      </button>
      <button
        type="button"
        class="ws-btn primary pc-accept"
        disabled={busy || !banner.canAccept}
        onClick={() => press("accept")}
      >
        Accept
      </button>
    </>
  );
}

/** The one line on the run that says a change of its pipeline waits. */
export function PipelineChangePin(props: {
  /** The run's project; the client's open project when absent. */
  project?: string | undefined;
  /** Opens the change where the screen has room for it; by default in a panel beside the run. */
  onOpen?: () => void;
  runId: string;
  /** The engine's own words, shown while the change cannot be read. */
  prompt?: string | undefined;
  canDecide: boolean;
  notify: (text: string, ok: boolean) => void;
  onDecided: () => void;
}) {
  const { change, error, load } = useChange(props.project, props.runId);
  // Without the engine's words (a change beside another wait) a change that is not there is no pin at all.
  if ((change === null || change === undefined) && props.prompt === undefined) return null;
  if (change === null || change === undefined) {
    return (
      <div class="tf-pin" id="tf-pin-pipeline-change">
        <div class="tf-pin-top">
          <span class="tf-st waiting">!</span>
          <b>A change of this run's pipeline waits</b>
        </div>
        {error !== undefined || change === undefined ? (
          <div class="tf-pin-why">{error ?? props.prompt ?? "It cannot be read now."}</div>
        ) : null}
      </div>
    );
  }
  const banner = bannerOf(change);
  return (
    <div class={`tf-pin${banner.reason === undefined ? "" : " err"}`} id="tf-pin-pipeline-change">
      <div class="tf-pin-bar">
        <span class="tf-st waiting">!</span>
        <span class="tf-pin-name">
          <b>{banner.title}</b>
        </span>
        <span class="tf-pin-acts">
          <button
            type="button"
            class="ws-btn pc-open"
            onClick={() =>
              props.onOpen !== undefined
                ? props.onOpen()
                : props.project !== undefined &&
                  openPipelineChangeWindow(props.project, props.runId)
            }
          >
            Open
          </button>
          <Decide
            project={props.project}
            runId={props.runId}
            change={change}
            canDecide={props.canDecide}
            notify={props.notify}
            onDecided={() => {
              load();
              props.onDecided();
            }}
          />
        </span>
      </div>
      {banner.reason === undefined ? null : (
        <div class="tf-pin-why">It cannot be accepted: {banner.reason}</div>
      )}
      {banner.warning === undefined ? null : <div class="tf-pin-why">{banner.warning}</div>}
    </div>
  );
}

/** The change in the panel beside the run: what it says and changes, as a diff, with the decision under it. */
export function PipelineChangePanel(props: {
  /** The run's project; the client's open project when absent. */
  project?: string | undefined;
  runId: string;
  canDecide: boolean;
  notify: (text: string, ok: boolean) => void;
}) {
  const { change, error, load, updated } = useChange(props.project, props.runId);
  const state = panelStateOf(change);
  if (state === "reading") {
    return <p class="ws-faint ws-pad">{error ?? "Reading the change…"}</p>;
  }
  if (change === undefined || change === null) {
    return (
      <p class="ws-faint ws-pad" id="pc-gone">
        This change is gone: it was accepted or dropped, or the run moved on.
      </p>
    );
  }
  const banner = bannerOf(change);
  const diff = lineDiff(change.base_yaml, change.yaml);
  const counts = diffCounts(diff);
  return (
    <div class="ws-view pl-place" id="pc-panel">
      <div class="pl-scroll">
        <div class="pl-col">
          {change.summary === undefined ? null : (
            <div class="pl-agent">
              <span class="pl-who">Agent</span>
              {change.summary}
            </div>
          )}
          {updated ? (
            <p class="ws-bad" id="pc-updated">
              This change was updated while you looked. What is shown now is what Accept writes.
            </p>
          ) : null}
          {banner.reason === undefined ? null : (
            <p class="ws-bad" id="pc-refused">
              {banner.reason}
            </p>
          )}
          {banner.warning === undefined ? null : (
            <p class="ws-bad" id="pc-warning">
              {banner.warning}
            </p>
          )}
          <h2 class="pl-h">What changes</h2>
          <ChangesList changes={change.changes} total={change.total} />
          {change.redo.length === 0 ? null : (
            <>
              <h2 class="pl-h">Runs again once accepted</h2>
              <ul class="ws-faint" id="pc-redo">
                {change.redo.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </>
          )}
          <h2 class="pl-h">
            YAML{" "}
            <span class="ws-faint">
              +{counts.add} −{counts.del}
            </span>
          </h2>
          <DiffBox lines={diff} />
        </div>
      </div>
      <div class="ws-composer tf-dock pl-dock">
        <div class="ws-comp">
          <div class="tf-pin gate" id="pc-dock">
            <div class="tf-pin-bar">
              <span class="tf-st waiting">!</span>
              <span class="tf-pin-name">
                Waiting for you: <b>the change of {change.pipeline}</b>
              </span>
              <span class="tf-pin-acts">
                <Decide
                  project={props.project}
                  runId={props.runId}
                  change={change}
                  canDecide={props.canDecide}
                  notify={props.notify}
                  onDecided={load}
                />
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
