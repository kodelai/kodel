/** @jsxImportSource preact */
/**
 * Acting on a task from the workspace (a card on the board, a task's window), two ways:
 * - **Run pipeline**: the node's check first, and the sheet that confirms it (`StartSheet`) when the node asks
 *   (warnings, a pipeline or an engine to pick); then the run is the node's, and the board shows it under Running.
 * - **Open session**: a session of the Worker mode on the task, with no pipeline: the agent gets the task as its
 *   first message, and the session opens in the centre. The node asks first only when the engine's settings are not
 *   the committed ones.
 *
 * And on a run whose agent ended outside a wait: **Restart agent** (`useRestart`), the agent of the run started
 * again where the run stands, after the node's question.
 */
import type {
  EngineDiff,
  RestartResultView,
  StartResultView,
  WorkerView,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { agentChanged } from "./agent-events";
import {
  type ConnectorNeed,
  GITHUB_SIGN_IN,
  githubFixedHere,
  isGithubSignIn,
  needsLink,
  needsLong,
  needsShort,
} from "./connector-needs";
import { useClient } from "./context";
import { ConnectGithub, signedInTo, useGithub } from "./github-connect";
import { TurnOnGithub } from "./pipeline-step-form";
import { startId, startsInHand } from "./start-model";
import { type StartAsk, StartSheet } from "./tasks";
import { Modal } from "./ui";

type Notify = (text: string, ok: boolean) => void;

/** The open run of a start refused because the task has one already; undefined for any other answer. */
export function alreadyRun(r: StartResultView): string | undefined {
  return r.status === "refused" && r.why === "has_run" ? r.run_id : undefined;
}

/** What a start answered, in a few words. */
export function startText(taskKey: string, r: StartResultView): { text: string; ok: boolean } {
  if (r.status === "started") return { text: `Started ${taskKey}: run ${r.run_id}`, ok: true };
  // The run the person asked for is there (autostart was first, F34): nothing went wrong.
  const run = alreadyRun(r);
  if (run !== undefined) return { text: `${taskKey} is already running: run ${run}`, ok: true };
  return { text: r.hint === undefined ? r.reason : `${r.reason}. ${r.hint}`, ok: false };
}

/**
 * A start of `taskKey` in `project`: `start()` asks the node, `sheet` is the confirmation to show while one is open,
 * `busy` from the click until it is answered (on every Start of the task on the page), `starting` the part of it when
 * the node works and no question waits for the person (G-08). `onDone` hears every answer
 * that ended it.
 */
export function useStart(
  taskKey: string,
  project: string | undefined,
  notify: Notify,
  onDone?: (r: StartResultView) => void,
): { start: () => void; busy: boolean; starting: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const id = startId(taskKey, project);
  const [ask, setAsk] = useState<StartAsk | undefined>();
  const [busy, setBusy] = useState(() => startsInHand.has(id));
  const [asks, setAsks] = useState(() => startsInHand.asks(id));
  /** Whether the start in hand is this hook's: only its owner ends it, and a hook that goes ends its own. */
  const mine = useRef(false);
  /** Whether the node has not answered yet: a hook that goes then keeps the start, and the answer ends it. */
  const asking = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    const read = () => {
      setBusy(startsInHand.has(id));
      setAsks(startsInHand.asks(id));
    };
    const stop = startsInHand.listen(read);
    read();
    return () => {
      stop();
      gone.current = true;
      if (mine.current && !asking.current) {
        mine.current = false;
        startsInHand.end(id);
      }
    };
  }, [id]);
  const release = () => {
    if (!mine.current) return;
    mine.current = false;
    startsInHand.end(id);
  };
  const [needs, setNeeds] = useState<ConnectorNeed[] | undefined>();
  const answered = (r: StartResultView) => {
    setAsk(undefined);
    release();
    // A connector to approve is said where it stays, with the way to the place that fixes it (F33), not in a toast.
    // A sheet nobody can see any more says nothing: then it is a toast, as any other refusal.
    if (
      r.status === "refused" &&
      r.connectors !== undefined &&
      r.connectors.length > 0 &&
      !gone.current
    ) {
      setNeeds(r.connectors);
    } else {
      const said = startText(taskKey, r);
      notify(said.text, said.ok);
    }
    onDone?.(r);
  };
  const start = () => {
    // Taken in the shared gate, not read from this render: two clicks in one frame see the first.
    if (!startsInHand.begin(id)) return;
    mine.current = true;
    asking.current = true;
    api
      .startTask(taskKey, {}, project)
      .then((r) => {
        asking.current = false;
        // A sheet nobody can see any more asks nothing: the start ends with the hook that would have shown it.
        if (r.step === "confirm") {
          if (gone.current) return release();
          startsInHand.ask(id, true);
          setAsk(r);
        } else answered(r.result);
      })
      .catch((e: Error) => {
        asking.current = false;
        release();
        notify(e.message, false);
      });
  };
  const link = needs === undefined ? undefined : needsLink(needs, project);
  const fixHere = project !== undefined && needs !== undefined && githubFixedHere(needs);
  const sheet = needs ? (
    <Modal
      usage="task_start_blocked"
      title={`${taskKey} cannot start: ${needsShort(needs)}`}
      onClose={() => setNeeds(undefined)}
      actions={
        <>
          <button type="button" class="btn" onClick={() => setNeeds(undefined)}>
            Close
          </button>
          {/* What is fixed in the sheet itself needs no way to another screen. */}
          {fixHere ? null : (
            <a
              class="btn primary"
              id="ws-start-connectors"
              href={link?.href}
              onClick={() => setNeeds(undefined)}
            >
              {link?.label}
            </a>
          )}
        </>
      }
    >
      {fixHere && project !== undefined ? (
        <FixGithub
          project={project}
          signIn={needs.some(isGithubSignIn)}
          onFixed={() => {
            setNeeds(undefined);
            start();
          }}
        />
      ) : (
        <p>{needsLong(needs)}</p>
      )}
    </Modal>
  ) : ask ? (
    <StartSheet
      taskKey={taskKey}
      {...(project === undefined ? {} : { project })}
      ask={ask}
      onClose={() => {
        setAsk(undefined);
        release();
      }}
      onGo={() => startsInHand.ask(id, false)}
      onAnswer={answered}
      notify={notify}
    />
  ) : null;
  return { start, busy, starting: busy && !asks, sheet };
}

