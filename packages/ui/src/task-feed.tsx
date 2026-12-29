/** @jsxImportSource preact */
/**
 * The screen a person opens to follow the agent doing a task: one feed of the run, where every attempt of every step is
 * a card (the one that runs open, like a chat), the gate that waits or the agent that stopped pinned above the
 * composer; and the run's panel (the rail of attempts, the changes, what the steps left, the time and the actions), a
 * window of the workspace's right column. The model is `@kodel-ai/run-feed`, glued to the screen by
 * `task-feed-model.ts`.
 */
import type {
  AgentView,
  DecisionRef,
  EventStream,
  GateCode,
  GateDetail,
  GateOverride,
  HandEditLook,
  Me,
  RunSkipCheckView,
  RunSkipMarkCheckView,
  Session,
} from "@kodel-ai/node-client";
import {
  createFeedBatcher,
  createFeedViewCache,
  EMPTY_FEED,
  type FeedAction,
  type FeedEntry,
  type FeedState,
  type FeedTurn,
  type FeedView,
  feedActionOf,
  feedActionsOfAnswer,
  feedReducer,
  isRunLive,
  type PendingGate,
  pendingGate,
  RUN_FEED_STREAM_EVENTS,
  type RunFeedChanges,
  type RunStartInfo,
  type RunStep,
  type RunView,
  type SubagentView,
  sameTurns,
  showAttempt,
  stepLabel,
} from "@kodel-ai/run-feed";
import { type ComponentChildren, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { agentChanged, onAgentChanged } from "./agent-events";
import { CheckList } from "./check-card";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { Line, type LoadBody, LogList } from "./feed-log";
import { stepHues } from "./feed-log-model";
import { GateCodeBlock } from "./gate-code";
import { CommentList } from "./gate-comments";
import { CANNOT_DECIDE, GateConfirm, NOT_SHOWN_YET, useGateDecide } from "./gate-decide";
import { showFilePlace, useGateDraft } from "./gate-draft";
import { endsLine } from "./gate-ends";
import { Icon } from "./icons";
import { InterveneFlow, InterventionPin } from "./intervene";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";
import { defaultRerun, OutdatedChecksPin, outdatedKeyOf, type RerunPick } from "./outdated-pin";
import { OverrideFlow, OverridesBlock } from "./override-flow";
import { RunSections, StepPlaces } from "./plugin-places";
import {
  PluginAttempt,
  PluginEnvBox,
  PluginHeader,
  PluginOthers,
  PluginStepFeed,
  PluginWaitLine,
} from "./plugin-step-feed";
import { attemptLines, engineChecks, fixLabel, ownerOf, visitFix } from "./plugin-step-feed-model";

/** How often a gate's detail is read again while checks run again there. */
const RERUN_POLL_MS = 1500;

import { CheckTitles, checkTitlesOf } from "./check-titles";
import { ScreenStatus } from "./live-screen";
import { PipelineChangePin } from "./pipeline-change";
import { PLAIN_TEXT } from "./prompt";
import { PromptBox } from "./prompt-box";
import { QuestionPin } from "./question-answer";
import { questionOfRun, questionTitle } from "./question-model";
import {
  approvalComments,
  attachmentsSinceOf,
  canSendBack,
  commentSinceOf,
  type GateComment,
  gateCommentsOf,
  isAttachmentKey,
  placeLabel,
  previousOf,
  type ReviewFile,
  type ReviewFiles,
  reviewDraftKey,
  reviewFilesOf,
  sentBackMark,
  shortQuote,
} from "./review-model";
import { PullRequestChips, RunPanelViews, useRunViews } from "./run-views";
import { RestartButton } from "./start";
import {
  ACCEPTED,
  agentStateWord,
  agentStoppedWords,
  artifactsOf,
  type CardPlace,
  cardIdOf,
  cardLog,
  cardMeta,
  clockOf,
  costText,
  type FeedItem,
  feedBlocks,
  feedItems,
  filesOfAttempts,
  frameOf,
  type GateReview,
  gateReviewOf,
  holderLabel,
  idleAgentStep,
  isAccepted,
  openByDefault,
  type RailItem,
  type RunChanges,
  railOf,
  reportsKey,
  runChangesOf,
  type StepCard,
  spanText,
  statusMark,
  stoppedAgentStep,
  stopReasonOf,
  tail,
  timeOf,
  tokensText,
  toolLabel,
  toolSummary,
  type VisitAttempt,
  visitIdOf,
  visitStep,
  withoutDecisionHints,
} from "./task-feed-model";
import { WhereLine } from "./where";
import { runWorkspace } from "./where-model";
import { useWide } from "./wide";
import { type FileRef, fileWinId, pipelineHash, runTitleOf, workHash } from "./workspace-model";
import { WorkspacePrepCard } from "./workspace-prep";

type Notify = (text: string, ok: boolean) => void;

type Load = { status: "loading" } | { status: "ready" } | { status: "error"; message: string };

/** How often a client that cannot hold a stream reads a run that goes on again. */
const POLL_MS = 5_000;
/** How often the run's agent is looked at again while the run goes on: an agent that exits says nothing. */
const AGENT_POLL_MS = 15_000;

/** What a run's feed holds: the answer first, then every frame, gathered by the batcher. */
interface FeedShared {
  feed: FeedState;
  run: RunView | undefined;
  start: RunStartInfo | null;
  turns: FeedTurn[];
  load: Load;
}

/**
 * One run's feed and stream, shared by every screen that shows it (the feed in the centre and the run's window on the
 * right read one stream, not two). It lives while one of them does.
 */
interface FeedHub {
  state: FeedShared;
  subs: Set<() => void>;
  stopped: boolean;
  reload: () => void;
  stop: () => void;
}

type Client = ReturnType<typeof useClient>;

const hubs = new WeakMap<Client, Map<string, FeedHub>>();

function openHub(api: Client, runId: string, project: string): FeedHub {
  let state: FeedShared = {
    feed: EMPTY_FEED,
    run: undefined,
    start: null,
    turns: [],
    load: { status: "loading" },
  };
  const subs = new Set<() => void>();
  const set = (patch: (s: FeedShared) => Partial<FeedShared>) => {
    state = { ...state, ...patch(state) };
    hub.state = state;
    for (const s of subs) s();
  };
  const dispatch = (a: FeedAction) => set((s) => ({ feed: feedReducer(s.feed, a) }));
  let round = 0;
  let close = (): void => undefined;
  const begin = () => {
    const mine = ++round;
    let stream: EventStream | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const live = () => mine === round;
    const batcher = createFeedBatcher(dispatch);
    close = () => {
      round += 1;
      stream?.close();
      if (poll) clearTimeout(poll);
      batcher.dispose();
    };
    api
      .runFeed(runId, project)
      .then((answer) => {
        if (!live()) return;
        set((s) => ({
          feed: feedActionsOfAnswer(answer).reduce(feedReducer, s.feed),
          run: answer.run,
          start: answer.start,
          turns: sameTurns(s.turns, answer.turns) ? s.turns : answer.turns,
          load: { status: "ready" },
        }));
        if (!isRunLive(answer.run.status)) return;
        if (!api.canStream) {
          poll = setTimeout(() => live() && hub.reload(), POLL_MS);
          return;
        }
        const handlers = Object.fromEntries(
          RUN_FEED_STREAM_EVENTS.map((name) => [
            name,
            (data: string) => {
              const frame = frameOf(name, data);
              if (!frame || !live()) return;
              switch (frame.event) {
                case "run":
                  set(() => ({ run: frame.data }));
                  return;
                case "turns":
                  set((s) => ({
                    turns: sameTurns(s.turns, frame.data.turns) ? s.turns : frame.data.turns,
                  }));
                  return;
                case "reset":
                  // The cursor is not known any more: the answer is read again.
                  hub.reload();
                  return;
                case "end":
                  batcher.flush();
                  set((s) => ({ run: s.run ? { ...s.run, status: frame.data.status } : s.run }));
                  stream?.close();
                  return;
                default: {
                  const action = feedActionOf(frame);
                  if (action) batcher.push(action);
                }
              }
            },
          ]),
        );
        stream = api.runFeedEvents(runId, answer.cursor, { events: handlers }, project);
      })
      .catch((e: unknown) => {
        if (live()) set(() => ({ load: { status: "error", message: (e as Error).message } }));
      });
  };
  const hub: FeedHub = {
    state,
    subs,
    stopped: false,
    reload: () => {
      close();
      begin();
    },
    stop: () => close(),
  };
  begin();
  return hub;
}

/** The run, its feed and its stream, shared with every other screen of the same run. */
function useRunFeed(runId: string, project: string) {
  const api = useClient();
  const key = `${project}\u0000${runId}`;
  const [, setTick] = useState(0);
  const hub = useMemo(() => {
    let byKey = hubs.get(api);
    if (!byKey) {
      byKey = new Map();
      hubs.set(api, byKey);
    }
    let got = byKey.get(key);
    if (!got) {
      got = openHub(api, runId, project);
      byKey.set(key, got);
    }
    return got;
  }, [api, key]);
  useEffect(() => {
    const changed = () => setTick((t) => t + 1);
    const byKey = hubs.get(api);
    if (hub.stopped) {
      // The last screen of the run went in the same render this one came in: the stream starts again.
      hub.stopped = false;
      if (byKey && !byKey.has(key)) byKey.set(key, hub);
      hub.reload();
    }
    hub.subs.add(changed);
    changed();
    return () => {
      hub.subs.delete(changed);
      if (hub.subs.size > 0) return;
      hub.stop();
      hub.stopped = true;
      if (hubs.get(api)?.get(key) === hub) hubs.get(api)?.delete(key);
    };
  }, [hub]);
  const viewOf = useMemo(() => createFeedViewCache(), [hub]);
  const { feed, turns, run, start, load } = hub.state;
  const view = useMemo(() => viewOf(feed, turns), [feed, turns, viewOf]);
  // Whether the agent's turn goes on, and how many have ended: what a gate shows as outdated is read once one ends.
  const turning = turns.some((t) => t.status === "running");
  const turnsDone = turns.length - turns.filter((t) => t.status === "running").length;
  return { load, run, start, view, reload: hub.reload, turning, turnsDone };
}

/** Whether the technical details show, on every screen of a run at once. */
let techOn = false;
const techSubs = new Set<(on: boolean) => void>();

function useTech(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(techOn);
  useEffect(() => {
    techSubs.add(setOn);
    setOn(techOn);
    return () => {
      techSubs.delete(setOn);
    };
  }, []);
  return [
    on,
    (next) => {
      techOn = next;
      for (const s of techSubs) s(next);
    },
  ];
}

/** A rail click of a run's window asks the feed of that run to show an attempt: `detail` names the run and the card. */
export const RUN_STEP_EVENT = "kodel:run-step";
export interface RunStepDetail {
  runId: string;
  key: string;
}

/** A press on a file in a run's feed or window opens the file's window: `detail` names it and its project. */
export const FILE_WINDOW_EVENT = "kodel:file-window";
export interface FileWindowDetail {
  project: string;
  file: FileRef;
}

/** Opens the window of a file, or brings the one already open to the top. */
export function openFileWindow(project: string, file: FileRef): void {
  window.dispatchEvent(
    new CustomEvent<FileWindowDetail>(FILE_WINDOW_EVENT, { detail: { project, file } }),
  );
}

/** A card to open once the feed of its run is shown (a rail click while the centre showed something else). */
let goAfterOpen: RunStepDetail | undefined;

/** The run's agent of `worker: sdk`, looked at again while the run goes on; none when it has none. */
function useAgent(
  project: string,
  runId: string,
  key: string,
  live: boolean,
  here: boolean,
): AgentView | undefined {
  const api = useClient();
  const [agent, setAgent] = useState<AgentView | undefined>();
  useEffect(() => {
    if (!here) {
      setAgent(undefined);
      return;
    }
    let on = true;
    const look = () =>
      api
        .agentSession(runId, project)
        .then((a) => on && setAgent(a))
        .catch(() => on && setAgent(undefined));
    void look();
    const t = live ? setInterval(() => void look(), AGENT_POLL_MS) : undefined;
    // A stop or a restart pressed on this page is shown as soon as the node answered it, not at the next poll (F36).
    const unhear = onAgentChanged(runId, () => void look());
    return () => {
      on = false;
      if (t) clearInterval(t);
      unhear();
    };
  }, [project, runId, key, live, here]);
  return agent;
}

/**
 * The change windows of the run (what changed since each gate's gate before), read with its feed's answer again when
 * `key` changes; none where the node keeps none.
 */
export function useChanges(
  runId: string,
  project: string,
  key: string,
): { changes: RunFeedChanges | undefined; read: boolean } {
  const api = useClient();
  const [got, setGot] = useState<{ changes: RunFeedChanges | undefined; read: boolean }>({
    changes: undefined,
    read: false,
  });
  useEffect(() => {
    let on = true;
    api
      .runFeed(runId, project)
      .then((a) => on && setGot({ changes: a.changes, read: true }))
      .catch(() => on && setGot({ changes: undefined, read: true }));
    return () => {
      on = false;
    };
  }, [runId, project, key]);
  return got;
}

/** The run's detail, for the files it changed and the agent's words at a gate; nothing where the node cannot give it. */
export function useDetail(project: string, runId: string, key: string): GateDetail | undefined {
  const api = useClient();
  const of = `${project}\n${runId}`;
  // The detail of another run (the window moved to one) is never shown for this one while it is read.
  const [got, setGot] = useState<{ of: string; detail: GateDetail | undefined }>();
  useEffect(() => {
    let on = true;
    api
      .detail(runId, undefined, project)
      .then((d) => on && setGot({ of, detail: d }))
      .catch(() => on && setGot({ of, detail: undefined }));
    return () => {
      on = false;
    };
  }, [of, key]);
  return got?.of === of ? got.detail : undefined;
}

function Typing() {
  return (
    <span class="tf-typing" role="img" aria-label="working">
      <i />
      <i />
      <i />
    </span>
  );
}

// A step's card.

const statusClass = (step: RunStep, stopped: boolean, asking = false) =>
  asking
    ? "waiting"
    : stopped
      ? "failed"
      : step.status === "rejected"
        ? "failed"
        : step.status === "running" && step.agentStopped !== undefined
          ? "waiting"
          : isAccepted(step)
            ? "accepted"
            : step.status;

// The files the run changed or kept, each opening in a window of its own on the right.

/** Where a file of a run opens: the run, its project and the window of changes it is read over. */
interface FileWhere {
  project: string;
  runId: string;
  since?: { node: string; attempt: number } | undefined;
}

const openFile = (at: FileWhere, path: string) =>
  openFileWindow(at.project, {
    run: at.runId,
    path,
    ...(at.since ? { since: at.since } : {}),
  });

/** A changed file: its path and what changed in it; a press opens it in its window. */
function FileRow(props: { at: FileWhere; file: ReviewFile }) {
  const { file } = props;
  const slash = file.path.lastIndexOf("/");
  return (
    <button
      type="button"
      class="tf-file"
      data-path={file.path}
      title={`Open ${file.path}`}
      onClick={() => openFile(props.at, file.path)}
    >
      <span class="p">
        {slash >= 0 ? <span class="ws-faint">{file.path.slice(0, slash + 1)}</span> : null}
        {file.path.slice(slash + 1)}
      </span>
      {file.binary ? <span class="l">binary</span> : null}
      {file.added ? <span class="a">+{file.added}</span> : null}
      {file.removed ? <span class="d">−{file.removed}</span> : null}
      {file.added === undefined && file.lines !== undefined ? (
        <span class="l">
          {file.lines} {file.lines === 1 ? "line" : "lines"}
        </span>
      ) : null}
    </button>
  );
}

function FileRows(props: { at: FileWhere; files: ReviewFile[]; id?: string }) {
  return (
    <div class="tf-files" id={props.id}>
      {props.files.map((f) => (
        <FileRow key={f.path} at={props.at} file={f} />
      ))}
    </div>
  );
}

/** The run's changed files from the node, each opening in its window. */
function ChangedFiles(props: { at: FileWhere; changes: RunChanges | undefined; id?: string }) {
  const { changes } = props;
  if (!changes) return <p class="ws-faint tf-small">Loading…</p>;
  if (changes.note) return <p class="ws-faint tf-small">{changes.note}</p>;
  if (changes.files.length === 0) return <p class="ws-faint tf-small">No changes yet.</p>;
  return (
    <>
      <FileRows at={props.at} files={changes.files} {...(props.id ? { id: props.id } : {})} />
      {changes.more > 0 ? <p class="ws-faint tf-small">…and {changes.more} more</p> : null}
    </>
  );
}

/** What steps kept with the run (a plan): a press opens one in its window; one with no file to read stays a name. */
function ArtifactChips(props: { at: FileWhere; artifacts: { name: string; fileId?: string }[] }) {
  if (props.artifacts.length === 0) return null;
  return (
    <div class="tf-arts" data-files="artifacts">
      {props.artifacts.map((a) =>
        a.fileId === undefined ? (
          <span key={a.name} class="tf-art">
            {a.name}
          </span>
        ) : (
          <button
            type="button"
            key={a.name}
            class="tf-art"
            data-file={a.fileId}
            title={`Open ${a.name}`}
            onClick={() => openFile(props.at, a.fileId ?? a.name)}
          >
            {a.name}
          </button>
        ),
      )}
    </div>
  );
}

/** Where the agent's words are cut until the person opens them: about a dozen lines. */
const LONG_WORDS = 700;

/** The agent's last message before the gate: what it asks the person to decide. Long, it opens on a press. */
function AgentWords(props: { text: string }) {
  const long = props.text.length > LONG_WORDS || props.text.split("\n").length > 14;
  const [all, setAll] = useState(false);
  return (
    <div class={`tf-words${long && !all ? " cut" : ""}`}>
      <div class="tf-words-text">
        <Markdown text={props.text} />
      </div>
      {long ? (
        <button type="button" class="tf-more" onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * What a gate asks to look at, for its card: the notes that lead into it, the person's comments so far and the files
 * changed since the gate before.
 */
export interface GateLook {
  notes: GateReview["notes"];
  /** The gate's comments: the ones the node recorded and this page's drafts. */
  comments: GateComment[];
  /** Nothing while the change windows are not read. */
  files: ReviewFiles | undefined;
  /** What the run's steps kept with it that can be read (a plan), the latest of each name. */
  artifacts: { name: string; fileId: string }[];
  /** The visit of a gate the attachments are shown against (`attachmentsSinceOf`). */
  artifactsSince: { node: string; attempt: number };
  /** The attempt of this gate the person sent back last, with what they said then. */
  previous?: { attempt: number; comments: GateComment[]; overall?: string };
  /** The commit the run is at: what an approval names. */
  head?: string;
  /** The pull request and checks of the run, from its `pr` and `ci` steps. */
  code?: GateCode;
  /** The checks a person overrode in the run (TASK-S8RK): what an approval goes past. */
  overrides?: GateOverride[];
  /** Files changed after the checks ran (an edit at the gate included): what the outdated checks did not see. */
  changedAfterChecks?: string[];
}

/**
 * At the next attempt of a gate: what the person sent the last one back with, each comment marked by whether its file
 * changed since (a sign it was taken up; the agent's own words say how).
 */
function PreviousComments(props: { project: string; runId: string; look: GateLook }) {
  const { previous } = props.look;
  if (previous === undefined) return null;
  const count = previous.comments.length + (previous.overall === undefined ? 0 : 1);
  return (
    <div class="tf-gcomments tf-gprev" id="tf-gate-previous" data-attempt={previous.attempt}>
      <div class="tf-rh">
        Sent back at attempt {previous.attempt}
        <span class="ws-faint"> · {count}</span>
      </div>
      {previous.overall === undefined ? null : (
        <p class="tf-gprev-all" data-overall="">
          <q>{previous.overall}</q>
        </p>
      )}
      {previous.comments.length > 0 ? (
        <CommentList
          comments={previous.comments}
          onOpen={(c) => openComment(props.project, props.runId, c, undefined)}
          mark={(c) => {
            const mark = sentBackMark(c, props.look.files, props.look.artifacts);
            return mark === undefined ? null : (
              <span
                class={`tf-gc-mark m-${mark}`}
                data-mark={mark}
                title={
                  mark === "changed"
                    ? "Its file changed since it was sent back"
                    : "Its file did not change since it was sent back"
                }
              >
                {mark === "changed" ? "changed since" : "not changed"}
              </span>
            );
          }}
        />
      ) : null}
    </div>
  );
}

/** Opens a comment's file in its window, at the comment's lines. */
export function openComment(
  project: string,
  runId: string,
  c: GateComment,
  files: ReviewFiles | undefined,
  /** Where a waiting gate shows the attachments from (`GateLook.artifactsSince`). */
  artifactsSince?: { node: string; attempt: number },
) {
  const since = commentSinceOf(c.path, files, artifactsSince);
  const ref: FileRef = { run: runId, path: c.path, ...(since ? { since } : {}) };
  openFileWindow(project, ref);
  showFilePlace({
    winId: fileWinId(ref),
    ...(c.from === undefined ? {} : { from: c.from, to: c.to ?? c.from }),
  });
}

/** The gate's comments in its card: each with its place, the text it quotes and what it says; a press shows it. */
function GateComments(props: { project: string; runId: string; look: GateLook }) {
  const { comments } = props.look;
  return (
    <div class="tf-gcomments" id="tf-gate-comments" data-count={comments.length}>
      <div class="tf-rh">
        Comments{comments.length > 0 ? <span class="ws-faint"> · {comments.length}</span> : null}
      </div>
      {comments.length === 0 ? (
        <p class="ws-faint tf-small">
          None yet. Open a file below and press a line's number, or select text, to comment.
        </p>
      ) : (
        <CommentList
          comments={comments}
          onOpen={(c) =>
            openComment(props.project, props.runId, c, props.look.files, props.look.artifactsSince)
          }
        />
      )}
    </div>
  );
}

/**
 * What a gate asks to look at: the notes of the steps that lead into it by the pipeline (one per branch after a join),
 * the person's comments, then the files changed since the gate before, and the ones changed earlier in the run on a
 * press.
 */
function GateReviewView(props: { project: string; runId: string; look: GateLook | undefined }) {
  const { look } = props;
  const notes = look?.notes ?? [];
  const [earlierOpen, setEarlierOpen] = useState(false);
  const files = look?.files;
  const recent = files?.files.filter((f) => !f.earlier) ?? [];
  const earlier = files?.files.filter((f) => f.earlier) ?? [];
  const since = files?.since ? { node: files.since.node, attempt: files.since.attempt } : undefined;
  return (
    <div class="tf-review" data-review="gate">
      {notes.length > 0 ? <div class="tf-rh">What to decide</div> : null}
      {notes.map((note) => (
        <div key={note.key} class="tf-note-of" data-note={`${note.step.slug}:${note.step.attempt}`}>
          {/* A step skipped on the way says which it was: its note is the person's reason, not the step's work. */}
          {notes.length > 1 || note.step.status === "skipped" ? (
            <div class="tf-note-from">
              {stepLabel(note.step)}
              {showAttempt(note.step) ? `, attempt ${note.step.attempt}` : ""}
            </div>
          ) : null}
          <AgentWords text={note.text} />
        </div>
      ))}
      <OverridesBlock overrides={look?.overrides} />
      {look?.code ? <GateCodeBlock code={look.code} head={look.head} /> : null}
      {look ? <PreviousComments project={props.project} runId={props.runId} look={look} /> : null}
      {look ? <GateComments project={props.project} runId={props.runId} look={look} /> : null}
      <div class="tf-rh">
        {files?.since ? `Changed since ${files.since.label}` : "Changed in this run"}
        {recent.length > 0 ? <span class="ws-faint"> · {recent.length}</span> : null}
      </div>
      {files?.note ? <p class="ws-faint tf-small">{files.note}</p> : null}
      {(look?.changedAfterChecks?.length ?? 0) > 0 ? (
        <p class="tf-small" id="tf-gate-after-checks">
          Changed after the checks ran:{" "}
          {look?.changedAfterChecks?.map((f, i) => (
            <span key={f}>
              {i > 0 ? ", " : ""}
              <code>{f}</code>
            </span>
          ))}
        </p>
      ) : null}
      {files?.runNote ? (
        <p class="ws-faint tf-small" data-note="earlier-work">
          {files.runNote}
        </p>
      ) : null}
      {files === undefined ? (
        <p class="ws-faint tf-small">Loading…</p>
      ) : recent.length === 0 && earlier.length === 0 && files.unreadable !== true ? (
        <p class="tf-small" data-empty="run">
          This run changed no file of its own: there is nothing new in it to approve.
        </p>
      ) : recent.length === 0 ? (
        <p class="ws-faint tf-small">
          {(look?.changedAfterChecks?.length ?? 0) > 0
            ? "No file changed in the steps since; the changes after the checks are below."
            : "No files changed."}
        </p>
      ) : (
        <FileRows
          at={{ project: props.project, runId: props.runId, since }}
          files={recent}
          id="tf-gate-files"
        />
      )}
      {earlier.length > 0 ? (
        <>
          <button
            type="button"
            class="tf-more"
            aria-expanded={earlierOpen}
            onClick={() => setEarlierOpen(!earlierOpen)}
          >
            {earlierOpen
              ? "Hide the files changed earlier"
              : `${earlier.length} more changed earlier in the run`}
          </button>
          {earlierOpen ? (
            <FileRows at={{ project: props.project, runId: props.runId }} files={earlier} />
          ) : null}
        </>
      ) : null}
      {look && look.artifacts.length > 0 ? (
        <>
          <div class="tf-rh">Artifacts</div>
          <ArtifactChips
            at={{ project: props.project, runId: props.runId, since: look.artifactsSince }}
            artifacts={look.artifacts}
          />
        </>
      ) : null}
    </div>
  );
}

/** The files a finished attempt changed, as chips; a press opens one in its window. */
function FileChips(props: { at: FileWhere; paths: string[] }) {
  if (props.paths.length === 0) return null;
  return (
    <div class="tf-arts" data-files="attempt">
      {props.paths.map((p) => (
        <button
          type="button"
          key={p}
          class="tf-art"
          data-file={p}
          title={`Open ${p}`}
          onClick={() => openFile(props.at, p)}
        >
          {p.slice(p.lastIndexOf("/") + 1)}
        </button>
      ))}
    </div>
  );
}

function CardView(props: {
  card: StepCard;
  log: FeedEntry[];
  view: FeedView;
  open: boolean;
  onToggle: () => void;
  now: number;
  tech: boolean;
  stopped: RunStep | null;
  agent: AgentView | undefined;
  project: string;
  /** For the gate that waits: what it asks to look at. */
  look?: GateLook | undefined;
  /** For the gate that waits: the last tests, as "tests 3 of 4". */
  tests?: string | undefined;
  /** For a finished agent attempt: the changed files it shows. */
  files?: string[] | undefined;
  /** The run's artifacts with their files: a gate lists a plan by name only, and opens it by the file found here. */
  known?: { name: string; fileId?: string }[] | undefined;
  /** The step asks the person a question (TASK-F8Y4): it waits for the answer, it does not work. */
  asking?: boolean | undefined;
  /** What waits for the person at this step, as a card with its buttons (the same card stands above the composer). */
  waiting?: ComponentChildren;
  /**
   * The attempt goes on the span of the attempt before it (the same step entered again after a failed check): no
   * plaque of its own, a divider that says why. The text of that divider.
   */
  cont?: string | undefined;
  /** The hue of the step's span (`stepHues`). */
  hue?: number | undefined;
  /** Reads the whole body of a call, for "Show all". */
  loadBody?: LoadBody | undefined;
  /** The step's latest attempt in the feed: a plugin's pages of the step stand only there. */
  latest?: boolean;
  /** The last attempt on this span (the head of a span of several): the plaque says how it stands. */
  last?: RunStep | undefined;
  /** What the person sent while the agent works this step: it stands at the end of its log until its turn. */
  queued?: Array<{ id: string; text: string }> | undefined;
  refOf: (el: HTMLElement | null) => void;
}) {
  const { card, log, view, now } = props;
  // A folded span keeps what it showed (a plugin's page, a scrolled log): folding hides it, it is not taken down.
  const [seen, setSeen] = useState(props.open);
  useEffect(() => {
    if (props.open) setSeen(true);
  }, [props.open]);
  const { step, runId } = card;
  const at: FileWhere = { project: props.project, runId };
  const arts = (
    <ArtifactChips
      at={at}
      artifacts={(step.artifacts ?? []).map((a) =>
        a.fileId !== undefined ? a : (props.known?.find((k) => k.name === a.name) ?? a),
      )}
    />
  );
  const stopped = props.stopped === step;
  const label = holderLabel(step);
  const asking = props.asking === true && !stopped;
  const meta = stopped
    ? [{ text: "agent stopped" }, ...cardMeta(step, now).slice(1)]
    : asking
      ? [{ text: "waits for your answer" }, ...cardMeta(step, now).slice(1)]
      : cardMeta(step, now);
  const id = cardIdOf(runId, step);
  const running = step.status === "running" && !stopped;
  const checkSource = { project: props.project, runId, node: step.slug, attempt: step.attempt };
  const checks = step.checks ?? [];
  // While the agent works, its checks are all ahead: the list shows once the engine is on them.
  const checksStarted = checks.some((c) => c.status !== "next");
  const calls = log.filter((e) => e.kind === "tool_call").length;
  const session =
    step.holder?.kind === "other_session" || step.holder?.kind === "delegate"
      ? step.holder.sessionId
      : step.holder?.kind === "this_session"
        ? props.agent?.name
        : undefined;
  const result = label === "agent" ? withoutDecisionHints(step.summary ?? "") : "";
  // The skills the attempt was given, by version (the run's feed lists them among what the step ran with).
  const skillsLine = step.params
    ?.find((p) => p.key === "skills")
    ?.value.split(", ")
    .map((item) => {
      const [ref = "", version = ""] = item.split(" ");
      return { ref, version, invoked: item.endsWith("(invoked)") };
    });
  const deep = (
    <div class="tf-deep">
      <span class="tf-tech">
        {[
          `${step.slug}:${step.attempt}`,
          session ? `conversation ${session}` : "",
          ...(step.params ?? []).map((p) => `${p.key} ${p.value}`),
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </div>
  );

  let body: ComponentChildren = null;
  if (label === "you") {
    const comment = step.summary ?? step.note;
    body = (
      <>
        {step.status === "waiting" ? (
          <>
            <div class="tf-sum">{step.prompt || "Waiting for your decision."}</div>
            {props.tests ? <div class="tf-small ws-faint">{props.tests}</div> : null}
            <GateReviewView project={props.project} runId={runId} look={props.look} />
          </>
        ) : (
          <div class="tf-decision">
            {step.status === "approved" ? "Approved" : "Sent back"}
            {step.holder?.kind === "human" && step.holder.decidedBy
              ? ` by ${step.holder.decidedBy}`
              : ""}
            {comment ? (
              <>
                : <q>{comment}</q>
              </>
            ) : null}
          </div>
        )}
        {step.status !== "waiting" && step.comments && step.comments.length > 0 ? (
          <div class="tf-gcomments tf-gsent" data-sent={`${step.slug}:${step.attempt}`}>
            <div class="tf-rh">
              Comments sent back<span class="ws-faint"> · {step.comments.length}</span>
            </div>
            <CommentList
              comments={gateCommentsOf(undefined, step.comments)}
              onOpen={(c) => openComment(props.project, runId, c, undefined)}
            />
          </div>
        ) : null}
        {arts}
        {props.tech ? deep : null}
      </>
    );
  } else if ((label === "command" || label === "kodel") && checks.length > 0) {
    body = (
      <>
        {/* A command step's summary is what it printed: its check shows that. */}
        <CheckList checks={checks} source={checkSource} bare={checks.length === 1} />
        {arts}
        {props.tech ? deep : null}
      </>
    );
  } else if (label === "command" || label === "kodel") {
    const c = step.check;
    const out = tail(c?.output ?? step.output);
    body = (
      <>
        <div class="tf-sum">
          {c ? (
            <>
              <span class="tf-mono">{c.command}</span>
              {c.exitCode === undefined ? " runs" : ` exited ${c.exitCode}`}
            </>
          ) : step.statusChange ? (
            `Task status: ${step.statusChange.from ?? "—"} → ${step.statusChange.to}`
          ) : null}
          {step.summary ? <> · {step.summary}</> : null}
        </div>
        {out ? <pre class="tf-out">{out}</pre> : null}
        {arts}
        {props.tech ? deep : null}
      </>
    );
  } else if (running) {
    // The step that runs reads as a chat: the person's and the agent's words and its calls as they come.
    body = (
      <>
        {log.length === 0 && !asking && !props.waiting ? (
          <div class="tf-tool faint">Starting…</div>
        ) : null}
        <StepLog log={log} view={view} tech={props.tech} live loadBody={props.loadBody} />
        {(props.queued ?? []).map((q) => (
          <div key={q.id} class="tf-queued">
            <div class="tf-msg you queued">{q.text}</div>
            <div class="tf-small ws-faint">Reaches the agent at the end of its turn</div>
          </div>
        ))}
        {asking || props.waiting ? null : log.at(-1)?.streaming ||
          step.agentStopped !== undefined ? null : (
          <div class="tf-tool faint">
            <Typing />
          </div>
        )}
        {checksStarted ? <CheckList checks={checks} source={checkSource} /> : null}
      </>
    );
  } else {
    const m = step.metrics;
    body = (
      <>
        {log.length > 0 ? (
          <StepLog log={log} view={view} tech={props.tech} loadBody={props.loadBody} />
        ) : null}
        {stopped ? (
          <div class="tf-sum tf-bad">
            The agent stopped: <span class="tf-mono">{props.agent?.state ?? "gone"}</span>
          </div>
        ) : null}
        {step.error?.message && !checks.some((c) => c.status === "failed") ? (
          <div class="tf-sum tf-bad">{step.error.message}</div>
        ) : null}
        {checks.length > 0 ? <CheckList checks={checks} source={checkSource} /> : null}
        <div class="tf-metrics">
          {m?.tokens !== undefined ? (
            <span>
              <b>{tokensText(m.tokens)}</b> tokens
            </span>
          ) : null}
          {m?.costUsd !== undefined ? (
            <span>
              <b>{costText(m.costUsd)}</b>
            </span>
          ) : null}
          {calls > 0 ? (
            <span>
              <b>{calls}</b> {calls === 1 ? "call" : "calls"}
            </span>
          ) : null}
          {m?.linesAdded !== undefined || m?.linesRemoved !== undefined ? (
            <span>
              <b>
                +{m?.linesAdded ?? 0} −{m?.linesRemoved ?? 0}
              </b>{" "}
              lines
            </span>
          ) : null}
          {m?.checks && checks.length === 0 ? (
            <span>
              checks{" "}
              <b>
                {m.checks.passed}/{m.checks.passed + m.checks.failed}
              </b>
            </span>
          ) : null}
        </div>
        {arts}
        <FileChips at={at} paths={props.files ?? []} />
        {skillsLine === undefined ? null : (
          <div class="tf-skills" data-skills={`${step.slug}:${step.attempt}`}>
            <span class="tf-rh">Skills</span>
            {skillsLine.map((s) => (
              <span class="ws-mono" key={s.ref} title={`version ${s.version}`}>
                {s.ref}
                {s.invoked ? " · invoked" : ""}
              </span>
            ))}
          </div>
        )}
        {result ? (
          <div class="tf-result" data-result={`${step.slug}:${step.attempt}`}>
            <div class="tf-rh">Result</div>
            <div class="tf-sum">
              <Markdown text={result} />
            </div>
          </div>
        ) : null}
        {props.tech ? deep : null}
      </>
    );
  }

  const st = statusClass(step, stopped, asking || props.waiting !== undefined);
  // The plaque of a span of several attempts says how the last one stands; the body is this attempt's.
  const lastAttempt = props.last;
  const plaqueSt = lastAttempt ? statusClass(lastAttempt, props.stopped === lastAttempt) : st;
  const head = (
    <button type="button" class="tf-ch" aria-expanded={props.open} onClick={props.onToggle}>
      <span class="tf-chev">▶</span>
      <span class={`tf-st ${plaqueSt}`}>
        {lastAttempt
          ? statusMark(lastAttempt)
          : stopped
            ? "✕"
            : step.agentStopped !== undefined
              ? "!"
              : statusMark(step)}
      </span>
      <span class="tf-name">{stepLabel(step)}</span>
      <PluginHeader view={step.plugin} />
      <span class="tf-holder">{label}</span>
      {showAttempt(lastAttempt ?? step) ? (
        <span class="tf-att">#{(lastAttempt ?? step).attempt}</span>
      ) : null}
      {props.waiting !== undefined ? <span class="tf-waitb">Waiting for you</span> : null}
      <span class="tf-meta">
        {lastAttempt !== undefined && isAccepted(lastAttempt) ? <span>{ACCEPTED}</span> : null}
        {meta.map((p) => (
          <span key={p.text} class={p.art ? "art" : undefined}>
            {p.text}
          </span>
        ))}
      </span>
    </button>
  );
  return (
    <section
      ref={props.refOf}
      class={`tf-card tf-span ${st}${props.open ? " open" : ""}${props.cont ? " cont" : ""}${label === "you" ? " gate" : ""}`}
      style={props.hue === undefined ? undefined : { "--st": `var(--st-${props.hue})` }}
      id={`tf-${id}`}
      data-card={`${step.slug}:${step.attempt}`}
      data-status={stopped ? "stopped" : step.status}
    >
      {props.cont ? (
        <div class="tf-attdiv">
          <button type="button" class="tf-attb" aria-expanded={props.open} onClick={props.onToggle}>
            <b>#{step.attempt}</b> {props.cont}
          </button>
          <span class="tf-meta">
            {meta.map((p) => (
              <span key={p.text} class={p.art ? "art" : undefined}>
                {p.text}
              </span>
            ))}
          </span>
        </div>
      ) : (
        head
      )}
      {seen || props.open ? (
        <div class={`tf-cb${running ? " chat" : ""}`} hidden={!props.open}>
          {label === "you" ? (
            <>
              {props.waiting !== undefined ? (
                <div class="tf-inline-wait tf-gate-card">
                  {body}
                  {props.waiting}
                </div>
              ) : (
                body
              )}
              {/* The conversation at the gate: under its decision card, in the order it was said. */}
              {log.length > 0 ? (
                <StepLog log={log} view={view} tech={props.tech} loadBody={props.loadBody} />
              ) : null}
            </>
          ) : (
            <>
              {body}
              {props.waiting !== undefined ? (
                <div class="tf-inline-wait">{props.waiting}</div>
              ) : null}
            </>
          )}
          <PluginStepFeed view={step.plugin} />
          {/* A plugin's pages are found by the step's name: they stand once, in the step's latest attempt. */}
          {props.latest !== false ? (
            <StepPlaces project={props.project} runId={runId} step={step.slug} />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A step's log: the agent's lines of the attempt, the person's words among them. A worker of a fork (a subagent that
 * took the step) is the step: its own log is shown as the step's, not as a card in it.
 */
function StepLog(props: {
  log: FeedEntry[];
  view: FeedView;
  tech: boolean;
  live?: boolean;
  loadBody?: LoadBody | undefined;
}) {
  const { view } = props;
  const workers = props.log.filter((e) => e.kind === "subagent" && view.subagents[e.id]?.worker);
  const source = { bodies: view.bodies, subagents: view.subagents };
  if (workers.length === 1 && props.log.every((e) => e.kind === "subagent" || e.kind === "note")) {
    const w = workers[0] as FeedEntry;
    const sub = view.subagents[w.id] as SubagentView;
    return (
      <>
        {sub.prompt ? (
          <div class="tf-tool faint">
            <span class="o">Worker · {sub.title}</span>
          </div>
        ) : null}
        <LogList
          log={sub.log}
          source={{ bodies: sub.bodies, subagents: sub.subagents ?? {} }}
          tech={props.tech}
          live={sub.status === "running"}
          loadBody={props.loadBody}
        />
        {sub.summary ? (
          <div class="tf-result">
            <div class="tf-rh">Worker's result</div>
            <div class="tf-sum">
              <Markdown text={withoutDecisionHints(sub.summary)} />
            </div>
          </div>
        ) : null}
      </>
    );
  }
  return (
    <LogList
      log={props.log}
      source={source}
      tech={props.tech}
      live={props.live === true}
      loadBody={props.loadBody}
    />
  );
}

/**
 * The card of one visit of a plugin's step (TASK-RDET): its attempts in one card. The header says how the visit stands
 * now (the plugin's status, the fix it is at, the time); the body goes through the attempts in order, each with the
 * agent's lines, the plugin's rows and the verdicts that ended it, then what the latest waits for.
 */
export function PluginCardView(props: {
  attempts: VisitAttempt[];
  /** The card's id: its first attempt's. */
  id: string;
  view: FeedView;
  open: boolean;
  onToggle: () => void;
  now: number;
  tech: boolean;
  stopped: RunStep | null;
  agent: AgentView | undefined;
  project: string;
  filesOf: (id: string) => string[] | undefined;
  known?: { name: string; fileId?: string }[] | undefined;
  asking?: boolean | undefined;
  refOf: (el: HTMLElement | null) => void;
}) {
  const { attempts, view, now } = props;
  const latest = attempts.at(-1);
  if (latest === undefined) return null;
  const { step, runId } = latest.card;
  const log = latest.log;
  const steps = attempts.map((a) => a.card.step);
  const at: FileWhere = { project: props.project, runId };
  const stopped = props.stopped === step;
  const asking = props.asking === true && !stopped;
  const counted = visitStep(steps) ?? step;
  const meta = stopped
    ? [{ text: "agent stopped" }, ...cardMeta(counted, now).slice(1)]
    : asking
      ? [{ text: "waits for your answer" }, ...cardMeta(counted, now).slice(1)]
      : cardMeta(counted, now);
  const running = step.status === "running" && !stopped;
  // An accepted step was not fixed: its line says so, and the check who accepted it.
  const fix = isAccepted(step) ? undefined : fixLabel(visitFix(steps), step.status);
  const first = steps[0] ?? step;
  const waiting = step.plugin?.waiting;
  const agentBusy = log.some((e) => e.pending === true || e.streaming === true);
  const session =
    step.holder?.kind === "other_session" || step.holder?.kind === "delegate"
      ? step.holder.sessionId
      : step.holder?.kind === "this_session"
        ? props.agent?.name
        : undefined;

  return (
    <section
      ref={props.refOf}
      class={`tf-card prc ${statusClass(step, stopped, asking)}${props.open ? " open" : ""}`}
      id={`tf-${props.id}`}
      data-card={`${first.slug}:${first.attempt}`}
      data-attempts={steps.map((s) => s.attempt).join(",")}
      data-status={stopped ? "stopped" : step.status}
    >
      <button type="button" class="tf-ch" aria-expanded={props.open} onClick={props.onToggle}>
        <span class="tf-chev">▶</span>
        <span class={`tf-st ${statusClass(step, stopped, asking)}`}>
          {stopped ? "✕" : step.agentStopped !== undefined ? "!" : statusMark(step)}
        </span>
        <span class="tf-name">{stepLabel(step)}</span>
        <span class="tf-holder">{holderLabel(step)}</span>
        <span class="tf-meta">
          <PluginHeader view={step.plugin ?? steps.findLast((s) => s.plugin?.status)?.plugin} />
          {fix ? (
            <span class={`prc-fix${step.status === "passed" ? " prc-fix--done" : ""}`}>{fix}</span>
          ) : null}
          {meta.map((p) => (
            <span key={p.text} class={p.art ? "art" : undefined}>
              {p.text}
            </span>
          ))}
        </span>
      </button>
      {props.open ? (
        <div class={`tf-cb${running ? " chat" : ""}`}>
          {attempts.map((a, i) => (
            <PluginAttemptView
              key={a.card.entry.id}
              attempt={a}
              last={i === attempts.length - 1}
              view={view}
              tech={props.tech}
              at={at}
              files={props.filesOf(a.card.entry.id)}
            />
          ))}
          {stopped ? (
            <div class="tf-sum tf-bad">
              The agent stopped: <span class="tf-mono">{props.agent?.state ?? "gone"}</span>
            </div>
          ) : null}
          {step.plugin && waiting ? (
            <PluginWaitLine view={step.plugin} now={now} agentIdle={!agentBusy} />
          ) : null}
          {running && waiting === undefined && step.plugin?.env === undefined ? (
            asking ? (
              <div class="tf-tool faint">Waits for your answer below.</div>
            ) : log.at(-1)?.streaming || step.agentStopped !== undefined ? null : (
              <div class="tf-tool faint">{log.length === 0 ? "Starting…" : <Typing />}</div>
            )
          ) : null}
          {step.plugin ? <PluginEnvBox view={step.plugin} now={now} /> : null}
          <PluginOthers view={step.plugin} />
          <ArtifactChips
            at={at}
            artifacts={(step.artifacts ?? []).map((a) =>
              a.fileId !== undefined ? a : (props.known?.find((k) => k.name === a.name) ?? a),
            )}
          />
          {props.tech ? (
            <div class="tf-deep">
              <span class="tf-tech">
                {[
                  steps.map((s) => `${s.slug}:${s.attempt}`).join(", "),
                  session ? `conversation ${session}` : "",
                  ...(step.params ?? []).map((p) => `${p.key} ${p.value}`),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
          ) : null}
          <StepPlaces project={props.project} runId={runId} step={step.slug} />
        </div>
      ) : null}
    </section>
  );
}

/** How many of the agent's lines a finished attempt of a visit shows before "Show earlier". */
const LOG_TAIL = 30;

/** One attempt in a visit's card: its lines, the agent's note, the verdicts, the engine's own checks and the files. */
function PluginAttemptView(props: {
  attempt: VisitAttempt;
  last: boolean;
  view: FeedView;
  tech: boolean;
  at: FileWhere;
  files: string[] | undefined;
}) {
  const { step, runId } = props.attempt.card;
  const [all, setAll] = useState(false);
  const lines = attemptLines(step.plugin, props.attempt.log);
  const active = step.status === "running" || step.status === "waiting";
  // A finished attempt keeps the last part of the agent's log, as a card does.
  const entries = lines.filter((l) => l.kind === "entry").length;
  const hide = active || all ? 0 : Math.max(0, entries - LOG_TAIL);
  let skipped = 0;
  const shown = lines.filter((l) => l.kind !== "entry" || ++skipped > hide);
  const note = withoutDecisionHints(step.summary ?? "");
  const checks = engineChecks(step);
  const verdicts = step.plugin?.verdicts?.length ?? 0;
  const source = { project: props.at.project, runId, node: step.slug, attempt: step.attempt };
  const error =
    step.error?.message && verdicts === 0 && !checks.some((c) => c.status === "failed")
      ? step.error.message
      : undefined;
  return (
    <>
      {hide > 0 ? (
        <button type="button" class="tf-more" onClick={() => setAll(true)}>
          Show {hide} earlier
        </button>
      ) : null}
      <PluginAttempt
        step={step}
        lines={shown}
        say={
          !active && note ? (
            <div class="prc-say" data-result={`${step.slug}:${step.attempt}`}>
              <Markdown text={note} />
            </div>
          ) : undefined
        }
        entry={(e) => <Line entry={e} source={props.view} tech={props.tech} />}
      />
      {error ? <div class="tf-sum tf-bad">{error}</div> : null}
      {checks.length > 0 && (!active || checks.some((c) => c.status !== "next")) ? (
        <CheckList checks={checks} source={source} />
      ) : null}
      <FileChips at={props.at} paths={props.files ?? []} />
    </>
  );
}

// The pinned bar above the composer.

/**
 * The gate the run waits at, pinned above the composer as one bar: its name and the decision's buttons. What to look
 * at is in the gate's card of the feed, which is open while the gate waits, and the comments are made in the windows
 * of the files. Send back and Approve open a confirmation here: every comment of the gate, an overall comment and
 * "Are you sure?"; an Approve with comments says there whether they go to the agent or are deleted. The drafts are
 * recorded at the gate only when the person confirms.
 */
function GatePin(props: {
  project: string;
  runId: string;
  gate: PendingGate;
  decision: DecisionRef;
  /** Where the gate's draft is kept (`reviewDraftKey`). */
  draftKey: string;
  /** Every comment of the gate: the ones the node recorded and this page's drafts. */
  comments: GateComment[];
  onOpen: (c: GateComment) => void;
  canDecide: boolean;
  notify: Notify;
  onDecided: () => void;
  /** A comment the node recorded was taken out: the gate's comments are read again. */
  onCommentsChanged: () => void;
  /** The commit the person is shown: the approval names it. */
  head?: string | undefined;
  /** The gate's detail is read at the attempt that waits: Approve waits for it. */
  shown: boolean;
  /** Checks run again at the gate (TASK-S8RK): the gate is decided once they are done. */
  rerunning?: boolean;
  /** Runs the outdated checks again instead of approving past them ("Re-run first"). */
  onRerunFirst?: (() => void) | undefined;
  /** How many checks are outdated at the gate: the Approve panel says a reason is asked next. */
  outdated?: number;
  /** What the run's last Approve leads to, in one line. */
  ends?: string | undefined;
}) {
  const flow = useGateDecide({
    ...(props.outdated === undefined ? {} : { outdated: props.outdated }),
    ...(props.head === undefined ? {} : { head: props.head }),
    shown: props.shown,
    project: props.project,
    runId: props.runId,
    slug: props.gate.slug,
    decision: props.decision,
    draftKey: props.draftKey,
    comments: props.comments,
    notify: props.notify,
    onDecided: () => props.onDecided(),
    onCommentsChanged: props.onCommentsChanged,
  });
  const { busy } = flow;
  const cannot = props.canDecide ? undefined : CANNOT_DECIDE;
  return (
    <div class="tf-pin gate" id="tf-pin-gate" data-gate={props.gate.slug}>
      <div class="tf-pin-bar">
        <span class="tf-st waiting">!</span>
        <span class="tf-pin-name" title={props.gate.name}>
          Waiting for you: <b>{props.gate.name}</b>
        </span>
        {flow.opening !== undefined ? null : (
          <span class="tf-pin-acts">
            <button
              type="button"
              class="ws-btn"
              id="tf-gate-reject"
              disabled={busy || cannot !== undefined}
              title={cannot ?? "Send it back to the agent, with the comments"}
              onClick={() => flow.open("reject")}
            >
              Send back
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-gate-approve"
              disabled={busy || cannot !== undefined || !props.shown || props.rerunning === true}
              title={
                cannot ??
                (props.rerunning === true
                  ? "Wait for the re-run"
                  : props.shown
                    ? "Approve the gate"
                    : NOT_SHOWN_YET)
              }
              onClick={() => flow.open("approve")}
            >
              Approve
            </button>
          </span>
        )}
      </div>
      {props.ends === undefined ? null : (
        <div class="tf-pin-why" id="tf-gate-ends">
          {props.ends}
        </div>
      )}
      <GateConfirm
        flow={flow}
        comments={props.comments}
        onOpen={props.onOpen}
        {...(props.onRerunFirst === undefined ? {} : { onRerunFirst: props.onRerunFirst })}
      />
    </div>
  );
}

/** The pin of a run whose agent ended its turn without handing in its step: the person writes to it below. */
function IdlePin(props: { step: RunStep; reason: string | undefined }) {
  const { step, reason } = props;
  return (
    <div class="tf-pin" id="tf-pin-idle">
      <div class="tf-pin-top">
        <span class="tf-st waiting">!</span>
        <b>{agentStoppedWords(step)}</b>
      </div>
      <div class="tf-pin-why">
        The agent ended its turn without handing in {stepLabel(step)}
        {showAttempt(step) ? `, attempt ${step.attempt}` : ""}, and nothing wakes it. Tell it what
        to do next below.
      </div>
      {reason ? (
        <div class="tf-pin-why" id="tf-pin-idle-reason">
          Its last error: <code>{reason}</code>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A live agent that another kodel than the node's started (F35): it goes on with that program, kodel's tools included, until it is
 * stopped and started again. The person picks the moment: Stop agent here, then Restart agent on the pin that follows.
 */
function OutdatedPin(props: {
  project: string;
  runId: string;
  build: string;
  canStop: boolean;
  notify: Notify;
}) {
  return (
    <div class="tf-pin" id="tf-pin-outdated">
      <div class="tf-pin-top">
        <span class="tf-st waiting">↻</span>
        <b>The agent runs another kodel</b>
        <span class="ws-faint tf-mono">{props.build}</span>
      </div>
      <div class="tf-pin-why">
        It goes on with the kodel it was started with, not this node's. To use this node's, stop it
        and press Restart agent: it starts again in a new conversation, at the step the run is at.
      </div>
      <div class="tf-pin-acts">
        <StopAgent
          project={props.project}
          runId={props.runId}
          allowed={props.canStop}
          notify={props.notify}
        />
      </div>
    </div>
  );
}

/**
 * A run that stopped and waits for the person to go on: why, as the engine says it, and Resume, the same decision as
 * `kodel resume` (asked first, then confirmed).
 */
function PausePin(props: {
  project: string;
  runId: string;
  pause: DecisionRef;
  canDecide: boolean;
  /** The node can override a check (`kodel run override`, TASK-S8RK). */
  canOverride: boolean;
  /** The node can skip a step at a pause (`kodel run skip`, TASK-S8RK). */
  canSkip: boolean;
  notify: (text: string, ok: boolean) => void;
  onResumed: () => void;
}) {
  const api = useClient();
  const [asked, setAsked] = useState<{ flow: number; questions: string[] } | undefined>();
  const [busy, setBusy] = useState(false);
  const [overriding, setOverriding] = useState(false);
  const [skip, setSkip] = useState<SkipState | undefined>();
  const askSkip = async () => {
    setBusy(true);
    try {
      const check = await api.skipCheck(props.runId, { pause: props.pause.node }, props.project);
      setSkip(check.ok ? { check, reason: "" } : { refused: check.reason });
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const ask = async () => {
    setBusy(true);
    try {
      const { flow, result } = await api.check(
        props.runId,
        props.pause,
        "resume",
        undefined,
        undefined,
        props.project,
      );
      if (!result.ok) {
        props.notify(result.message, false);
        return;
      }
      setAsked({ flow, questions: result.questions });
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const resume = async () => {
    if (!asked) return;
    setBusy(true);
    try {
      const outcome = await api.decide(props.runId, asked.flow, props.project);
      props.notify(outcome.message, outcome.ok);
      setAsked(undefined);
      props.onResumed();
    } catch (e) {
      props.notify((e as Error).message, false);
      setAsked(undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-pin" id="tf-pin-pause">
      <div class="tf-pin-top">
        <span class="tf-st waiting">‖</span>
        <b>The run is paused</b>
      </div>
      {props.pause.prompt ? <div class="tf-pin-why">{props.pause.prompt}</div> : null}
      {asked && asked.questions.length > 0 ? (
        <ul class="tf-pin-why tf-pin-q" id="tf-resume-questions">
          {asked.questions.map((q) => (
            <li key={q}>{q}</li>
          ))}
        </ul>
      ) : null}
      {skip && "refused" in skip ? (
        <div class="tf-pin-why tf-bad" id="tf-skip-refused">
          Can't skip: {skip.refused}
        </div>
      ) : null}
      <div class="tf-pin-acts">
        {!props.canDecide ? (
          <span class="tf-note">This device may not resume the run.</span>
        ) : overriding || (skip && "check" in skip) ? null : asked ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setAsked(undefined)}
            >
              Cancel
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-resume-confirm"
              disabled={busy}
              onClick={() => void resume()}
            >
              Resume now
            </button>
          </>
        ) : (
          <>
            {props.canOverride ? (
              <button
                type="button"
                class="ws-btn"
                id="tf-override"
                disabled={busy}
                onClick={() => setOverriding(true)}
              >
                Override check…
              </button>
            ) : null}
            {props.canSkip ? (
              <button
                type="button"
                class="ws-btn"
                id="tf-skip"
                disabled={busy}
                onClick={() => void askSkip()}
              >
                Skip step…
              </button>
            ) : null}
            <button
              type="button"
              class="ws-btn primary"
              id="tf-resume"
              disabled={busy}
              onClick={() => void ask()}
            >
              Resume
            </button>
          </>
        )}
      </div>
      {overriding && props.canDecide ? (
        <OverrideFlow
          project={props.project}
          runId={props.runId}
          ask={{ pause: props.pause.node }}
          notify={props.notify}
          onCancel={() => setOverriding(false)}
          onDone={() => {
            setOverriding(false);
            props.onResumed();
          }}
        />
      ) : null}
      {skip && "check" in skip ? (
        <SkipStep
          project={props.project}
          runId={props.runId}
          state={skip}
          set={setSkip}
          notify={props.notify}
          onSkipped={props.onResumed}
        />
      ) : null}
    </div>
  );
}

/** Skip step at a pause (TASK-S8RK): what the step is checked, then a reason. */
type SkipState =
  | { check: Extract<RunSkipCheckView, { ok: true }>; reason: string; error?: string }
  | { refused: string };

/**
 * The confirmation of a skip: the step, the person's reason (kept with the run), where the run goes next and what
 * later stands on the step, before anything is written.
 */
function SkipStep(props: {
  project: string;
  runId: string;
  state: Extract<SkipState, { check: unknown }>;
  set: (state: SkipState | undefined) => void;
  notify: (text: string, ok: boolean) => void;
  onSkipped: () => void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const { check, reason, error } = props.state;
  const skip = async () => {
    setBusy(true);
    try {
      const result = await api.skip(props.runId, check.flow, reason.trim(), props.project);
      if (result.status === "refused") {
        props.set({ ...props.state, error: result.reason });
        return;
      }
      props.notify(`Skipped ${check.node}`, true);
      props.set(undefined);
      props.onSkipped();
    } catch (e) {
      props.set({ ...props.state, error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const readers = check.readers;
  return (
    <div class="tf-skip" id="tf-skip-confirm">
      <div class="tf-pin-top">
        <b>Skip {check.node}?</b>
      </div>
      <label class="tf-pin-label" for="tf-skip-reason">
        Reason (saved to history)
      </label>
      <textarea
        id="tf-skip-reason"
        class="tf-pin-text"
        rows={2}
        value={reason}
        placeholder="Checked by hand"
        {...PLAIN_TEXT}
        onInput={(e) => props.set({ check, reason: (e.target as HTMLTextAreaElement).value })}
      />
      <div class="tf-pin-why">
        Next: {check.next}.{" "}
        {check.attachments.length > 0
          ? `${check.node} keeps ${check.attachments.join(", ")}; no new version will come. `
          : ""}
        {readers.length === 0 ? `No later step depends on ${check.node}.` : "Later steps read it:"}
      </div>
      {readers.length > 0 ? (
        <ul class="tf-pin-why tf-pin-q tf-skip-warn" id="tf-skip-readers">
          {readers.map((r) => (
            <li key={r.node}>
              {r.node} reads {r.reads.join(", ")}
            </li>
          ))}
        </ul>
      ) : null}
      {check.pause === "stop" ? (
        <div class="tf-pin-why" id="tf-skip-stops">
          The run stops again after {check.node}.
        </div>
      ) : null}
      {error ? <div class="tf-pin-why tf-bad">{error}</div> : null}
      <div class="tf-pin-acts">
        <button type="button" class="ws-btn" disabled={busy} onClick={() => props.set(undefined)}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="tf-skip-go"
          disabled={busy || reason.trim() === ""}
          title={reason.trim() === "" ? "Say why first" : undefined}
          onClick={() => void skip()}
        >
          Skip step
        </button>
      </div>
    </div>
  );
}

/**
 * A run whose state was changed outside kodel: nothing moves it until a person accepts the state as it is now
 * (`kodel ack`). The pin says so; "Show and accept the changes" shows the state as it reads now and accepts it.
 */
function HandEditPin(props: {
  project: string;
  runId: string;
  prompt: string | undefined;
  canAck: boolean;
  notify: (text: string, ok: boolean) => void;
  onAccepted: () => void;
}) {
  const api = useClient();
  const [shown, setShown] = useState<{ flow: number; look: HandEditLook } | undefined>();
  const [note, setNote] = useDraft(
    `hand-edit.${props.project}.${props.runId}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    try {
      setShown(await api.checkAck(props.runId, props.project));
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const accept = async () => {
    if (!shown) return;
    setBusy(true);
    try {
      await api.ack(props.runId, shown.flow, note.trim(), props.project);
      props.notify(`Accepted the state of ${props.runId} as it is now`, true);
      setNote("");
      setShown(undefined);
      props.onAccepted();
    } catch (e) {
      props.notify((e as Error).message, false);
      setShown(undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-pin err" id="tf-pin-hand-edit">
      <div class="tf-pin-top">
        <span class="tf-st failed">!</span>
        <b>Its state was changed outside kodel</b>
      </div>
      <div class="tf-pin-why">
        {props.prompt ??
          "Files of this run are not as kodel wrote them. Nothing moves the run until you accept them as they are now."}
      </div>
      {shown ? (
        <div class="tf-hand-edit" id="tf-hand-edit-look">
          <p class="tf-small">{shown.look.message}</p>
          <p class="tf-small">
            Status: <b>{shown.look.status}</b>
            {shown.look.at.length > 0 ? <> · at {shown.look.at.join(", ")}</> : null}
          </p>
          <details>
            <summary class="tf-small">The state as it reads now</summary>
            <pre class="tf-out tf-hand-edit-state">{shown.look.state}</pre>
          </details>
          <input
            class="tf-hand-edit-note"
            type="text"
            value={note}
            placeholder="What you changed (optional)"
            aria-label="What you changed"
            onInput={(e) => setNote((e.target as HTMLInputElement).value)}
          />
        </div>
      ) : null}
      <div class="tf-pin-acts">
        {!props.canAck ? (
          <span class="tf-note">
            Accept it at the node's machine: <code>kodel ack {props.runId}</code>
          </span>
        ) : shown ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setShown(undefined)}
            >
              Cancel
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-hand-edit-accept"
              disabled={busy}
              onClick={accept}
            >
              Accept the state as it is now
            </button>
          </>
        ) : (
          <button
            type="button"
            class="ws-btn primary"
            id="tf-hand-edit-show"
            disabled={busy}
            onClick={look}
          >
            Show and accept the changes
          </button>
        )}
      </div>
    </div>
  );
}

function AgentPin(props: {
  step: RunStep;
  agent: AgentView;
  canCancel: boolean;
  onCancel: () => void;
  /** Where the node can start the agent again (`canRestartAgent`); absent: the button says it cannot. */
  restart?: { runId: string; project: string; notify: (text: string, ok: boolean) => void };
  /** The cancel of the run, once pressed. */
  children?: ComponentChildren;
}) {
  const { step, agent } = props;
  return (
    <div class="tf-pin err" id="tf-pin-agent">
      <div class="tf-pin-top">
        <span class="tf-st failed">✕</span>
        <b>The agent stopped</b>
        <span class="ws-faint">
          · {stepLabel(step)}
          {showAttempt(step) ? `, attempt ${step.attempt}` : ""}
        </span>
      </div>
      <div class="tf-pin-why tf-mono">
        {agent.name} {agent.state}
        {agent.engine ? ` · ${agent.engine}` : ""}
      </div>
      <div class="tf-pin-acts">
        {props.restart === undefined ? (
          <span class="tf-note">Restarting an agent needs a newer node.</span>
        ) : null}
        <button
          type="button"
          class="ws-btn danger"
          disabled={!props.canCancel}
          onClick={props.onCancel}
        >
          Cancel run
        </button>
        {props.restart === undefined ? (
          <button
            type="button"
            class="ws-btn primary"
            id="tf-agent-restart"
            disabled
            title="This node cannot restart a run's agent yet"
          >
            Restart agent
          </button>
        ) : (
          // The agent starts again on this step, in a new conversation told to go on with the run (F8).
          <RestartButton
            runId={props.restart.runId}
            project={props.restart.project}
            notify={props.restart.notify}
            class="ws-btn primary"
          />
        )}
      </div>
      {props.children}
    </div>
  );
}

// The run's panel.

const PALETTE = ["var(--ws-mgr)", "var(--ws-run)", "var(--ws-accent)", "var(--ws-done)"];

/** Where the rail may mark a future step to be skipped (TASK-S8RK): the node allows it and the run goes on. */
export interface RailSkip {
  project: string;
  runId: string;
  notify: (text: string, ok: boolean) => void;
  onChanged: () => void;
}

export function Rail(props: { items: RailItem[]; onGo: (step: RunStep) => void; skip?: RailSkip }) {
  const [open, setOpen] = useState<string | undefined>();
  return (
    <div class="tf-rail" id="tf-rail">
      {props.items.map((r) => {
        // A future step: Skip… marks it to be skipped when the run comes to it. A marked step, a past one included
        // (its next entry along a rework edge is skipped), reads Will skip and opens its mark with Undo.
        const markable =
          props.skip !== undefined &&
          (r.skipMark !== undefined || (r.noSkip !== true && (r.todo || r.ahead === true)));
        const shown = open === r.key && props.skip !== undefined;
        return (
          <Fragment key={r.key}>
            <button
              type="button"
              class={`tf-ri${r.current ? " cur" : ""}${r.todo ? " todo" : ""}${markable ? " markable" : ""}${shown ? " open" : ""}`}
              data-go={r.key}
              disabled={r.todo && !markable}
              aria-expanded={markable ? shown : undefined}
              title={markable && r.skipMark === undefined ? "Skip…" : undefined}
              onClick={() => (markable ? setOpen(shown ? undefined : r.key) : props.onGo(r.step))}
            >
              <span
                class={`tf-st ${r.step.status === "rejected" ? "failed" : isAccepted(r.step) ? "accepted" : r.step.status}`}
              >
                {statusMark(r.step)}
              </span>
              <span class="n">
                {r.label}
                {r.attempt !== undefined ? <small> · {r.attempt}</small> : null}
              </span>
              <span class="m">
                {r.skipMark !== undefined ? (
                  <span class="pl-badge tf-will-skip">Will skip</span>
                ) : markable ? (
                  <span class="tf-ri-skip">Skip…</span>
                ) : (
                  r.meta
                )}
              </span>
            </button>
            {shown && props.skip !== undefined ? (
              <RailSkipMenu
                item={r}
                at={props.skip}
                nameOf={(slug) => props.items.find((i) => i.step.slug === slug)?.label ?? slug}
                onClose={() => setOpen(undefined)}
                onGo={r.todo ? undefined : () => props.onGo(r.step)}
              />
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}

type RailSkipState =
  | { status: "loading" }
  | { status: "refused"; reason: string }
  | {
      status: "ready";
      check: Extract<RunSkipMarkCheckView, { ok: true }>;
      reason: string;
      error?: string;
    };

/**
 * Under a future step of the rail: mark it to be skipped when the run comes to it, with a reason (kept with the run),
 * where the run goes instead and what later reads the step; or, for a marked step, its reason and Undo.
 */
function RailSkipMenu(props: {
  item: RailItem;
  at: RailSkip;
  /** A step's name on the rail, by its slug. */
  nameOf: (slug: string) => string;
  onClose: () => void;
  /** A marked step that has run: open its last attempt. */
  onGo?: () => void;
}) {
  const api = useClient();
  const { item, at } = props;
  const slug = item.step.slug;
  const [state, setState] = useState<RailSkipState>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (item.skipMark !== undefined) return;
    let on = true;
    api
      .skipMarkCheck(at.runId, slug, at.project)
      .then((check) => {
        if (!on) return;
        setState(
          check.ok
            ? { status: "ready", check, reason: "" }
            : { status: "refused", reason: check.reason },
        );
      })
      .catch((e: Error) => on && setState({ status: "refused", reason: e.message }));
    return () => {
      on = false;
    };
  }, [api, at.runId, at.project, slug, item.skipMark]);
  const undo = async () => {
    setBusy(true);
    try {
      const result = await api.clearSkipMark(at.runId, slug, at.project);
      if (result.status === "refused") at.notify(result.reason, false);
      else {
        at.notify(`${item.label} will run`, true);
        props.onClose();
        at.onChanged();
      }
    } catch (e) {
      at.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const mark = async (ready: Extract<RailSkipState, { status: "ready" }>) => {
    setBusy(true);
    try {
      const result = await api.skip(at.runId, ready.check.flow, ready.reason.trim(), at.project);
      if (result.status === "refused") {
        setState({ ...ready, error: result.reason });
        return;
      }
      at.notify(`${item.label} will be skipped`, true);
      props.onClose();
      at.onChanged();
    } catch (e) {
      setState({ ...ready, error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  if (item.skipMark !== undefined) {
    return (
      <div class="tf-skip tf-rail-skip" id="tf-rail-skip">
        <div class="tf-pin-top">
          <b>Will skip {item.label}</b>
        </div>
        <div class="tf-pin-why">{item.skipMark}</div>
        <div class="tf-pin-acts">
          <button type="button" class="ws-btn" disabled={busy} onClick={props.onClose}>
            Close
          </button>
          {props.onGo !== undefined ? (
            <button type="button" class="ws-btn" disabled={busy} onClick={props.onGo}>
              Open step
            </button>
          ) : null}
          <button
            type="button"
            class="ws-btn primary"
            id="tf-rail-skip-undo"
            disabled={busy}
            onClick={() => void undo()}
          >
            Undo
          </button>
        </div>
      </div>
    );
  }
  if (state.status === "loading") {
    return (
      <div class="tf-skip tf-rail-skip" id="tf-rail-skip">
        <span class="ws-faint tf-small">Checking…</span>
      </div>
    );
  }
  if (state.status === "refused") {
    return (
      <div class="tf-skip tf-rail-skip" id="tf-rail-skip">
        <div class="tf-pin-why tf-bad" id="tf-rail-skip-refused">
          Can't skip: {state.reason}
        </div>
        <div class="tf-pin-acts">
          <button type="button" class="ws-btn" onClick={props.onClose}>
            Close
          </button>
          {props.onGo !== undefined ? (
            <button type="button" class="ws-btn" onClick={props.onGo}>
              Open step
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  const { check, reason, error } = state;
  return (
    <div class="tf-skip tf-rail-skip" id="tf-rail-skip">
      <div class="tf-pin-top">
        <b>Skip {item.label}</b>
      </div>
      <label class="tf-pin-label" for="tf-rail-skip-reason">
        Reason (saved to history)
      </label>
      <textarea
        id="tf-rail-skip-reason"
        class="tf-pin-text"
        rows={2}
        value={reason}
        placeholder="One-line fix"
        {...PLAIN_TEXT}
        onInput={(e) => setState({ ...state, reason: (e.target as HTMLTextAreaElement).value })}
      />
      <div class="tf-pin-why">
        Goes straight to {props.nameOf(check.next)}. Undo any time before it starts.
      </div>
      {check.readers.length > 0 ? (
        <ul class="tf-pin-why tf-pin-q tf-skip-warn" id="tf-rail-skip-readers">
          {check.readers.map((r) => (
            <li key={r.node}>
              {r.node} reads {r.reads.join(", ")}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <div class="tf-pin-why tf-bad">{error}</div> : null}
      <div class="tf-pin-acts">
        <button type="button" class="ws-btn" disabled={busy} onClick={props.onClose}>
          Cancel
        </button>
        {props.onGo !== undefined ? (
          // A step that ran before: its last attempt is still a click away.
          <button type="button" class="ws-btn" disabled={busy} onClick={props.onGo}>
            Open step
          </button>
        ) : null}
        <button
          type="button"
          class="ws-btn primary"
          id="tf-rail-skip-go"
          disabled={busy || reason.trim() === ""}
          title={reason.trim() === "" ? "Say why first" : undefined}
          onClick={() => void mark(state)}
        >
          Skip step
        </button>
      </div>
    </div>
  );
}

type Canceling =
  | { step: "reason"; reason: string }
  | {
      step: "confirm";
      reason: string;
      flow: number;
      task: string | null;
      /** The task is closed in its tracker already; absent when the tracker could not be asked. */
      taskClosed?: boolean;
    };

/**
 * Whether the task of a live run was closed in its tracker while the run goes on (F21 of the GitHub e2e): read again
 * with the run's steps. `undefined` while unknown, or when the run has no task.
 */
function useTaskClosed(
  project: string,
  taskKey: string | undefined,
  live: boolean,
  tick: string,
): boolean | undefined {
  const api = useClient();
  const [closed, setClosed] = useState<{ key: string; closed: boolean }>();
  useEffect(() => {
    if (taskKey === undefined || !live) return;
    let on = true;
    api
      .task(taskKey, project)
      .then((slot) => {
        if (on && slot.status === "ready") {
          setClosed({ key: taskKey, closed: slot.card.state === "done" });
        }
      })
      .catch(() => undefined);
    return () => {
      on = false;
    };
  }, [project, taskKey, live, tick]);
  return closed !== undefined && closed.key === taskKey && live ? closed.closed : undefined;
}

/** Said over a run that still goes on whose task was closed in its tracker: nothing is canceled on its own (F21). */
function TaskClosedNote(props: { taskKey: string }) {
  return (
    <p class="tf-small tf-closed" id="tf-task-closed">
      Task {props.taskKey} was closed in its tracker while this run goes on. The run keeps its
      place; cancel it if the work is no longer needed.
    </p>
  );
}

/** Cancelling the run, in the panel: the reason first, checked, then a second press ends the run. */
function CancelFlow(props: {
  project: string;
  runId: string;
  state: Canceling;
  set: (s: Canceling | undefined) => void;
  notify: Notify;
  onDone: () => void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const { state } = props;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    try {
      await what();
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-cancel" id="tf-cancel">
      {state.step === "reason" ? (
        <>
          <textarea
            rows={2}
            value={state.reason}
            placeholder="Why? The reason is kept with the run."
            aria-label="Why the run is cancelled"
            {...PLAIN_TEXT}
            onInput={(e) =>
              props.set({ step: "reason", reason: (e.target as HTMLTextAreaElement).value })
            }
          />
          <div class="tf-pin-acts">
            <button type="button" class="ws-btn" onClick={() => props.set(undefined)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              disabled={busy || state.reason.trim() === ""}
              onClick={() =>
                void act(async () => {
                  const reason = state.reason.trim();
                  const checked = await api.checkCancel(props.runId, reason, props.project);
                  props.set({
                    step: "confirm",
                    reason,
                    flow: checked.flow,
                    task: checked.task,
                    ...(checked.task_closed === undefined
                      ? {}
                      : { taskClosed: checked.task_closed }),
                  });
                })
              }
            >
              Cancel run
            </button>
          </div>
        </>
      ) : (
        <>
          <p class="tf-small">
            The run ends for good and its agents stop; the worktree and the branch stay.
            {state.task
              ? state.taskClosed === true
                ? ` Task ${state.task} is closed in its tracker already, and stays closed.`
                : ` Task ${state.task} stays open.`
              : ""}
          </p>
          <div class="tf-pin-acts">
            <button type="button" class="ws-btn" onClick={() => props.set(undefined)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const answer = await api.cancel(props.runId, state.flow, props.project);
                  props.notify(answer.noop ? "Already canceled" : "Run canceled", true);
                  props.set(undefined);
                  props.onDone();
                })
              }
            >
              Cancel it for good
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Stop agent (F24): the run's agent is stopped and the run stays open with its task, as on the run's old screen: the
 * node asks first (`confirm`), and the person says yes here before anything stops.
 */
function StopAgent(props: { project: string; runId: string; allowed: boolean; notify: Notify }) {
  const api = useClient();
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const act = async (step: () => Promise<void>) => {
    setBusy(true);
    try {
      await step();
    } catch (e) {
      setFlow(undefined);
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const ask = () =>
    act(async () => {
      const r = await api.stopAgent(props.runId, undefined, props.project);
      if (r.step === "confirm") setFlow(r.flow);
      else {
        if (r.result.status === "stopped") agentChanged(props.runId);
        props.notify(
          r.result.status === "stopped" ? "Agent stopped" : r.result.reason,
          r.result.status === "stopped",
        );
      }
    });
  const confirm = () =>
    act(async () => {
      if (flow === undefined) return;
      const r = await api.stopAgent(props.runId, flow, props.project);
      setFlow(undefined);
      if (r.step === "done") {
        const { result } = r;
        if (result.status === "stopped") agentChanged(props.runId);
        props.notify(
          result.status === "stopped" ? `${result.agent} stopped. ${result.note}` : result.reason,
          result.status === "stopped",
        );
      }
    });
  return (
    <>
      <button
        type="button"
        class="ws-btn"
        id="tf-stop-agent"
        disabled={busy || !props.allowed || flow !== undefined}
        title="Stop the run's agent; the run stays open with its task"
        onClick={() => void ask()}
      >
        Stop agent
      </button>
      {flow === undefined ? null : (
        <div class="tf-cancel" id="tf-stop-agent-confirm">
          <p class="tf-small">
            Stop the agent? The run stays open with its task; nothing is cancelled. A terminal
            attached to the agent is closed with it. The daemon does not start the agent again.
          </p>
          <div class="tf-pin-acts">
            <button type="button" class="ws-btn" onClick={() => setFlow(undefined)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              id="tf-stop-agent-yes"
              disabled={busy}
              onClick={() => void confirm()}
            >
              Stop agent
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function StopAfterStep(props: {
  project: string;
  runId: string;
  allowed: boolean;
  marked: boolean;
  notify: Notify;
}) {
  const api = useClient();
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const press = async () => {
    setBusy(true);
    try {
      const r = await api.stopRun(props.runId, flow, props.project);
      if (r.step === "confirm") {
        setFlow(r.flow);
        return;
      }
      setFlow(undefined);
      const { result } = r;
      props.notify(
        result.status === "refused"
          ? result.reason
          : result.status === "marked"
            ? "The run stops after its current step"
            : "The run stopped after its step",
        result.status !== "refused",
      );
    } catch (e) {
      setFlow(undefined);
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      class="ws-btn"
      id="tf-stop-after"
      disabled={busy || !props.allowed || props.marked}
      onClick={() => void press()}
    >
      {props.marked
        ? "Stops after this step"
        : flow === undefined
          ? "Stop after this step"
          : "Press again to stop after this step"}
    </button>
  );
}

function runWord(run: RunView, gate: PendingGate | null, stopped: RunStep | null) {
  if (gate) return { word: "waiting for you", dot: "wait" };
  if (stopped) return { word: "agent stopped", dot: "fail" };
  if (idleAgentStep(run)) return { word: "waiting for you", dot: "wait" };
  switch (run.status) {
    case "running":
      return { word: "running", dot: "run" };
    case "completed":
      return { word: "completed", dot: "done" };
    case "failed":
      return { word: "failed", dot: "fail" };
    default:
      return { word: "canceled", dot: "off" };
  }
}

// What the feed and the run's window both read.

/**
 * The decision a gate's buttons check: the session's own when it is of the attempt the run's view shows waiting, else
 * one made from the run's view. The two are read apart, and a session's decision of another attempt is not the gate
 * the person looks at.
 */
export function gateRefOf(
  session: Session | undefined,
  gate: PendingGate,
  run: RunView | undefined,
): DecisionRef {
  const attempt = run?.steps.findLast(
    (s) => s.slug === gate.slug && s.status === "waiting",
  )?.attempt;
  return (
    session?.decisions?.find(
      (d) => d.kind === "gate" && d.node === gate.slug && d.attempt === attempt,
    ) ?? {
      kind: "gate",
      node: gate.slug,
      ...(attempt === undefined ? {} : { attempt }),
      prompt: gate.prompt,
      command: "",
    }
  );
}

export function useRunState(project: string, runId: string, data: NodeData & { me: Me }) {
  const feed = useRunFeed(runId, project);
  const { run } = feed;
  const live = isRunLive(run?.status);
  const stepsKey = run
    ? `${run.status}:${run.steps.map((s) => `${s.slug}${s.attempt}${s.status}`).join(",")}`
    : "";
  // The calls about the run's agent go to the open project: a run of another one has none here.
  const here = project === data.project;
  const agent = useAgent(project, runId, stepsKey, live, here);
  const session: Session | undefined = data.runs.get(project)?.sessions.find((s) => s.id === runId);
  const gate = run ? pendingGate(run) : null;
  const stopped = run ? stoppedAgentStep(run, agent) : null;
  return { ...feed, live, stepsKey, here, agent, session, gate, stopped };
}

// The run's window.

/**
 * The run's panel, a window of the workspace's right column: the rail of its attempts, the changes, what the steps
 * left, the time and tokens, and the actions. A rail click shows the attempt in the run's feed, which opens first
 * when the centre shows something else.
 */
export function RunPanel(props: {
  project: string;
  runId: string;
  /** Whether the centre shows this run's feed now. */
  feedOpen: boolean;
  data: NodeData & { me: Me };
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me, now } = data;
  const { load, run, reload, live, stepsKey, here, agent, session, gate, stopped } = useRunState(
    project,
    runId,
    data,
  );
  const [tech] = useTech();
  const [canceling, setCanceling] = useState<Canceling | undefined>();
  const [intervening, setIntervening] = useState(false);
  const rail = useMemo(() => (run ? railOf(run, now) : []), [run, now]);
  const detail = useDetail(project, runId, stepsKey);
  const changes = useMemo(() => runChangesOf(detail), [detail]);
  const arts = useMemo(() => (run ? artifactsOf(run) : []), [run]);
  const time = useMemo(() => (run ? timeOf(run, now) : undefined), [run, now]);
  const pv = useRunViews(runId, project, run === undefined ? undefined : live);
  const taskClosed = useTaskClosed(project, run?.taskKey ?? session?.taskKey, live, stepsKey);

  if (!run || !time) {
    return (
      <div class="tf-panel" id="tf-panel" data-run={runId}>
        <p class="ws-faint tf-small tf-pad">
          {load.status === "error" ? load.message : "Loading…"}
        </p>
      </div>
    );
  }

  const go = (step: RunStep) => {
    const detail: RunStepDetail = { runId, key: cardIdOf(run.runId, step) };
    if (props.feedOpen) {
      window.dispatchEvent(new CustomEvent<RunStepDetail>(RUN_STEP_EVENT, { detail }));
      return;
    }
    goAfterOpen = detail;
    location.hash = workHash(project, runId);
  };
  const state = runWord(run, gate, stopped);
  const notHere = here ? undefined : `Open the project ${project} to act on this run`;
  const holdable = here && me.canStopRun === true && session?.stopAfterStep === undefined && live;
  const cancelable = here && me.canCancel && live;
  // An agent's step at work: the one a person may intervene in when its instruction forbids what they ask (TASK-S8RK).
  const atWork = run.steps.filter(
    (s) => s.status === "running" && s.holder !== null && s.holder.kind !== "human",
  );
  const workStep = atWork.length === 1 ? atWork[0] : undefined;
  const intervenable =
    here &&
    me.canIntervene === true &&
    live &&
    session?.intervention === undefined &&
    workStep !== undefined;
  // The agent is at work (or starting): it can be stopped, and Restart agent brings it back (F24).
  const stoppable =
    here &&
    me.canStopAgent &&
    live &&
    agent !== undefined &&
    (agent.state === "running" || agent.state === "starting");

  return (
    <div class="tf-panel" id="tf-panel" data-run={runId} data-state={state.word}>
      <div class="tf-phead">
        <span class={`tf-dot ${state.dot}`} />
        <span class="tf-pstate" id="tf-run-state">
          {state.word}
        </span>
        <span class="ws-sp" />
        <span class="ws-faint">{spanText(time.totalMs)}</span>
      </div>
      {/* With the feed open beside it, the feed says it over the gate: once is enough. */}
      {taskClosed === true && !props.feedOpen && (run.taskKey ?? session?.taskKey) !== undefined ? (
        <TaskClosedNote taskKey={(run.taskKey ?? session?.taskKey) as string} />
      ) : null}
      <section class="tf-sec">
        <h3>Steps</h3>
        <Rail
          items={rail}
          onGo={go}
          {...(here && me.canMarkSkip === true && live
            ? { skip: { project, runId, notify: data.notify, onChanged: reload } }
            : {})}
        />
      </section>
      <RunPanelViews
        views={pv.views}
        {...(pv.error === undefined ? {} : { error: pv.error })}
        {...(live ? { screen: { project, runId } } : {})}
      />
      <RunSections project={project} runId={runId} />
      <section class="tf-sec">
        <h3>Changes</h3>
        <ChangedFiles at={{ project, runId }} changes={changes} id="tf-files" />
      </section>
      {arts.length > 0 ? (
        <section class="tf-sec">
          <h3>Artifacts</h3>
          <ArtifactChips at={{ project, runId }} artifacts={arts} />
        </section>
      ) : null}
      <section class="tf-sec">
        <h3>Time and tokens</h3>
        {time.totalMs > 0 ? (
          <>
            <div class="tf-bar" role="img" aria-label="Where the time went">
              {time.parts.map((p, i) => (
                <i
                  key={p.key}
                  title={`${p.label}: ${spanText(p.ms)}`}
                  style={{
                    width: `${(p.ms / time.totalMs) * 100}%`,
                    background: p.wait ? "var(--ws-wait)" : PALETTE[i % PALETTE.length],
                  }}
                />
              ))}
            </div>
            <div class="tf-legend">
              {time.parts.map((p, i) => (
                <span
                  key={p.key}
                  style={{ "--c": p.wait ? "var(--ws-wait)" : PALETTE[i % PALETTE.length] }}
                >
                  {p.label} {spanText(p.ms)}
                </span>
              ))}
            </div>
          </>
        ) : null}
        <div class="tf-kv">
          <span>Tokens</span>
          <span>
            {tokensText(time.tokens) || <span class="tf-none">not counted</span>}
            {time.costUsd ? ` · ${costText(time.costUsd)}` : null}
          </span>
          {agent ? (
            <>
              <span>Agent</span>
              <span id="tf-agent-state">
                {[agent.engine, agentStateWord(agent.state, live)].filter(Boolean).join(" · ")}
              </span>
            </>
          ) : null}
          {live && agent?.outdated !== undefined ? (
            <>
              <span>Kodel</span>
              <span
                id="tf-agent-outdated"
                title="The agent goes on with the kodel it was started with"
              >
                <span class="tf-mono">{agent.outdated}</span>, not this node's. Stop and restart the
                agent to use this node's.
              </span>
            </>
          ) : null}
          {run.startedAt ? (
            <>
              <span>Started</span>
              <span>{clockOf(run.startedAt)}</span>
            </>
          ) : null}
          {tech ? (
            <>
              <span>Run</span>
              <span class="tf-mono">{run.runId}</span>
              {agent ? (
                <>
                  <span>Agent session</span>
                  <span class="tf-mono">
                    {agent.name} · {agent.id}
                  </span>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
      {live || !props.feedOpen ? (
        <section class="tf-sec" id="tf-actions">
          <h3>Actions</h3>
          <div class="tf-racts" title={notHere}>
            {live ? (
              <>
                <StopAfterStep
                  project={project}
                  runId={runId}
                  allowed={holdable}
                  marked={session?.stopAfterStep !== undefined}
                  notify={data.notify}
                />
                {me.canIntervene === true ? (
                  <button
                    type="button"
                    class="ws-btn"
                    id="tf-intervene-open"
                    disabled={!intervenable || intervening}
                    title={
                      session?.intervention !== undefined
                        ? "An intervention is open: resume the step first"
                        : workStep === undefined
                          ? "Only an agent's step at work can be intervened in"
                          : "Let the agent do what its step forbids, then go back to it"
                    }
                    onClick={() => setIntervening(true)}
                  >
                    Intervene
                  </button>
                ) : null}
                {agent !== undefined && me.canStopAgent ? (
                  <StopAgent
                    project={project}
                    runId={runId}
                    allowed={stoppable}
                    notify={data.notify}
                  />
                ) : null}
                <button
                  type="button"
                  class="ws-btn danger"
                  id="tf-cancel-run"
                  disabled={!cancelable || canceling !== undefined}
                  onClick={() => setCanceling({ step: "reason", reason: "" })}
                >
                  Cancel run
                </button>
              </>
            ) : null}
            {props.feedOpen ? null : (
              <a class="ws-btn" id="tf-open-feed" href={workHash(project, runId)}>
                Open the feed
              </a>
            )}
          </div>
          {canceling ? (
            <CancelFlow
              project={project}
              runId={runId}
              state={canceling}
              set={setCanceling}
              notify={data.notify}
              onDone={() => {
                if (!api.canStream) reload();
              }}
            />
          ) : null}
          {intervening && intervenable && workStep !== undefined ? (
            <InterveneFlow
              project={project}
              runId={runId}
              node={workStep.slug}
              stepName={workStep.name || workStep.slug}
              notify={data.notify}
              onClose={() => setIntervening(false)}
              onDone={() => {
                setIntervening(false);
                if (!api.canStream) reload();
              }}
            />
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/** The words on the bar of a run's window, after "Run": the run's title, or its pipeline. */
export function runWindowTitle(session: Session | undefined, id: string): string {
  return (session === undefined ? undefined : runTitleOf(session)) ?? id;
}

// The screen.

/** The run's window as the task screen's Run button sees it, and the button's press. */
export interface RunWindowToggle {
  state: "closed" | "folded" | "open";
  flip: () => void;
}

/**
 * The task screen: the run's feed in the centre, one column of cards, the gate or the stopped agent pinned above the
 * composer. The run's panel is a window of the right column (`RunPanel`), which the header's Run button opens.
 */
/** Something the run waits on the person for: one card, in the feed where it came up and above the composer. */
interface WaitPin {
  key: string;
  /** What the folded card says. */
  title: string;
  tone: "wait" | "err" | "plain";
  /** The step it came up at: its card holds it. None: it is the whole run's, at the end of the feed. */
  at?: { slug: string; attempt?: number | undefined };
  /** The card with its buttons; made anew for each place it stands in. */
  make: () => ComponentChildren;
}

/**
 * A wait above the composer: it folds to one line (what waits, and a way to its place in the feed). Folded, its card
 * is taken down: the same card stands in the feed, and two live copies would keep two states of one decision.
 */
function DockCard(props: {
  pin: WaitPin;
  open: boolean;
  onToggle: (open: boolean) => void;
  onGo: () => void;
}) {
  const { pin } = props;
  return (
    <div class={`tf-dk ${pin.tone}${props.open ? " open" : ""}`} data-wait={pin.key}>
      <div class="tf-dkh">
        <button
          type="button"
          class="tf-dkt"
          aria-expanded={props.open}
          onClick={() => props.onToggle(!props.open)}
        >
          <span class="tf-chev">▶</span>
          <span class={`tf-dot ${pin.tone}`} aria-hidden="true" />
          <span class="tf-dkn">{pin.title}</span>
        </button>
        <button type="button" class="tf-dkgo" title="Show it in the feed" onClick={props.onGo}>
          ↑ In the feed
        </button>
      </div>
      {props.open ? <div class="tf-dkb">{pin.make()}</div> : null}
    </div>
  );
}

/** The person's words the feed already shows: a message sent stands as sent until its turn shows it. */
function promptTexts(view: FeedView): Set<string> {
  const out = new Set<string>();
  const add = (e: FeedEntry) => {
    if (e.kind === "prompt" && e.text) out.add(e.text.trim());
  };
  for (const e of view.entries) add(e);
  for (const chunks of Object.values(view.stepLogs))
    for (const c of chunks) for (const e of c) add(e);
  return out;
}

/** Reads the whole body of a call from the node, where the node keeps them. */
function callBodyLoader(api: Client, runId: string, project: string): LoadBody | undefined {
  return async (ref) => {
    const got = await api.callBody(runId, ref, project);
    return {
      input: got.input ?? "",
      output: got.output ?? "",
      ...(got.truncated ? { truncated: true } : {}),
    };
  };
}

export function TaskFeedScreen(props: {
  project: string;
  runId: string;
  data: NodeData & { me: Me };
  /** The run's window beside the feed; a page without one (a hosted screen) shows no button for it. */
  runWindow?: RunWindowToggle;
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me, now } = data;
  const {
    load,
    run,
    start,
    view,
    reload,
    live,
    stepsKey,
    agent,
    session,
    gate,
    stopped,
    turning,
    turnsDone,
  } = useRunState(project, runId, data);
  // The run stopped and waits for the person to go on (a step that failed too often, a stop asked for): Resume.
  const pause = session?.decisions?.find((d) => d.kind === "pause");
  // A step asks the person a question (TASK-F8Y4): answered here, and the step goes on from the answer.
  const question = questionOfRun(session);
  // What the agent records at the gate while it waits is read again as soon as its call is done, and so is the list
  // after the person took a recorded comment out.
  const [commentsTick, setCommentsTick] = useState(0);
  const detail = useDetail(
    project,
    runId,
    `${stepsKey}|${reportsKey(view)}|${commentsTick}|${turnsDone}`,
  );
  // What became outdated at the gate (TASK-S8RK): shown once the agent's turn ended, until the person dismisses it.
  const [dismissed, setDismissed] = useState<string | undefined>();
  const outdatedKey = outdatedKeyOf(detail);
  // A dismissal holds for what the person saw: another turn of the agent at the gate shows the pin again.
  const pinKey = outdatedKey === undefined ? undefined : `${outdatedKey}|t${turnsDone}`;
  // The run's checks by their ids, named for a person in the pins and confirmations (TASK-S8RK).
  const titles = useMemo(() => checkTitlesOf(run?.steps ?? []), [run]);
  // A re-run at the gate (TASK-S8RK, step 3): started from the pin, followed there until it ends.
  const [rerunBusy, setRerunBusy] = useState(false);
  const rerunning = detail?.kind === "gate" && detail.rerun?.running === true;
  useEffect(() => {
    if (!rerunning) return;
    const timer = setInterval(() => setCommentsTick((t) => t + 1), RERUN_POLL_MS);
    return () => clearInterval(timer);
  }, [rerunning]);
  const startRerun = async (picks: RerunPick[]) => {
    if (detail?.kind !== "gate" || picks.length === 0) return;
    setRerunBusy(true);
    try {
      const checked = await api.rerunCheck(runId, { node: detail.node, items: picks }, project);
      if (!checked.result.ok) {
        data.notify(checked.result.message, false);
        return;
      }
      const done = await api.rerun(runId, checked.flow, project);
      if (!done.ok) data.notify(done.message, false);
    } catch (error) {
      data.notify(error instanceof Error ? error.message : String(error), false);
    } finally {
      setRerunBusy(false);
      setCommentsTick((t) => t + 1);
    }
  };
  const known = useMemo(() => (run ? artifactsOf(run) : []), [run]);
  // The run's pull requests, named in the head: the person sees their state without opening the panel.
  const pv = useRunViews(runId, project, run === undefined ? undefined : live);
  const closedKey = run?.taskKey ?? session?.taskKey;
  const taskClosed = useTaskClosed(project, closedKey, live, stepsKey);

  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [tech, setTech] = useTech();
  const [text, setText] = useDraft(`run.${project}.${runId}`, "", (v) => v === "");
  const [sending, setSending] = useState(false);
  const [canceling, setCanceling] = useState<Canceling | undefined>();
  const feedBox = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());

  const items = useMemo<FeedItem[]>(
    () => (run ? feedItems(run, start, view) : []),
    [run, start, view],
  );
  const changes = useMemo(() => runChangesOf(detail), [detail]);
  const gateStep = gate
    ? run?.steps.findLast((s) => s.slug === gate.slug && s.status === "waiting")
    : undefined;
  const gateCard = run && gateStep ? cardIdOf(run.runId, gateStep) : undefined;
  const windows = useChanges(runId, project, stepsKey);
  // The review of the gate that waits: the comments on the files, and the overall one the composer takes.
  const draftKey = gateStep
    ? reviewDraftKey(project, runId, gateStep.slug, gateStep.attempt)
    : undefined;
  const [draft, setDraft] = useGateDraft(draftKey);
  const recorded =
    gate && detail?.kind === "gate" && detail.node === gate.slug ? detail.comments : undefined;
  const gateComments = useMemo(
    () => (draftKey === undefined ? [] : gateCommentsOf(draft, recorded)),
    [draftKey, draft, recorded],
  );
  // While a gate waits the composer asks the run's agent a question about the step; the gate keeps waiting.
  const atGate = gate !== null && draftKey !== undefined;
  const look = useMemo<GateLook | undefined>(() => {
    if (!run || !gateStep) return undefined;
    const files = windows.read
      ? reviewFilesOf(
          windows.changes,
          { slug: gateStep.slug, attempt: gateStep.attempt },
          run,
          changes?.files,
          changes,
        )
      : undefined;
    return {
      notes: gateReviewOf(run, view, gate, detail)?.notes ?? [],
      comments: gateComments,
      files,
      artifacts: known.flatMap((a) => (a.fileId === undefined ? [] : [{ ...a, fileId: a.fileId }])),
      artifactsSince: attachmentsSinceOf(files, gateStep, run.steps),
      ...previousOf(run.steps, gateStep),
      ...(detail?.kind === "gate" && detail.node === gateStep.slug && detail.head !== undefined
        ? { head: detail.head }
        : {}),
      ...(detail?.code === undefined ? {} : { code: detail.code }),
      ...(detail?.overrides === undefined ? {} : { overrides: detail.overrides }),
      ...(detail?.kind === "gate" &&
      detail.node === gateStep.slug &&
      detail.changedAfterChecks.length > 0
        ? { changedAfterChecks: detail.changedAfterChecks }
        : {}),
    };
  }, [run, view, gateCard, detail, windows, changes, gateComments, known]);
  const attemptFiles = useMemo(
    () => (run ? filesOfAttempts(run, view, changes) : new Map<string, string[]>()),
    [run, view, changes],
  );

  // The feed follows what comes, unless the person scrolled up to read: by its height, not its items, so the log of
  // the card that runs, the words being written and a card opened all keep it at the bottom. A jump, never an animated
  // scroll (see `scrollTo`). Scrolled up, the person is shown that something came below.
  const pinned = useRef(true);
  const column = useRef<HTMLDivElement>(null);
  const [behind, setBehind] = useState(false);
  const toEnd = () => {
    const box = feedBox.current;
    if (box) box.scrollTop = box.scrollHeight;
  };
  useEffect(() => {
    if (pinned.current) toEnd();
  }, [items.length, items.at(-1)?.kind === "card" ? items.at(-1) : undefined]);
  const hasColumn = run !== undefined;
  useEffect(() => {
    const col = column.current;
    if (!col || typeof ResizeObserver === "undefined") return;
    let height = col.offsetHeight;
    const watch = new ResizeObserver(() => {
      const grew = col.offsetHeight > height;
      height = col.offsetHeight;
      if (pinned.current) toEnd();
      else if (grew) setBehind(true);
    });
    watch.observe(col);
    return () => watch.disconnect();
  }, [hasColumn]);
  const follow = () => {
    pinned.current = true;
    setBehind(false);
    toEnd();
  };
  // A gate that comes shows its card from the top: what to decide, then the files.
  useEffect(() => {
    if (gateCard === undefined) return;
    requestAnimationFrame(() => {
      const el = cards.current.get(gateCard);
      if (!el) return;
      pinned.current = false;
      el.scrollIntoView({ block: "start" });
    });
  }, [gateCard]);

  const isOpen = (step: RunStep, id: string) =>
    toggled.get(id) ?? openByDefault(step, stopped, gate);

  const scrollTo = (id: string) => {
    const el = cards.current.get(id);
    if (!el) return;
    pinned.current = false;
    // A jump, not an animated scroll: macOS WebKit keeps the animation of a scroller removed while it runs (the feed closed
    // mid-scroll) as active for good, and from then on the app's main thread waits on WebKit's scrolling thread every
    // frame, so the window stops answering. The flash shows where the feed went.
    el.scrollIntoView({ block: "start" });
    el.classList.remove("tf-flash");
    void el.offsetWidth;
    el.classList.add("tf-flash");
  };
  // A later attempt of a plugin's step is in the card of its visit, which keeps the id of the first.
  const visitOf = useRef(new Map<string, string>());
  visitOf.current = new Map(
    items.flatMap((it) =>
      it.kind === "card" && it.visit
        ? it.visit.map((a) => [a.card.entry.id, visitIdOf(it)] as const)
        : [],
    ),
  );
  const show = (key: string) => {
    const card = visitOf.current.get(key) ?? key;
    setToggled((old) => new Map(old).set(card, true));
    requestAnimationFrame(() => requestAnimationFrame(() => scrollTo(card)));
  };
  // The rail of the run's window shows an attempt here.
  useEffect(() => {
    const onStep = (e: Event) => {
      const d = (e as CustomEvent<RunStepDetail>).detail;
      if (d?.runId === runId) show(d.key);
    };
    window.addEventListener(RUN_STEP_EVENT, onStep);
    return () => window.removeEventListener(RUN_STEP_EVENT, onStep);
  }, [runId]);
  // A rail click that opened this feed shows its attempt once the cards are there.
  const loaded = run !== undefined;
  useEffect(() => {
    if (!loaded || goAfterOpen?.runId !== runId) return;
    const { key } = goAfterOpen;
    goAfterOpen = undefined;
    show(key);
  }, [loaded, runId]);

  const ref: DecisionRef | undefined = gate ? gateRefOf(session, gate, run) : undefined;
  const lastCheck = run?.steps.filter((s) => s.check && s.metrics?.checks).at(-1)?.metrics?.checks;
  const tests = lastCheck
    ? `Tests: ${lastCheck.passed} of ${lastCheck.passed + lastCheck.failed} passed`
    : undefined;

  // A run that is over has no agent to reach, whatever state its holder is left in.
  const agentLive =
    live && agent !== undefined && (agent.state === "running" || agent.state === "starting");
  // The agent ended its turn at its step and nobody wakes it: the person writes to it here.
  const idle = run && !stopped && !gate ? idleAgentStep(run) : null;
  // At a gate the agent may have ended there: the node continues its session for the question.
  const canSend = (atGate || agentLive) && me.canChat && !sending && text.trim() !== "";
  const [sentRaw, setSent] = useState<Array<{ id: string; text: string }>>([]);
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const words = text.trim();
      if (atGate) await api.agentQuestion(runId, words, project);
      else {
        await api.agentSend(runId, words, project);
        // An agent at work takes it at the end of its turn: until then it stands as sent.
        if (!idle) setSent((old) => [...old, { id: `sent-${Date.now()}`, text: words }]);
      }
      setText("");
      pinned.current = true;
      if (!api.canStream) reload();
    } catch (e) {
      data.notify((e as Error).message, false);
    } finally {
      setSending(false);
    }
  };

  const title =
    (session === undefined ? undefined : runTitleOf(session)) ?? run?.pipelineName ?? runId;
  const taskKey = run?.taskKey ?? session?.taskKey;
  const sub = [run?.pipelineName ?? session?.pipeline, agent?.engine].filter(Boolean).join(" · ");
  // The run keeps the version it started with; the link opens the pipeline as it is now.
  const pipelineOf = session?.pipeline ?? run?.pipelineName;
  const head = (
    <header class="ws-head tf-head" data-tauri-drag-region>
      <h1 class="tf-title" title={title}>
        {title}
      </h1>
      {taskKey ? <span class="tf-key">{taskKey}</span> : null}
      <PullRequestChips views={pv.views} />
      <span class="ws-sp" />
      {sub ? (
        <span class="ws-faint tf-small tf-sub" title={sub}>
          {pipelineOf ? (
            <a
              class="tf-pipe"
              href={pipelineHash(props.project, pipelineOf)}
              title={`Open the pipeline ${pipelineOf}`}
            >
              {pipelineOf}
            </a>
          ) : null}
          {pipelineOf ? sub.slice(pipelineOf.length) : sub}
        </span>
      ) : null}
      <button
        type="button"
        class="ws-chip tf-hbtn"
        id="tf-tech"
        aria-pressed={tech}
        aria-label="Technical details"
        title={tech ? "Hide the technical details" : "Show the technical details"}
        onClick={() => setTech(!tech)}
      >
        <Icon name="code" size={15} />
      </button>
      {props.runWindow ? (
        <button
          type="button"
          class="ws-chip tf-hbtn"
          id="tf-run-toggle"
          aria-pressed={props.runWindow.state === "open"}
          title={
            props.runWindow.state === "open"
              ? "Fold the run's window"
              : "Show the run: its steps, changes, time and actions"
          }
          onClick={props.runWindow.flip}
        >
          <Icon name="pane" size={15} />
          Run
        </button>
      ) : null}
    </header>
  );
  // Under the header: where the run works (RWSP), a press opens its Workspace window.
  const where = (
    <WhereLine
      project={props.project}
      ws={runWorkspace(runId)}
      aside={
        live
          ? (pv.views ?? [])
              .filter((v) => v.block === "live_screen")
              .map((v) => (
                <ScreenStatus
                  key={v.plugin}
                  screen={{
                    where: { project: props.project, run: runId },
                    plugin: v.plugin,
                    title: v.title,
                  }}
                />
              ))
          : null
      }
    />
  );

  // The waits above the composer: what the person folded or opened, and what each was given when it first came.
  const [dockOpen, setDockOpen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const autoOpen = useRef(new Map<string, boolean>());
  const wide = useWide();
  const blocks = useMemo(() => feedBlocks(items), [items]);
  // The waits whose card in the feed is on screen: the same card above the composer folds while it is.
  const [inView, setInView] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const box = feedBox.current;
    if (!box || typeof IntersectionObserver === "undefined") return;
    const seen = new Map<string, boolean>();
    const watch = new IntersectionObserver(
      (rows) => {
        for (const r of rows) {
          const key = (r.target as HTMLElement).dataset.waitIn;
          if (key !== undefined) seen.set(key, r.isIntersecting);
        }
        const now = new Set([...seen].filter(([, on]) => on).map(([k]) => k));
        setInView((old) =>
          old.size === now.size && [...now].every((k) => old.has(k)) ? old : now,
        );
      },
      { root: box, threshold: 0.3 },
    );
    for (const el of box.querySelectorAll<HTMLElement>("[data-wait-in]")) watch.observe(el);
    return () => watch.disconnect();
    // What waits changes with these; a new event of the feed alone does not move a wait's card.
  }, [
    blocks.length,
    session?.decisions?.length,
    question?.id,
    gate?.slug,
    stopped?.slug,
    pause?.node,
  ]);
  const hues = useMemo(() => stepHues(run?.steps.map((s) => s.slug) ?? []), [run]);
  const loadBody = useMemo<LoadBody | undefined>(
    () => callBodyLoader(api, runId, project),
    [api, runId, project],
  );
  // What the person sent while the agent works: it reaches the agent at the end of its turn, and stands as sent
  // until its turn starts and the feed shows it where it was said.
  const said = useMemo(() => promptTexts(view), [view]);
  const sent = sentRaw.filter((s) => !said.has(s.text.trim()));

  if (!run) {
    return (
      <div class="ws-view tf" id="ws-task-feed" data-run={runId}>
        {head}
        {where}
        <p class="ws-pad ws-faint tf-empty">
          {load.status === "error" ? load.message : "Loading…"}
        </p>
      </div>
    );
  }

  const state = runWord(run, gate, stopped);
  const cancelable = me.canCancel && live;

  // Everything the run waits on the person for is one card with all it needs and its buttons (TASK-PSJR): it stands
  // where it came up (the span of its step, or at the end of the feed for the whole run) and, the same, above the
  // composer, so the action is at hand when the place scrolled away.
  const pins: WaitPin[] = [];
  if (session?.pipelineChange === true && session.need !== "pipeline_edit") {
    pins.push({
      key: "change",
      title: "Pipeline change",
      tone: "plain",
      make: () => (
        <PipelineChangePin
          project={project}
          runId={runId}
          canDecide={me.canDecide}
          notify={data.notify}
          onDecided={reload}
        />
      ),
    });
  }
  if (session?.need === "pipeline_edit") {
    pins.push({
      key: "pipeline-edit",
      title: "Pipeline change",
      tone: "wait",
      make: () => (
        <PipelineChangePin
          project={project}
          runId={runId}
          prompt={session.prompt}
          canDecide={me.canDecide}
          notify={data.notify}
          onDecided={reload}
        />
      ),
    });
  } else if (session?.need === "hand_edit") {
    pins.push({
      key: "hand-edit",
      title: "The run's state was changed outside kodel",
      tone: "wait",
      make: () => (
        <HandEditPin
          project={project}
          runId={runId}
          prompt={session.prompt}
          canAck={me.canDecide && me.canAck === true}
          notify={data.notify}
          onAccepted={reload}
        />
      ),
    });
  }
  if (question) {
    pins.push({
      key: `question:${question.id}`,
      title: questionTitle(question),
      tone: "wait",
      at: { slug: question.node, attempt: question.attempt },
      make: () => (
        <QuestionPin
          key={question.id}
          project={project}
          runId={runId}
          question={question}
          canDecide={me.canDecide}
          notify={data.notify}
          onAnswered={reload}
        />
      ),
    });
  }
  const intervention = session?.intervention;
  if (intervention !== undefined) {
    pins.push({
      key: `intervention:${intervention.node}:${intervention.attempt}`,
      title: "Intervention",
      tone: "wait",
      at: { slug: intervention.node, attempt: intervention.attempt },
      make: () => (
        <InterventionPin
          project={project}
          runId={runId}
          intervention={intervention}
          stepName={run.steps.find((s) => s.slug === intervention.node)?.name || intervention.node}
          canResume={me.canIntervene === true}
          notify={data.notify}
          onResumed={reload}
        />
      ),
    });
  }
  if (pause) {
    pins.push({
      key: `pause:${pause.node}`,
      title: `Paused · ${pause.node}`,
      tone: "wait",
      at: { slug: pause.node },
      make: () => (
        <PausePin
          project={project}
          runId={runId}
          pause={pause}
          canDecide={me.canDecide}
          canOverride={me.canOverride === true && pause.overridable === true}
          canSkip={me.canSkip === true}
          notify={data.notify}
          onResumed={reload}
        />
      ),
    });
  }
  if (gate && ref && draftKey) {
    pins.push({
      key: `gate:${draftKey}`,
      title: `${gateStep ? stepLabel(gateStep) : gate.slug} · your decision`,
      tone: "wait",
      ...(gateStep ? { at: { slug: gateStep.slug, attempt: gateStep.attempt } } : {}),
      make: () => (
        <>
          {detail?.kind === "gate" &&
          detail.node === gate.slug &&
          (rerunning || (pinKey !== undefined && pinKey !== dismissed && !turning)) ? (
            <OutdatedChecksPin
              detail={detail}
              onDismiss={() => setDismissed(pinKey)}
              busy={rerunBusy}
              {...(me.canDecide ? { onRerun: (p: RerunPick[]) => void startRerun(p) } : {})}
              {...(me.canDecide && me.canOverride === true
                ? {
                    override: {
                      project,
                      runId,
                      notify: data.notify,
                      // The pin and "Overrides · N" are read from the gate's detail: read it again.
                      onDone: () => {
                        reload();
                        setCommentsTick((t) => t + 1);
                      },
                    },
                  }
                : {})}
            />
          ) : null}
          <GatePin
            key={draftKey}
            project={project}
            runId={runId}
            gate={gate}
            decision={ref}
            draftKey={draftKey}
            comments={gateComments}
            onOpen={(c) => openComment(project, runId, c, look?.files, look?.artifactsSince)}
            canDecide={me.canDecide}
            notify={data.notify}
            onDecided={reload}
            onCommentsChanged={() => setCommentsTick((t) => t + 1)}
            head={look?.head}
            ends={
              detail?.kind === "gate" && detail.node === gate.slug ? endsLine(detail) : undefined
            }
            {...(detail?.kind === "gate" && detail.node === gate.slug
              ? { outdated: detail.outdated?.length ?? 0 }
              : {})}
            rerunning={rerunning || rerunBusy}
            onRerunFirst={
              me.canDecide && defaultRerun(detail).length > 0
                ? () => void startRerun(defaultRerun(detail))
                : undefined
            }
            shown={
              gateStep !== undefined &&
              detail?.kind === "gate" &&
              detail.node === gateStep.slug &&
              detail.attempt === gateStep.attempt
            }
          />
        </>
      ),
    });
  }
  if (stopped && agent) {
    pins.push({
      key: `agent:${stopped.slug}:${stopped.attempt}`,
      title: "The agent is gone",
      tone: "err",
      at: { slug: stopped.slug, attempt: stopped.attempt },
      make: () => (
        <AgentPin
          step={stopped}
          agent={agent}
          canCancel={cancelable && canceling === undefined}
          onCancel={() => setCanceling({ step: "reason", reason: "" })}
          {...(data.me?.canRestartAgent === true
            ? { restart: { runId, project, notify: data.notify } }
            : {})}
        >
          {canceling ? (
            <CancelFlow
              project={project}
              runId={runId}
              state={canceling}
              set={setCanceling}
              notify={data.notify}
              onDone={() => {
                if (!api.canStream) reload();
              }}
            />
          ) : null}
        </AgentPin>
      ),
    });
  } else if (idle) {
    pins.push({
      key: `idle:${idle.slug}:${idle.attempt}`,
      title: agentStoppedWords(idle),
      tone: "wait",
      at: { slug: idle.slug, attempt: idle.attempt },
      make: () => (
        <IdlePin step={idle} reason={stopReasonOf(cardLog(run, view, idle), view.bodies)} />
      ),
    });
  }
  if (agentLive && agent?.outdated !== undefined) {
    const build = agent.outdated;
    pins.push({
      key: "outdated",
      title: "The agent runs another kodel",
      tone: "plain",
      make: () => (
        <OutdatedPin
          project={project}
          runId={runId}
          build={build}
          canStop={me.canStopAgent === true}
          notify={data.notify}
        />
      ),
    });
  }

  // A wait that comes opens itself above the composer; on the first look only the first one is open. What the person
  // folded stays folded.
  const firstLook = autoOpen.current.size === 0;
  pins.forEach((p, i) => {
    if (!autoOpen.current.has(p.key)) autoOpen.current.set(p.key, firstLook ? i === 0 : true);
  });

  // Which card each wait of a step stands in: the attempt it names, else the step's latest attempt in the feed.
  const cardItems = items.filter(
    (i): i is Extract<FeedItem, { kind: "card" }> => i.kind === "card",
  );
  const waitsOf = new Map<string, WaitPin[]>();
  const placed = new Set<string>();
  for (const p of pins) {
    if (p.at === undefined) continue;
    const at = p.at;
    const card =
      cardItems.findLast(
        (c) =>
          c.card.step.slug === at.slug &&
          (at.attempt === undefined || c.card.step.attempt === at.attempt),
      ) ?? cardItems.findLast((c) => c.card.step.slug === at.slug);
    if (!card) continue;
    const id = card.card.entry.id;
    waitsOf.set(id, [...(waitsOf.get(id) ?? []), p]);
    placed.add(p.key);
  }
  const goToWait = (p: WaitPin) => {
    const at = p.at;
    const card = at
      ? cardItems.findLast(
          (c) =>
            c.card.step.slug === at.slug &&
            (at.attempt === undefined || c.card.step.attempt === at.attempt),
        )
      : undefined;
    if (card) show(card.card.entry.id);
    else {
      const el = document.getElementById(`tf-wait-${p.key}`);
      if (el) {
        pinned.current = false;
        el.scrollIntoView({ block: "center" });
      }
    }
  };

  // The person's words that wait for the end of the agent's turn stand in the span of the step it works.
  const waitingWords = [...view.queued, ...sent];
  const queuedAt = cardItems.findLast(
    (c) => c.card.step.status === "running" && holderLabel(c.card.step) === "agent",
  )?.card.entry.id;

  const cardOf = (item: Extract<FeedItem, { kind: "card" }>, place: CardPlace | undefined) => {
    const { card } = item;
    // A plugin's step an agent works: the attempts of one visit are one card of its own (TASK-RDET).
    if (ownerOf(card.step) !== undefined && holderLabel(card.step) === "agent") {
      const vid = visitIdOf(item);
      const attempts = item.visit ?? [{ card, log: item.log }];
      return (
        <PluginCardView
          key={vid}
          id={vid}
          attempts={attempts}
          view={view}
          open={isOpen(card.step, vid)}
          onToggle={() =>
            setToggled((old) =>
              new Map(old).set(vid, !(old.get(vid) ?? openByDefault(card.step, stopped, gate))),
            )
          }
          now={now}
          tech={tech}
          stopped={stopped}
          agent={agent}
          project={project}
          filesOf={(fid) => attemptFiles.get(fid)}
          known={known}
          asking={
            question !== undefined &&
            question.node === card.step.slug &&
            question.attempt === card.step.attempt
          }
          refOf={(el) => {
            for (const a of attempts) {
              if (el) cards.current.set(a.card.entry.id, el);
              else cards.current.delete(a.card.entry.id);
            }
          }}
        />
      );
    }
    const id = card.entry.id;
    const waits = waitsOf.get(id);
    return (
      <CardView
        key={id}
        card={card}
        log={item.log}
        view={view}
        open={waits !== undefined || isOpen(card.step, id)}
        onToggle={() =>
          setToggled((old) =>
            new Map(old).set(id, !(old.get(id) ?? openByDefault(card.step, stopped, gate))),
          )
        }
        now={now}
        tech={tech}
        stopped={stopped}
        agent={agent}
        project={project}
        look={id === gateCard ? look : undefined}
        tests={id === gateCard ? tests : undefined}
        files={attemptFiles.get(id)}
        known={known}
        asking={
          question !== undefined &&
          question.node === card.step.slug &&
          question.attempt === card.step.attempt
        }
        waiting={waits?.map((w) => (
          <div key={w.key} data-wait-in={w.key}>
            {w.make()}
          </div>
        ))}
        cont={place?.cont}
        latest={place?.latest !== false}
        last={place?.last}
        hue={hues.get(card.step.slug)}
        loadBody={loadBody}
        queued={id === queuedAt ? waitingWords : undefined}
        refOf={(el) => {
          if (el) cards.current.set(id, el);
          else cards.current.delete(id);
        }}
      />
    );
  };

  return (
    <CheckTitles.Provider value={titles}>
      <div
        class={`ws-view tf${tech ? " tech-on" : ""}`}
        id="ws-task-feed"
        data-run={runId}
        data-state={state.word}
      >
        {head}
        {where}
        <div
          class="tf-feed"
          id="tf-feed"
          ref={feedBox}
          onScroll={(e) => {
            const b = e.currentTarget as HTMLDivElement;
            pinned.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
            if (pinned.current) setBehind(false);
          }}
        >
          <div class="tf-col" ref={column}>
            {/* How the run's workspace was prepared (TASK-8K3T): the first card. */}
            <WorkspacePrepCard project={project} runId={runId} />
            {items.length === 0 ? <p class="ws-faint">Nothing yet.</p> : null}
            {blocks.map((block) => {
              if (block.kind === "fork") {
                return (
                  <div key={block.id} class="tf-fork" data-fork={block.cards.length}>
                    <div class="tf-forkh">
                      <Icon name="branch" size={13} />
                      {block.cards.length} steps in parallel
                    </div>
                    {block.cards.map((c) => cardOf(c.item, c.place))}
                  </div>
                );
              }
              const item = block.item;
              if (item.kind === "card") return cardOf(item, block.place);
              if (item.kind === "system") {
                return (
                  <div key={item.line.id} class="tf-sys">
                    <span>
                      {item.line.text}
                      {clockOf(item.line.at) ? ` · ${clockOf(item.line.at)}` : ""}
                      {tech && item.line.id.startsWith("sys:start:") ? (
                        <span class="tf-tech">
                          {" "}
                          {[run.runId, agent?.name, agent ? "worker: sdk" : ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </span>
                  </div>
                );
              }
              if (item.kind === "ask") {
                return (
                  <div key="ask" class="tf-msg you tf-ask" id="tf-ask">
                    {item.ask.key ? <span class="tf-key">{item.ask.key}</span> : null}
                    <b>{item.ask.title}</b>
                    {item.ask.body ? <Markdown text={item.ask.body} /> : null}
                  </div>
                );
              }
              if (item.kind === "entry") {
                return (
                  <Line
                    key={item.entry.id}
                    entry={item.entry}
                    source={view}
                    tech={tech}
                    loadBody={loadBody}
                  />
                );
              }
              return null;
            })}
            {pins
              .filter((p) => p.at === undefined || !placed.has(p.key))
              .map((p) => (
                <div key={p.key} class="tf-runwait" id={`tf-wait-${p.key}`} data-wait-in={p.key}>
                  {p.make()}
                </div>
              ))}
            {(queuedAt === undefined ? waitingWords : []).map((q) => (
              <div key={q.id} class="tf-queued">
                <div class="tf-msg you queued">{q.text}</div>
                <div class="tf-small ws-faint">Reaches the agent at the end of its turn</div>
              </div>
            ))}
          </div>
        </div>
        {behind ? (
          <div class="tf-follow-at">
            <button type="button" class="tf-follow" id="tf-follow" onClick={follow}>
              ↓ Latest
            </button>
          </div>
        ) : null}
        <div class="ws-composer tf-dock">
          <div class="ws-comp">
            {taskClosed === true && closedKey !== undefined ? (
              <TaskClosedNote taskKey={closedKey} />
            ) : null}
            {pins.length > 0 ? (
              <div class="tf-waits" id="tf-waits">
                {pins.map((p, i) => (
                  <DockCard
                    key={p.key}
                    pin={p}
                    open={
                      dockOpen.get(p.key) ??
                      // A phone keeps them folded: an open card would take the feed's whole screen.
                      (wide && !inView.has(p.key) && (autoOpen.current.get(p.key) ?? i === 0))
                    }
                    onToggle={(open) => setDockOpen((old) => new Map(old).set(p.key, open))}
                    onGo={() => goToWait(p)}
                  />
                ))}
              </div>
            ) : null}
            <PromptBox
              id="tf-text"
              sendId="tf-send"
              field={field}
              boxClass={`tf-cbox${atGate ? " gate" : ""}`}
              rows={1}
              value={text}
              onInput={setText}
              onSend={() => void send()}
              canSend={canSend}
              disabled={!(atGate || agentLive) || !me.canChat}
              placeholder={
                !live
                  ? "The run is over."
                  : !me.canChat
                    ? "This device may not write to the agent."
                    : atGate
                      ? "Answer the agent or ask about this step"
                      : !agentLive
                        ? "No agent works this run now."
                        : idle
                          ? "Tell the agent what to do next…"
                          : "Message the agent…"
              }
              label={atGate ? "Question to the run's agent" : "Message to the run's agent"}
              sendLabel={atGate ? "Ask" : "Send"}
              hintId="tf-text-hint"
              hint={
                atGate
                  ? "The agent answers here and records your answers as comments; the gate waits for your decision."
                  : idle
                    ? "It wakes the agent: it goes on from what you write."
                    : agentLive
                      ? "It reaches the agent at the end of its turn."
                      : ""
              }
            />
          </div>
        </div>
      </div>
    </CheckTitles.Provider>
  );
}
