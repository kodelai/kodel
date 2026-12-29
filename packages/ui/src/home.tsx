/** @jsxImportSource preact */
/**
 * The home of the workspace: the board of the projects (`board-model.ts`) and, below it, the input of a new session.
 * A task card opens the task's window on the right; a run card opens the run in the centre.
 */

import type {
  AnalysisMark,
  AnalysisView,
  ManagerEngine,
  ManagerRef,
  TaskRow,
  WorkerEngine,
  WorkerView,
} from "@kodel-ai/node-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AnalysisBadge, BacklogLane, Lane, useAnalysis } from "./analyzer";
import { TASKS_CHANGED_EVENT } from "./approve";
import { AttachButton, type AttachOps, ChipRow, useAttachments } from "./attachments";
import { readyIds } from "./attachments-model";
import {
  BOARD_COLUMN,
  type BoardProject,
  boardIsEmpty,
  boardOf,
  boardProject,
  type Card,
  COLUMNS,
  type Column,
  cardError,
  cardNote,
  cardNoteHint,
  cardTitle,
  cardTone,
  type QueueHead,
  queueHead,
  type StopProblem,
  taskOfCard,
  tasksAfterRead,
  tasksReader,
  tasksReadKey,
} from "./board-model";
import { BoardStart } from "./board-start";
import { needsLink } from "./connector-needs";
import { useClient, usePlatform } from "./context";
import { useDraft } from "./draft";
import { Icon } from "./icons";
import {
  effortsOf,
  keepChoice,
  type ManagerChoice,
  needsModel,
  readChoice,
  resolveChoice,
  startOptions,
} from "./manager-choice";
import { ManagerOptions } from "./manager-options";
import { TitleText } from "./md";
import type { NodeData } from "./node-data";
import { Picker } from "./picker";
import { type PluginBanner, pluginBanner } from "./plugins-model";
import { isServed } from "./projects";
import { PromptBox } from "./prompt-box";
import { type DropZone, dropRefused, dropZones, keyAct, ZONE_ACT, zoneWords } from "./queue-model";
import {
  BacklogHold,
  CardActions,
  cardAct,
  cardActId,
  DispatcherLine,
  EmptyQueue,
  LaneSwitch,
  QueueLaneControls,
  RunningLimit,
  useProjectLimits,
  useQueueView,
  WaitingLimit,
} from "./queue-ui";
import { Refreshing, useAgainWhile } from "./refreshing";
import { useSkills } from "./skills";
import { RestartButton, useOpenSession } from "./start";
import { usage } from "./usage";
import { MicButton, VOICE_NEW, VoicePanel } from "./voice";
import { useWide } from "./wide";
import {
  hashOf,
  type ProjectFilter,
  runWindowHash,
  settingsHash,
  taskHash,
  workerHash,
  workHash,
} from "./workspace-model";

/** How long the board waits after a change of the runs before it reads the tasks again. */
const TASKS_SETTLE_MS = 1_500;

/** The tasks of every project the filter lets through, read again when the runs change. `undefined`: tasks off. */
export function useTasks(
  data: NodeData,
  projects: string[],
): [ReadonlyMap<string, TaskRow[] | undefined>, () => void, boolean] {
  const api = useClient();
  const [tasks, setTasks] = useState<ReadonlyMap<string, TaskRow[] | undefined>>(new Map());
  const [asked, setAsked] = useState(0);
  const read = useRef(false);
  // One read of a project at a time, and its answer is kept even when the runs changed while it was on its way.
  const shown = useRef(projects);
  shown.current = projects;
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  // The projects whose last answer came from what the node kept while it reads the tracker again (GH-181).
  const waiting = useRef(new Set<string>());
  const [refreshing, setRefreshing] = useState(false);
  const readProject = useMemo(
    () =>
      tasksReader(
        (id) =>
          api.tasks(id).then(
            (load) => {
              if (load.status === "ready" && load.refreshing === true) waiting.current.add(id);
              else waiting.current.delete(id);
              if (mounted.current) setRefreshing(waiting.current.size > 0);
              return load.status === "ready" ? load.rows : undefined;
            },
            (error: unknown) => {
              // A failed ask ends the wait for this project: the next change of the runs asks again.
              waiting.current.delete(id);
              if (mounted.current) setRefreshing(waiting.current.size > 0);
              throw error;
            },
          ),
        (id, rows) => setTasks((old) => tasksAfterRead(old, id, rows)),
        (id) => mounted.current && shown.current.includes(id),
      ),
    [api],
  );
  const key = projects.join("\n");
  const said = tasksReadKey(data.projects, projects);
  useEffect(() => {
    // A project the board no longer shows is not waited for.
    for (const id of [...waiting.current]) if (!projects.includes(id)) waiting.current.delete(id);
    setRefreshing(waiting.current.size > 0);
    const t = setTimeout(
      () => {
        for (const id of projects) readProject(id);
      },
      // The first read at once; after that a burst of run events is read once, when it settles.
      read.current ? TASKS_SETTLE_MS : 0,
    );
    read.current = true;
    return () => clearTimeout(t);
  }, [key, data.runs, said, asked]);
  // A task changed here (an approval): read at once.
  useEffect(() => {
    const again = () => {
      read.current = false;
      setAsked((n) => n + 1);
    };
    window.addEventListener(TASKS_CHANGED_EVENT, again);
    return () => window.removeEventListener(TASKS_CHANGED_EVENT, again);
  }, []);
  const again = useCallback(() => {
    read.current = false;
    setAsked((n) => n + 1);
  }, []);
  useAgainWhile(refreshing, again, tasks);
  return [tasks, again, refreshing];
}

/**
 * Whether the board shows where the tasks come from in place of its columns: one project, no task, no run, no
 * source but kodel's own (`boardIsEmpty`). The sources are read only once the rest says the project is empty.
 */