/** What a pipeline that opens a pull request lacks of GitHub, fixed where the start was refused; then it starts. */
function FixGithub(props: { project: string; signIn: boolean; onFixed: () => void }) {
  const [github, setGithub] = useGithub(props.signIn);
  if (!props.signIn)
    return <TurnOnGithub project={props.project} id="ws-start-github-on" onDone={props.onFixed} />;
  // Not read yet, or not to be read: the way to where it is connected.
  return github === undefined ? (
    <a class="ws-btn primary" href={needsLink([GITHUB_SIGN_IN], props.project).href}>
      Connect GitHub
    </a>
  ) : (
    <ConnectGithub
      github={github}
      onChange={(g) => {
        setGithub(g);
        if (signedInTo(g)) props.onFixed();
      }}
      intro="Its pipeline opens a pull request."
    />
  );
}

/** The Start button of a task (on a card of the board, in a task's window). */
export function StartButton(props: {
  taskKey: string;
  project: string | undefined;
  notify: Notify;
  /** "Force" where the node's serve would not start it now (a queued card): the sheet then says why. */
  label?: string;
  class?: string;
  onDone?: (r: StartResultView) => void;
}) {
  const { start, busy, starting, sheet } = useStart(
    props.taskKey,
    props.project,
    props.notify,
    props.onDone,
  );
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-start={props.taskKey}
        disabled={busy}
        aria-busy={starting}
        title={starting ? "The node checks the start; it answers in a few seconds" : undefined}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          start();
        }}
      >
        {starting ? "Starting…" : (props.label ?? "Start")}
      </button>
      {sheet}
    </>
  );
}

/** The first message of a session opened on a task: the task as the agent should read it. */
export function sessionText(taskKey: string, title: string, body?: string): string {
  const head = `Work on task ${taskKey}: ${title}`;
  return body === undefined || body.trim() === "" ? head : `${head}\n\n${body.trim()}`;
}

let requests = 0;
const requestId = () => `ui-${Date.now().toString(36)}-${(requests++).toString(36)}`;

/**
 * Opens a session in `project`, on `taskKey` when there is one: `open()` asks the node, `sheet` is the confirmation
 * while the node asks for one, `busy` while a call is out. `onOpened` hears the session the node started.
 */
export function useOpenSession(
  taskKey: string | undefined,
  project: string | undefined,
  text: string,
  notify: Notify,
  onOpened: (worker: WorkerView) => void,
  /** The engine the person picked; the node's default when absent. */
  engine?: string,
  /** Files of the first message, uploaded to a draft. */
  files?: { draft: string; attachments: string[] },
): { open: () => void; busy: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const [ask, setAsk] = useState<{ flow: number; diffs: EngineDiff[]; id: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const call = (flow?: { flow: number; id: string }) => {
    if (busy) return;
    setBusy(true);
    const id = flow?.id ?? requestId();
    api
      .startWorker(
        {
          text,
          ...(taskKey === undefined ? {} : { task: taskKey }),
          ...(engine === undefined ? {} : { engine }),
          ...(files === undefined ? {} : { draft: files.draft, attachments: files.attachments }),
          request_id: id,
          ...(flow ? { flow: flow.flow } : {}),
        },
        project,
      )
      // Not busy before the sheet shows: its button is not drawn disabled for a moment a click could fall in.
      .then((r) => {
        setBusy(false);
        if ("worker" in r) {
          setAsk(undefined);
          onOpened(r.worker);
        } else {
          setAsk({ flow: r.flow, diffs: r.diffs, id });
        }
      })
      .catch((e: Error) => {
        setBusy(false);
        setAsk(undefined);
        notify(e.message, false);
      });
  };
  const sheet = ask ? (
    <Modal
      usage="session_start"
      title={taskKey === undefined ? "Open a session?" : `Open a session on ${taskKey}?`}
      onClose={() => setAsk(undefined)}
      actions={
        <>
          <button type="button" class="btn" onClick={() => setAsk(undefined)}>
            Cancel
          </button>
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            onClick={() => call({ flow: ask.flow, id: ask.id })}
          >
            Open anyway
          </button>
        </>
      }
    >
      <p class="muted small">The engine's settings are not the committed ones:</p>
      {ask.diffs.map((d) => (
        <div key={d.engine} class="warn-line">
          <b>{d.engine}</b>: {d.reason ?? d.state}
          {d.keys.map((k) => (
            <div key={k.key} class="small">
              {k.key}: {k.committed ?? "absent"} → {k.working}
            </div>
          ))}
        </div>
      ))}
    </Modal>
  ) : null;
  return { open: () => call(), busy, sheet };
}

/** The Open session button of a task (on a card of the board, in a task's window). */
export function SessionButton(props: {
  taskKey: string;
  project: string | undefined;
  /** The first message: `sessionText` of the task. */
  text: string;
  notify: Notify;
  onOpened: (worker: WorkerView) => void;
  label?: string;
  class?: string;
}) {
  const { open, busy, sheet } = useOpenSession(
    props.taskKey,
    props.project,
    props.text,
    props.notify,
    props.onOpened,
  );
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-session-start={props.taskKey}
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          open();
        }}
      >
        {props.label ?? "Open session"}
      </button>
      {sheet}
    </>
  );
}

/** How long a Restart agent stays off after the node restarted the agent, if the page still shows the old one. */
export const RESTART_HELD_MS = 20_000;

/** What a restart of a run's agent answered, in a few words. */
export function restartText(r: RestartResultView): { text: string; ok: boolean } {
  return r.status === "restarted"
    ? { text: `Started the agent of ${r.run_id} again as ${r.agent}`, ok: true }
    : { text: r.reason, ok: false };
}

/**
 * The restart of the agent of a run whose agent ended outside a wait: `restart()` asks the node, `sheet` is the
 * confirmation the node asks for, and the answer (a refusal in the node's words: an engine too old, not signed in)
 * is told through `notify`.
 */
export function useRestart(
  runId: string,
  project: string | undefined,
  notify: Notify,
): { restart: () => void; busy: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  // A restart the node made is not offered again while the page has not seen the new agent yet (F36): the button stays
  // off until the view that drew it goes, or `RESTART_HELD_MS` passes with the old agent still shown.
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!held) return;
    const t = setTimeout(() => setHeld(false), RESTART_HELD_MS);
    return () => clearTimeout(t);
  }, [held]);
  const call = (asked?: number) => {
    if (busy || held) return;
    setBusy(true);
    api
      .restartAgent(runId, asked, project)
      .then((r) => {
        if (r.step === "confirm") {
          setFlow(r.flow);
          return;
        }
        setFlow(undefined);
        if (r.result.status === "restarted") {
          setHeld(true);
          agentChanged(runId);
        }
        const said = restartText(r.result);
        notify(said.text, said.ok);
      })
      .catch((e: Error) => {
        setFlow(undefined);
        notify(e.message, false);
      })
      .finally(() => setBusy(false));
  };
  const sheet =
    flow === undefined ? null : (
      <Modal
        usage="agent_restart"
        title="Restart the agent?"
        onClose={() => setFlow(undefined)}
        actions={
          <>
            <button type="button" class="btn" onClick={() => setFlow(undefined)}>
              Cancel
            </button>
            <button type="button" class="btn primary" disabled={busy} onClick={() => call(flow)}>
              Restart agent
            </button>
          </>
        }
      >
        <p class="muted small">
          The agent starts again with the same engine, in a new conversation, and goes on with the
          run from the step where it stands. The run and its task are kept.
        </p>
      </Modal>
    );
  return { restart: () => call(), busy: busy || held, sheet };
}

/** The Restart agent button of a run whose agent ended outside a wait (a card of the board, the run's screen). */
export function RestartButton(props: {
  runId: string;
  project: string | undefined;
  notify: Notify;
  class?: string;
}) {
  const { restart, busy, sheet } = useRestart(props.runId, props.project, props.notify);
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-restart={props.runId}
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          restart();
        }}
      >
        {busy ? "Restarting…" : "Restart agent"}
      </button>
      {sheet}
    </>
  );
}