function useEmptyBoard(
  data: NodeData,
  project: string | undefined,
  tasks: ReadonlyMap<string, TaskRow[] | undefined>,
): boolean {
  const api = useClient();
  const rows = project === undefined ? undefined : tasks.get(project);
  const sessions = project === undefined ? 0 : (data.runs.get(project)?.sessions.length ?? 0);
  const maybe = project !== undefined && rows !== undefined && rows.length === 0 && sessions === 0;
  const [sources, setSources] = useState<{ project: string; kinds: { kind: string }[] }>();
  useEffect(() => {
    if (!maybe || project === undefined) return;
    let live = true;
    api.plugins(project).then(
      (v) => live && setSources({ project, kinds: v.sources ?? [{ kind: "local" }] }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [maybe, project]);
  return boardIsEmpty({
    all: project === undefined,
    tasks: rows,
    sessions,
    sources: sources !== undefined && sources.project === project ? sources.kinds : undefined,
  });
}

/** Whether a task of a project is among `refs`. */
const hasRef = (refs: readonly ManagerRef[], project: string, task: string) =>
  refs.some((r) => r.project === project && r.task === task);

/**
 * A key over a task's card does its action (Q, N, E, B, H, S, "." for its menu): the card that holds the focus, else
 * the one under the pointer at the moment of the key (the board moves under a pointer that stands still, so the card
 * is looked up then, never remembered). A key typed in a field, with a modifier, held down, or while a dialog or a
 * menu is open is not the card's.
 */
function useCardKeys() {
  useEffect(() => {
    let at: { x: number; y: number } | undefined;
    const move = (e: PointerEvent) => {
      at = { x: e.clientX, y: e.clientY };
    };
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable], [role=menu], .modal"))
        return;
      if (document.querySelector("[role=dialog], [role=alertdialog], [role=menu], .modal")) return;
      const act = keyAct(e);
      if (act === undefined) return;
      const focused = document.activeElement?.closest?.<HTMLElement>("[data-card]");
      const under =
        at === undefined
          ? document.querySelector<HTMLElement>("[data-card]:hover")
          : document.elementFromPoint(at.x, at.y)?.closest<HTMLElement>("[data-card]");
      const el = focused ?? under;
      const project = el?.dataset.project;
      const card = el?.dataset.card;
      if (project === undefined || card === undefined) return;
      if (cardAct(cardActId(project, card), act, "key")) e.preventDefault();
    };
    document.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("keydown", key);
    };
  }, []);
}

/** A task's card being dragged: from which column, and whether it is pinned there. */
interface Drag {
  project: string;
  key: string;
  from: Column;
  pinned: boolean;
}

/** A task of the Backlog or the Queue that the person moves: one that waits for an approval stays. */
const movable = (card: Card): card is Extract<Card, { kind: "task" }> =>
  card.kind === "task" &&
  (card.column === "backlog" || card.column === "queue") &&
  card.task.waitsForApproval !== true;

/** The drop zones over a column while a card is dragged: the Queue in two halves, the others whole. */
function DropZones(props: { column: Column; drag: Drag; onDrop: (zone: DropZone) => void }) {
  const [over, setOver] = useState<DropZone | undefined>(undefined);
  const from = { column: props.drag.from, pinned: props.drag.pinned };
  const allowed = dropZones(from);
  const zones: DropZone[] =
    props.column === "queue"
      ? ["next", "end"]
      : props.column === "backlog"
        ? ["backlog"]
        : props.column === "running"
          ? ["running"]
          : [];
  const mine = zones.filter((z) => allowed.includes(z));
  if (mine.length === 0) return null;
  return (
    <div class="ws-drop" data-drop-column={props.column}>
      {mine.map((zone) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: a drop target of a drag; the card's menu is the way without a mouse
        <div
          key={zone}
          class={`ws-dropz${over === zone ? " over" : ""}`}
          data-drop={zone}
          onDragOver={(e) => {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
            setOver(zone);
          }}
          onDragLeave={() => setOver((z) => (z === zone ? undefined : z))}
          onDrop={(e) => {
            e.preventDefault();
            setOver(undefined);
            props.onDrop(zone);
          }}
        >
          {zoneWords(zone, from)}
        </div>
      ))}
    </div>
  );
}

function CardView(props: {
  card: Card;
  notify: (text: string, ok: boolean) => void;
  /** A session the person opened on the card's task. */
  onOpened: (project: string, worker: WorkerView) => void;
  /** A row of the list instead of a card of the board. */
  row?: boolean;
  /** The tasks put into the manager's context, and how to put this card's in or take it out; absent: no ○. */
  pick?: { refs: readonly ManagerRef[]; toggle: (ref: ManagerRef) => void };
  /** The node starts the agent of a run again (`canRestartAgent`): a run whose agent ended gets the button. */
  restartable?: boolean;
  /** What the analyzer keeps of the card's task (a card of the Backlog on a board of one project). */
  mark?: AnalysisMark;
  /** What the analyzer of the card's project keeps now: given, a card of the Backlog shows its icon. */
  analysis?: AnalysisView;
  /** Whether the card names its project: on a board of every project; false on a board of one. */
  showProject?: boolean;
  /** The card is dragged (a task of the Backlog or the Queue), or no longer. */
  onDrag?: (drag: Drag | undefined) => void;
}) {
  const { card, pick } = props;
  const err = cardError(card) ? " err" : "";
  const task = taskOfCard(card);
  const title = cardTitle(card);
  // A card about a task opens the task beside the board; a run of no task opens the run.
  const href =
    task !== undefined
      ? taskHash(task, card.project)
      : `#/run/${encodeURIComponent(card.kind === "run" ? card.run.id : "")}`;
  const id = card.kind === "task" ? card.task.key : card.run.id;
  const picked = pick !== undefined && task !== undefined && hasRef(pick.refs, card.project, task);
  const actions =
    card.kind === "task" && card.column !== "done" ? (
      <CardActions
        card={card}
        notify={props.notify}
        onOpened={(w) => props.onOpened(card.project, w)}
      />
    ) : null;
  // The approval is made on the task's own card, beside the board, where the task is read in full.
  const start =
    card.kind === "task" && card.task.waitsForApproval && card.column !== "done" ? (
      <span class="ws-cacts">
        <a
          class="ws-btn"
          href={href}
          data-approve-open={card.task.key}
          title="Read the task beside the board and approve it there"
        >
          Approve…
        </a>
      </span>
    ) : card.kind === "task" &&
      (card.canceled === true || card.prClosed === true) &&
      (card.column === "backlog" || card.column === "queue") ? (
      // Its last run was canceled, or its pull request turned down: a person starts it again, so Start is in sight (F10
      // and F25 of the GitHub e2e).
      <span class="ws-cacts start">
        <button
          type="button"
          class="ws-btn"
          data-start={card.task.key}
          title={
            card.prClosed === true
              ? "The pull request of its last run was closed unmerged, so Autostart leaves it: start it again by hand, or let go of the hold (⏸)"
              : "Its last run was canceled: start the task again now"
          }
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            cardAct(cardActId(card.project, card.task.key), "start");
          }}
        >
          Start
        </button>
      </span>
    ) : card.kind === "run" &&
      props.restartable === true &&
      card.run.status === "running" &&
      card.run.agentExited !== undefined ? (
      <span class="ws-cacts">
        <RestartButton runId={card.run.id} project={card.project} notify={props.notify} />
      </span>
    ) : null;
  // A run opens on its task screen, its feed in the centre; its status opens its panel beside the board.
  const open =
    card.kind === "run" ? (
      <a
        class="ws-btn"
        href={workHash(card.project, card.run.id)}
        data-open={card.run.id}
        title="Follow the run: its feed and its steps"
      >
        Open
      </a>
    ) : null;
  if (props.row) {
    return (
      <div class="ws-lrow" data-card={id} data-project={card.project}>
        <span class={`ws-dot d-${cardTone(card)}`} />
        <a class="ws-cmain" href={href}>
          {task ? <span class="ws-mono ws-faint">{task}</span> : null}
          <span class="ws-ct">
            <TitleText text={title} />
          </span>
          {props.showProject === false ? null : <span class="ws-faint">{card.project}</span>}
        </a>
        <span class={`ws-pill p-${cardTone(card)}${err}`} title={cardNoteHint(card)}>
          {cardNote(card)}
        </span>
        {props.analysis === undefined || task === undefined ? null : (
          <AnalysisBadge taskKey={task} mark={props.mark} view={props.analysis} />
        )}
        {start ?? (open ? <span class="ws-cacts">{open}</span> : <span />)}
        {actions}
      </div>
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the card is dragged by a mouse; its menu and keys are the way without one
    <div
      class={`ws-card c-${card.column}${err}${picked ? " picked" : ""}${actions ? " acts" : ""}`}
      data-card={id}
      data-project={card.project}
      draggable={props.onDrag !== undefined && movable(card)}
      onDragStart={(e) => {
        if (props.onDrag === undefined || card.kind !== "task" || !movable(card)) return;
        e.dataTransfer?.setData("text/plain", `${card.project} ${card.task.key}`);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        props.onDrag({
          project: card.project,
          key: card.task.key,
          from: card.column,
          pinned: card.pinned === true,
        });
      }}
      onDragEnd={() => props.onDrag?.(undefined)}
    >
      <a class="ws-cmain" href={href}>
        <span class="ws-k">
          {task ? <span class="ws-mono">{task}</span> : null}
          {props.showProject === false ? null : <span class="ws-faint">{card.project}</span>}
        </span>
        <span class="ws-ct">
          <TitleText text={title} />
        </span>
        {card.kind === "task" && (card.pinned === true || cardNote(card) !== "") ? (
          <span class="ws-foot">
            <span class={`ws-pill p-${cardTone(card)}${err}`} title={cardNoteHint(card)}>
              {card.pinned === true ? (
                <span class="ws-cpin" title="Pinned: it goes first">
                  <Icon name="pin" size={13} />
                </span>
              ) : null}
              {cardNote(card)}
            </span>
            {props.analysis === undefined || task === undefined ? null : (
              <AnalysisBadge taskKey={task} mark={props.mark} view={props.analysis} />
            )}
          </span>
        ) : null}
      </a>
      {actions}
      {card.kind === "run" ? (
        <div class="ws-cfoot">
          <a
            class={`ws-pill ws-cstat p-${cardTone(card)}`}
            href={runWindowHash(card.project, card.run.id)}
            data-status-of={card.run.id}
            title="The run's window beside the board: its steps, changes and time"
          >
            {cardNote(card)}
          </a>
          {open}
        </div>
      ) : null}
      {start}
      {pick !== undefined && task !== undefined ? (
        <button
          type="button"
          class="ws-pk"
          aria-pressed={picked}
          title={
            picked ? "Take it out of the manager's context" : "Put it into the manager's context"
          }
          onClick={() => pick.toggle({ project: card.project, task })}
        >
          {picked ? "✓" : ""}
        </button>
      ) : null}
    </div>
  );
}

function Board(props: {
  data: NodeData;
  filter: ProjectFilter;
  tasks: ReadonlyMap<string, TaskRow[] | undefined>;
  pick?: { refs: readonly ManagerRef[]; toggle: (ref: ManagerRef) => void };
  view: BoardView;
}) {
  const { data, filter, tasks } = props;
  const [doneOpen, setDoneOpen] = useState(false);
  const [drag, setDrag] = useState<Drag | undefined>(undefined);
  useCardKeys();
  const restartable = data.me?.canRestartAgent === true;
  const opened = (project: string, worker: WorkerView) => {
    data.refreshWorkers(project);
    location.hash = workerHash(project, worker.wid);
  };
  const board = useMemo(() => {
    const projects: BoardProject[] = data.projects
      .filter((p) => filter.all || p.id === filter.project)
      .map((p) => {
        const rows = tasks.get(p.id);
        return {
          id: p.id,
          ...(p.autostart === undefined ? {} : { autostart: p.autostart }),
          sessions: data.runs.get(p.id)?.sessions ?? [],
          ...(rows === undefined ? {} : { tasks: rows }),
        };
      });
    return { cards: boardOf(projects), head: queueHead(projects, filter.all) };
  }, [data.projects, data.runs, filter, tasks]);
  // A drag that ends anywhere ends here too: a card dropped outside the board, a drag the browser cancelled, or a
  // card the board took away while it was dragged (it started, someone else queued it) leave no zones behind.
  const dragging = drag !== undefined;
  useEffect(() => {
    if (!dragging) return;
    const end = () => setDrag(undefined);
    document.addEventListener("dragend", end);
    document.addEventListener("drop", end);
    return () => {
      document.removeEventListener("dragend", end);
      document.removeEventListener("drop", end);
    };
  }, [dragging]);
  useEffect(() => {
    if (drag === undefined) return;
    const there = board.cards[drag.from].some(
      (c) => c.kind === "task" && c.project === drag.project && c.task.key === drag.key,
    );
    if (!there) setDrag(undefined);
  }, [board, drag]);
  const head = <QueueHeadView head={board.head} notify={data.notify} />;
  // The analyzer speaks for one project: on a board of every project its line and words are left out.
  const one = filter.all ? undefined : filter.project;
  const [analysis, setAnalysis] = useAnalysis(one, data.runs);
  // The Queue of the one project on the board (TASK-NBWQ): its switches, its Dispatcher, its holds.
  const [queueView, setQueueView] = useQueueView(one, data.projects);
  const autostartOf =
    one === undefined ? undefined : data.projects.find((p) => p.id === one)?.autostart;
  const limits = useProjectLimits(one, data.projects);
  const backlogLane = (
    <BacklogLane
      project={one}
      view={one === undefined ? undefined : analysis}
      count={board.cards.backlog.length}
      onView={setAnalysis}
      notify={data.notify}
      hold={
        one !== undefined && queueView !== undefined ? (
          <BacklogHold project={one} view={queueView} onView={setQueueView} notify={data.notify} />
        ) : null
      }
    />
  );
  const emptyQueue =
    one !== undefined && queueView !== undefined && board.cards.queue.length === 0 ? (
      <EmptyQueue project={one} view={queueView} onView={setQueueView} notify={data.notify} />
    ) : null;
  const key = (card: Card) =>
    `${card.project}:${card.kind}:${card.kind === "task" ? card.task.key : card.run.id}`;
  if (props.view === "list") {
    // What asks the person first, as the terminal UI orders it; Done folds.
    return (
      <div class="ws-list" id="ws-board" data-view="list">
        {LIST_ORDER.map((id) => {
          const c = COLUMNS.find((x) => x.id === id);
          const cards = board.cards[id];
          const folded = id === "done" && !doneOpen;
          return (
            <section key={id} data-column={id}>
              <button
                type="button"
                class="ws-lgrp ws-chip"
                aria-expanded={!folded}
                onClick={() => id === "done" && setDoneOpen(!doneOpen)}
              >
                {c?.title} <span class="ws-faint">{cards.length}</span>
              </button>
              {id === "running" ? (
                <>
                  <QueueSwitch head={board.head} notify={data.notify} />
                  {head}
                </>
              ) : null}
              {id === "backlog" && one !== undefined ? backlogLane : null}
              {id === "queue" ? emptyQueue : null}
              {folded
                ? null
                : cards.map((card) => (
                    <CardView
                      key={key(card)}
                      card={card}
                      notify={data.notify}
                      onOpened={opened}
                      restartable={restartable}
                      row
                      showProject={filter.all}
                    />
                  ))}
            </section>
          );
        })}
      </div>
    );
  }
  // The head of the board: one lane per column, who works it, its count and its switches (docs/ui.md, the factory's
  // stages). The columns keep their width under it: a lane says what an empty column is for.
  const lanes = COLUMNS.map((c) =>
    c.id === "backlog" ? (
      <div key={c.id}>{backlogLane}</div>
    ) : (
      <Lane
        key={c.id}
        kind={c.id}
        tip={LANE_TIP[c.id]}
        title={c.title}
        count={board.cards[c.id].length}
        limit={
          c.id === "running" ? (
            <RunningLimit
              project={one}
              autostart={autostartOf}
              limits={limits}
              notify={data.notify}
            />
          ) : c.id === "waiting" ? (
            <WaitingLimit
              project={one}
              autostart={autostartOf}
              limits={limits}
              notify={data.notify}
            />
          ) : null
        }
        controls={
          c.id === "queue" && one !== undefined && queueView !== undefined ? (
            <QueueLaneControls
              project={one}
              view={queueView}
              onView={setQueueView}
              notify={data.notify}
            />
          ) : c.id === "running" ? (
            <QueueSwitch head={board.head} notify={data.notify} />
          ) : null
        }
      >
        {c.id === "queue" && one !== undefined && queueView !== undefined ? (
          <DispatcherLine
            project={one}
            view={queueView}
            onView={setQueueView}
            notify={data.notify}
          />
        ) : null}
        {c.id === "running" ? head : null}
      </Lane>
    ),
  );
  const template = COLUMNS.map(() => BOARD_COLUMN).join(" ");
  return (
    <div class="ws-boardwrap">
      {board.head.problem === undefined ? null : board.head.target?.scope === "project" ? (
        <StopBanner
          problem={board.head.problem}
          project={board.head.target.project}
          notify={data.notify}
        />
      ) : board.head.problem_project !== undefined ? (
        <StopBanner
          problem={board.head.problem}
          project={board.head.problem_project}
          named
          notify={data.notify}
        />
      ) : null}
      <div class="ws-lanes" id="ws-lanes" style={{ gridTemplateColumns: template }}>
        {lanes}
      </div>
      <div
        class="ws-board"
        id="ws-board"
        data-view="kanban"
        style={{ gridTemplateColumns: template }}
      >
        {COLUMNS.map((c) => (
          <section
            key={c.id}
            class={`ws-col${drag === undefined ? "" : " dragging"}`}
            data-column={c.id}
            aria-label={c.title}
          >
            {board.cards[c.id].map((card) => (
              <CardView
                key={`${card.project}:${card.kind}:${card.kind === "task" ? card.task.key : card.run.id}`}
                card={card}
                notify={data.notify}
                onOpened={opened}
                restartable={restartable}
                onDrag={setDrag}
                {...(props.pick ? { pick: props.pick } : {})}
                showProject={filter.all}
              />
            ))}
            {c.id === "queue" ? emptyQueue : null}
            {drag === undefined ? null : (
              <DropZones
                column={c.id}
                drag={drag}
                onDrop={(zone) => {
                  const d = drag;
                  setDrag(undefined);
                  // A drop that changes nothing says so: the card moved or changed while it was dragged.
                  if (!cardAct(cardActId(d.project, d.key), ZONE_ACT[zone])) {
                    data.notify(dropRefused(d.key, zone), false);
                  }
                }}
              />
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

/**
 * Under the title of the Queue column: why it does not start what it holds, and Start/Stop of the queue of the node
 * (every project on the board) or of the project. Stop pauses only new starts: runs go on and resume after a decision.
 */
function QueueHeadView(props: { head: QueueHead; notify: (text: string, ok: boolean) => void }) {
  const { head } = props;
  const [open, setOpen] = useState(false);
  // A pause is shown by the switch of the lane; only a queue stopped for another reason says why here.
  const line = head.pause !== undefined ? undefined : head.line;
  const reasons = head.projects ?? [];
  if (line === undefined && reasons.length <= 1) return null;
  return (
    <>
      <div class="ws-qhead" data-queue={head.paused ? "paused" : "on"}>
        {line === undefined ? null : reasons.length > 1 ? (
          <button
            type="button"
            class="ws-qwhy ws-qmore"
            id="ws-qwhy"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {line} · {open ? "hide" : "see why"}
          </button>
        ) : (
          <span class="ws-qwhy" title={head.detail ?? line}>
            {line}
          </span>
        )}
        {reasons.length === 1 && reasons[0]?.paused ? (
          <ProjectStart project={reasons[0].id} notify={props.notify} />
        ) : null}
      </div>
      {open && reasons.length > 1 ? (
        <ul class="ws-qlist" id="ws-qlist">
          {reasons.map((r) => (
            <li key={r.id} data-project={r.id}>
              <span>
                <b>{r.id}</b> <span class="ws-faint">{r.why}</span>
              </span>
              {r.paused ? <ProjectStart project={r.id} notify={props.notify} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * The switch of Running: whether the queue starts tasks, of the project on its board or of the node on the board of
 * every project. Off pauses only new starts: runs go on and resume after a decision.
 */
function QueueSwitch(props: { head: QueueHead; notify: (text: string, ok: boolean) => void }) {
  const api = useClient();
  const { head } = props;
  // What was asked, until the node's next look says it: the node reads the registry every 5 s.
  const [asked, setAsked] = useState<boolean | undefined>(undefined);
  useEffect(() => setAsked(undefined), [head.paused, head.pause?.at]);
  const target = head.target;
  if (target === undefined) return null;
  const paused = asked ?? head.paused;
  const node = target.scope === "node";
  const what = node ? "every project's queue" : "this project's queue";
  return (
    <LaneSwitch
      word={node ? "All on" : "On"}
      id="ws-queue-on"
      label={node ? "Every project's queue" : "This project's queue"}
      title={
        paused
          ? `Resume ${what}: ready tasks start on their own`
          : `Pause ${what}: nothing new starts; runs go on`
      }
      checked={!paused}
      onChange={(on) => {
        setAsked(!on);
        api
          .pauseQueue(!on, target.scope === "project" ? target.project : undefined)
          .catch((e: unknown) => {
            setAsked(undefined);
            props.notify(
              `The queue could not be ${on ? "resumed" : "paused"}: ${String(e)}`,
              false,
            );
          });
      }}
    />
  );
}

/**
 * Over the board of one project: why its starts stop, in full, and what fixes it (docs/ui.md, "State and errors"): the
 * queue turned on again, or the command to run on the node's machine.
 */
function StopBanner(props: {
  problem: StopProblem;
  project: string;
  /** On the board of every project: the banner names the project it is about. */
  named?: boolean;
  notify: (text: string, ok: boolean) => void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const { action, code, engine } = props.problem;
  useEffect(() => {
    usage.boardBlocked({ code, ...(engine === undefined ? {} : { engine }) });
    return () => usage.boardBlocked(undefined);
  }, [code, engine]);
  return (
    <div class="ws-stopban" id="ws-stop-banner" role="status">
      <span class="ws-stopban-t">
        <b>
          {props.named ? `${props.project}: ` : ""}
          {props.problem.short}.
        </b>{" "}
        {props.problem.long}
        {/[.!?]$/.test(props.problem.long) ? "" : "."}
        {props.problem.readiness ? (
          <>
            {" "}
            <a class="ws-stopban-a" id="ws-stop-readiness" href={hashOf({ kind: "readiness" })}>
              Open Readiness
            </a>
          </>
        ) : null}
        {props.problem.connectors === undefined ? null : (
          <>
            {" "}
            <a
              class="ws-stopban-a"
              id="ws-stop-connectors"
              href={needsLink(props.problem.connectors, props.project).href}
            >
              {needsLink(props.problem.connectors, props.project).label}
            </a>
          </>
        )}
        {props.problem.rules ? (
          <>
            {" "}
            <a
              class="ws-stopban-a"
              id="ws-stop-rules"
              href={hashOf({ kind: "settings", project: props.project, section: "pipelines" })}
            >
              Set which pipeline takes a task
            </a>
          </>
        ) : null}
      </span>
      {action?.kind === "resume" ? (
        <button
          type="button"
          class="ws-btn"
          id="ws-stop-resume"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            api
              .pauseQueue(false, props.project)
              .catch((e: unknown) =>
                props.notify(`The queue could not be turned on: ${String(e)}`, false),
              )
              .finally(() => setBusy(false));
          }}
        >
          Turn the queue on
        </button>
      ) : action?.kind === "pass_limit" ? (
        <button
          type="button"
          class="ws-btn"
          id="ws-stop-pass-limit"
          disabled={busy}
          title="Start the tasks now and start that agent again, without waiting for the limit; an agent that meets the limit again stops the starts again"
          onClick={() => {
            setBusy(true);
            api
              .changeQueue({ pass_limit: true }, props.project)
              .then(() => props.notify("The node starts again at its next look", true))
              .catch((e: unknown) =>
                props.notify(`The limit could not be passed: ${String(e)}`, false),
              )
              .finally(() => setBusy(false));
          }}
        >
          Start anyway
        </button>
      ) : action?.kind === "command" ? (
        <span class="ws-stopban-cmd">
          <code>{action.command}</code>
          <button
            type="button"
            class="ws-btn"
            id="ws-stop-copy"
            data-track="copy"
            title="Copy the command; run it in a terminal of the node's machine"
            onClick={() => {
              void navigator.clipboard?.writeText(action.command);
              props.notify("Copied: run it in a terminal of the node's machine", true);
            }}
          >
            Copy
          </button>
        </span>
      ) : null}
    </div>
  );
}

/** Start of one project's queue that its own pause holds, on the board of every project. */
function ProjectStart(props: { project: string; notify: (text: string, ok: boolean) => void }) {
  const api = useClient();
  const [asked, setAsked] = useState(false);
  return (
    <button
      type="button"
      class="ws-chip ws-qbtn"
      data-start={props.project}
      disabled={asked}
      title={`Resume the queue of ${props.project}: its ready tasks start on their own`}
      onClick={() => {
        setAsked(true);
        api.pauseQueue(false, props.project).catch((e: unknown) => {
          setAsked(false);
          props.notify(`The queue of ${props.project} could not be resumed: ${String(e)}`, false);
        });
      }}
    >
      <Icon name="play" size={13} />
      Start {props.project}
    </button>
  );
}

/** What the ⓘ of each column but the Backlog says: who works it and what it holds. */
const LANE_TIP: Record<Exclude<Column, "backlog">, string> = {
  queue:
    "What the node starts next, in order. Auto on: when fewer than min tasks are queued, Autostart takes ready tasks of the Backlog up to size, chosen by the Dispatcher (an agent) or in the Backlog's order, as its settings say. Drag a card here: to the top half to go next, to the bottom half to go last.",
  running: "The runs whose agents work now. Drag a card here to start it now.",
  waiting: "Runs that wait for you: a gate, a question, a pause or an agent that ended.",
  done: "What finished last: runs, and tasks closed without a run.",
};

type Mode = "manager" | "worker";

export type BoardView = "kanban" | "list";
const LIST_ORDER: readonly Column[] = ["waiting", "running", "queue", "backlog", "done"];
const VIEW_KEY = "kodel.board.view";

function Composer(props: {
  data: NodeData;
  filter: ProjectFilter;
  mode: Mode;
  setMode: (m: Mode) => void;
  /** The tasks picked on the board for the manager's context. */
  refs: readonly ManagerRef[];
  onUnpick: (ref: ManagerRef) => void;
  /** The engines the node starts a manager with (empty: none; absent: not read yet), and what is picked. */
  engines: readonly ManagerEngine[] | undefined;
  choice: ManagerChoice;
  setChoice: (choice: ManagerChoice) => void;
  /** Starts the manager where this screen stands (`session-place.tsx`): the words, the tasks picked, the choice. */
  onStartManager: (
    text: string,
    refs: readonly ManagerRef[],
    choice: ManagerStart,
    files?: StartFiles,
  ) => void;
  /** A worker's session was opened with these words. */
  onWorkerOpened: (project: string, wid: string, text: string) => void;
}) {
  const api = useClient();
  const { data, filter, mode, setMode, refs, engines, choice } = props;
  const served = data.projects.filter(isServed);
  const [project, setProject] = useState(filter.all ? "" : filter.project);
  // What was typed survives a node that drops and a reload (draft.ts); sending clears it.
  const [text, setText] = useDraft(COMPOSER_DRAFT, "", (t) => t.trim() === "");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const platform = usePlatform();
  // The first message's files wait in a draft of their own until the session exists (`docs/attachments.md`).
  // Kept for the tab: a start that fails, or a reload, brings the same draft's files back as chips.
  const [draft, setDraftState] = useState(composerDraftId);
  const setDraft = (id: string) => {
    keepDraftId(id);
    setDraftState(id);
  };
  const draftOps = useMemo<AttachOps>(
    () => ({
      upload: (file, name, opts) => api.draftAttach(draft, file, name, opts),
      list: () => api.draftAttachments(draft),
      remove: (att) => api.draftAttachmentRemove(draft, att),
    }),
    [draft],
  );
  const [dropping, setDropping] = useState(false);
  // A project picked on the left is the one a new session is about, until the person picks another here.
  useEffect(() => {
    if (!filter.all) setProject(filter.project);
  }, [filter]);

  const worker = mode === "worker";
  const [workerEngines, workerEngine, setWorkerEngine] = useWorkerEngines(worker ? project : "");
  // The `/` menu: the skills the agent of the session will have (a worker's project, or the node's manager).
  const skills = useSkills(worker ? { kind: "worker", project } : { kind: "manager" });
  const filesOn =
    platform.fileUpload !== false &&
    // the first message's files go to a draft the node's manager service keeps, for a worker too
    data.managers !== null &&
    (worker ? project !== "" : engines !== undefined && engines.length > 0);
  const attach = useAttachments(draftOps, filesOn, draft);
  const fileIds = readyIds(attach.chips);
  const startFiles: StartFiles | undefined =
    fileIds.length === 0 ? undefined : { draft, attachments: fileIds };
  // A worker is a session of its own, in a worktree of its own: no task and no pipeline unless the person asks it.
  const session = useOpenSession(
    undefined,
    project,
    text.trim(),
    data.notify,
    (opened) => {
      const words = text.trim();
      setText("");
      attach.clear();
      setDraft(newDraftId());
      data.refreshWorkers(project);
      props.onWorkerOpened(project, opened.wid, words);
    },
    workerEngine,
    startFiles,
  );
  // An older node has no manager sessions (`null`): its input says so and sends nothing.
  const noEngine = engines !== undefined && engines.length === 0;
  const managers = data.managers !== null && !noEngine;
  const modelMissing = !worker && needsModel(engines ?? [], choice);
  const canSend =
    !busy &&
    !session.busy &&
    attach.blocked === undefined &&
    text.trim() !== "" &&
    (worker ? project !== "" : managers && !modelMissing);
  const hint = worker
    ? project === ""
      ? "Pick a project for the worker."
      : `Opens a session in ${project}, in a worktree of its own. It makes a task or runs a pipeline only if you ask it to.`
    : data.managers === null
      ? "This node has no manager sessions yet: update kodel, or write to a worker."
      : noEngine
        ? "This node has no engine to start a manager with."
        : modelMissing
          ? (engines?.find((e) => e.name === choice.engine)?.models ?? []).length > 0
            ? `Pick a model for ${choice.engine}: it starts with none of its own.`
            : `${choice.engine} starts with no model of its own and has not listed its models: check it in Settings → Manager.`
          : undefined;

  const send = () => {
    if (!canSend) return;
    // The words stay in the field's draft until the session exists: a start that fails gives them back.
    if (worker) session.open();
    else props.onStartManager(text.trim(), refs, startOptions(choice), startFiles);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for files; the + button is the keyboard way
    <div
      class={`ws-composer${dropping ? " ws-filedrop" : ""}`}
      onDragOver={(e) => {
        if (!filesOn || e.dataTransfer?.types.includes("Files") !== true) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        // Leaving a child of the composer is not leaving it.
        if (e.currentTarget === e.target) setDropping(false);
      }}
      onDrop={(e) => {
        setDropping(false);
        if (filesOn) attach.onDrop(e);
      }}
    >
      {session.sheet}
      <div class="ws-comp">
        <div class="ws-newrow">
          <fieldset class="ws-chips" aria-label="Who the session is with">
            {(["manager", "worker"] as const).map((m) => (
              <button
                key={m}
                type="button"
                class="ws-chip"
                id={`ws-mode-${m}`}
                aria-pressed={mode === m}
                onClick={() => {
                  setMode(m);
                  field.current?.focus();
                }}
              >
                {m === "manager" ? "Manager" : "Worker"}
              </button>
            ))}
          </fieldset>
          {worker && workerEngines.length > 0 ? (
            <Picker
              id="ws-new-worker-engine"
              class="ws-opt"
              value={workerEngine}
              label="Engine of the session"
              title="The engine is chosen when the session starts; the model can be changed later"
              options={workerEngines.map((e) => ({ value: e.name, label: e.name }))}
              onChange={setWorkerEngine}
            />
          ) : null}
          <Picker
            id="ws-new-project"
            class="ws-opt"
            value={project}
            label="Project"
            options={[
              { value: "", label: worker ? "Pick a project…" : "All projects" },
              ...served.map((p) => ({ value: p.id, label: p.id })),
            ]}
            onChange={setProject}
          />
        </div>
        <PromptBox
          id="ws-new-text"
          sendId="ws-new-send"
          field={field}
          boxClass={`m-${mode}`}
          value={text}
          onInput={setText}
          onSend={send}
          canSend={canSend}
          placeholder={worker ? "What should the worker do?" : "Ask the manager…"}
          skills={skills}
          label={worker ? "Task for a worker" : "Message to the manager"}
          sendLabel={worker ? "Create the task" : "Start a manager session"}
          {...(filesOn
            ? {
                lead: <AttachButton attach={attach} pre="ws-new" disabled={busy || session.busy} />,
                onPaste: attach.onPaste,
              }
            : {})}
          {...(attach.blocked === undefined ? {} : { sendTitle: attach.blocked })}
          hintId="ws-new-hint"
          {...(hint === undefined ? {} : { hint })}
          {...(worker || !managers ? {} : { tools: <MicButton manager={VOICE_NEW} /> })}
          {...(worker || !managers || engines === undefined
            ? {}
            : {
                options: (
                  <ManagerOptions
                    pre="ws-new"
                    engine={{
                      pick: engines.map((e) => ({ value: e.name, label: e.name })),
                      value: choice.engine,
                      // another engine starts from its own defaults
                      onChange: (name) => props.setChoice({ engine: name }),
                    }}
                    models={engineOf(engines, choice.engine)?.models ?? []}
                    {...(choice.model === undefined ? {} : { model: choice.model })}
                    onModel={(model) =>
                      props.setChoice({
                        ...choice,
                        model,
                        // an effort the new model does not take is dropped
                        ...(choice.effort !== undefined &&
                        !effortsOf(engineOf(engines, choice.engine), model).includes(choice.effort)
                          ? { effort: undefined }
                          : {}),
                      })
                    }
                    efforts={effortsOf(engineOf(engines, choice.engine), choice.model)}
                    {...(choice.effort === undefined ? {} : { effort: choice.effort })}
                    onEffort={(effort) => props.setChoice({ ...choice, effort })}
                  />
                ),
              })}
          above={
            <>
              <ChipRow attach={attach} pre="ws-new" />
              {!worker && refs.length > 0 ? (
                <div class="ws-ctxrow" id="ws-new-refs">
                  {refs.map((r) => (
                    <span
                      key={`${r.project}:${r.task}`}
                      class="ws-ctxchip"
                      data-ref={`${r.project}/${r.task}`}
                    >
                      <span class="ws-mono">{r.task}</span>
                      <span class="ws-faint">{r.project}</span>
                      <button
                        type="button"
                        class="ws-x"
                        aria-label={`Take ${r.task} out of the context`}
                        onClick={() => props.onUnpick(r)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </>
          }
        />
      </div>
    </div>
  );
}

/** A draft's id, made here: 32 hex digits the node keeps the first message's files under. */
function newDraftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const DRAFT_ID_KEY = "kodel.composer.draft";

function keepDraftId(id: string): void {
  try {
    sessionStorage.setItem(DRAFT_ID_KEY, id);
  } catch {
    // no storage: the draft lasts as long as the field
  }
}

/** The draft of this tab's field that starts a session; a sent message's files stop waiting in it, so it is reused. */
function composerDraftId(): string {
  try {
    const kept = sessionStorage.getItem(DRAFT_ID_KEY);
    if (kept !== null && /^[0-9a-f]{32}$/.test(kept)) return kept;
  } catch {
    // no storage: a new one
  }
  const made = newDraftId();
  keepDraftId(made);
  return made;
}

/** The files of a new session's first message: its draft and their ids. */
export interface StartFiles {
  draft: string;
  attachments: string[];
}

/** The engine picked last for a worker session, kept on this device. */
const WORKER_ENGINE_KEY = "kodel.worker.engine";

/**
 * The engines a project starts a session by hand with (`worker: sdk`), and the one picked: the one picked last on this
 * device if the project offers it, else the project's default. Nothing for no project.
 */
function useWorkerEngines(
  project: string,
): [readonly WorkerEngine[], string | undefined, (name: string) => void] {
  const api = useClient();
  const [engines, setEngines] = useState<readonly WorkerEngine[]>([]);
  const [picked, setPicked] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(WORKER_ENGINE_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  });
  useEffect(() => {
    if (project === "") {
      setEngines([]);
      return;
    }
    let live = true;
    api
      .workerEngines(project)
      // A session starts only on an engine that is ready; the pipelines screen shows the others with why.
      .then((list) => live && setEngines(list.filter((e) => e.ready !== false)))
      .catch(() => live && setEngines([]));
    return () => {
      live = false;
    };
  }, [project]);
  const engine = engines.some((e) => e.name === picked)
    ? picked
    : (engines.find((e) => e.default)?.name ?? engines[0]?.name);
  const pick = (name: string) => {
    setPicked(name);
    try {
      localStorage.setItem(WORKER_ENGINE_KEY, name);
    } catch {
      // Kept for this page only.
    }
  };
  return [engines, engine, pick];
}

/**
 * The engines the node starts a manager with (the ready ones), and the choice a new conversation starts with: the last
 * one on this device as long as the node still offers it (`manager-choice.ts`).
 */
function useManagerChoice(
  supported: boolean,
): [readonly ManagerEngine[] | undefined, ManagerChoice, (choice: ManagerChoice) => void] {
  const api = useClient();
  const [engines, setEngines] = useState<readonly ManagerEngine[] | undefined>();
  const [saved, setSaved] = useState<ManagerChoice>(readChoice);
  useEffect(() => {
    if (!supported) return;
    // the node lists every engine kodel knows; only a ready one starts a conversation
    api
      .managerEngines()
      .then((all) => setEngines(all.filter((e) => e.ready)))
      .catch(() => setEngines([]));
  }, [supported]);
  const choice = resolveChoice(engines ?? [], saved);
  const pick = (next: ManagerChoice) => {
    setSaved(next);
    keepChoice(next);
  };
  return [engines, choice, pick];
}

/** How often the board asks the node's doctor again: it starts each trusted plugin to ask its tracker. */
const PLUGIN_DOCTOR_MS = 5 * 60_000;

/**
 * A line above the board for each project with a plugin source that is broken, not trusted, short of a secret or of
 * the node's GitHub sign-in, or whose tracker says it is not set up (`kodel plugin doctor`); it links to the
 * project's plugin settings. A node of an older build has no doctor: nothing is shown.
 */
function PluginBanners(props: { projects: readonly string[] }) {
  const api = useClient();
  const [banners, setBanners] = useState<ReadonlyMap<string, PluginBanner>>(new Map());
  const key = props.projects.join("\n");
  useEffect(() => {
    let live = true;
    const read = async () => {
      const next = new Map<string, PluginBanner>();
      for (const id of props.projects) {
        const banner = await api
          .pluginDoctor(id)
          .then(pluginBanner)
          .catch(() => undefined);
        if (banner !== undefined) next.set(id, banner);
      }
      if (live) setBanners(next);
    };
    void read();
    const timer = setInterval(read, PLUGIN_DOCTOR_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key]);
  if (banners.size === 0) return null;
  return (
    <div class="ws-plugin-banners" id="ws-plugin-banners">
      {[...banners].map(([project, b]) => (
        <p class="ws-plugin-banner" key={project} data-project={project} data-plugin={b.plugin}>
          <span>
            {props.projects.length > 1 ? `${project}: ` : ""}
            {b.text}
          </span>
          <a href={settingsHash(project, "sources")}>Open its task sources</a>
        </p>
      ))}
    </div>
  );
}

/** What a new manager conversation starts with, as the node takes it. */
export type ManagerStart = ReturnType<typeof startOptions>;

const engineOf = (engines: readonly ManagerEngine[], name: string | undefined) =>
  engines.find((e) => e.name === name);

/** The draft of the field that starts a session. */
export const COMPOSER_DRAFT = "composer";

export function Home(props: {
  data: NodeData;
  filter: ProjectFilter;
  onStartManager: (
    text: string,
    refs: readonly ManagerRef[],
    choice: ManagerStart,
    files?: StartFiles,
  ) => void;
  onWorkerOpened: (project: string, wid: string, text: string) => void;
}) {
  const { data, filter } = props;
  const projects = data.projects
    .filter((p) => isServed(p) && (filter.all || p.id === filter.project))
    .map((p) => p.id);
  const [tasks, , refreshing] = useTasks(data, projects);
  const one = boardProject(filter, projects);
  const startsEmpty = useEmptyBoard(data, one, tasks);
  // A new task goes to the project the board is narrowed to, else to the open one.
  const target = filter.all ? data.project : filter.project;
  const canCreate = data.me?.canCreateTask === true && target !== undefined;
  const [mode, setMode] = useState<Mode>("manager");
  const [refs, setRefs] = useState<ManagerRef[]>([]);
  const [view, setViewState] = useState<BoardView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "kanban";
    } catch {
      return "kanban";
    }
  });
  const setView = (v: BoardView) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Kept for this page only.
    }
  };
  // A phone reads the board as a list, the same order the terminal UI keeps.
  const wide = useWide();
  const shown: BoardView = wide ? view : "list";
  const [engines, choice, setChoice] = useManagerChoice(data.managers !== null);
  const toggle = (ref: ManagerRef) =>
    setRefs((old) =>
      hasRef(old, ref.project, ref.task)
        ? old.filter((r) => !(r.project === ref.project && r.task === ref.task))
        : [...old, ref],
    );
  return (
    <div class="ws-view ws-home" id="ws-home">
      <header class="ws-head" data-tauri-drag-region>
        <h1>New session</h1>
        <span class="ws-faint">{filter.all ? "all projects" : filter.project}</span>
        <Refreshing on={refreshing} />
        <span class="ws-sp" />
        {canCreate ? (
          <button
            type="button"
            class="ws-btn ws-newtask"
            id="ws-new-task"
            onClick={() => {
              location.hash = `#/task-new/${encodeURIComponent(target ?? "")}`;
            }}
          >
            + New task
          </button>
        ) : null}
        {wide ? (
          <fieldset class="ws-chips" aria-label="View of the board">
            {(["kanban", "list"] as const).map((v) => (
              <button
                key={v}
                type="button"
                class="ws-chip"
                data-track="filter_change"
                id={`ws-view-${v}`}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v === "kanban" ? "Kanban" : "List"}
              </button>
            ))}
          </fieldset>
        ) : null}
      </header>
      <div class="ws-homebody">
        <PluginBanners projects={projects} />
        {startsEmpty && one !== undefined ? (
          <BoardStart key={one} project={one} />
        ) : (
          <Board
            data={data}
            filter={filter}
            tasks={tasks}
            view={shown}
            {...(mode === "manager" && data.managers !== null ? { pick: { refs, toggle } } : {})}
          />
        )}
      </div>
      {mode === "manager" ? <VoicePanel manager={VOICE_NEW} /> : null}
      <Composer
        data={data}
        filter={filter}
        mode={mode}
        setMode={setMode}
        refs={refs}
        onUnpick={toggle}
        engines={engines}
        choice={choice}
        setChoice={setChoice}
        onStartManager={props.onStartManager}
        onWorkerOpened={props.onWorkerOpened}
      />
    </div>
  );
}
