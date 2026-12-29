/** @jsxImportSource preact */
/**
 * The workspace of a wide screen: the projects, the places and the sessions on the left, the place itself in the
 * centre, and the windows the person opened (tasks, the panels of runs) on the right. A narrow screen keeps the tabs of
 * `App`.
 */

import type { ManagerView, Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { AddProject, BrokenProject } from "./add-project";
import { ArtifactScreen } from "./artifact-screen";
import { dropForms, keepsForms } from "./automation-form";
import {
  AutomationPanel,
  AutomationsScreen,
  automationTitle,
  freshAutomations,
} from "./automations";
import {
  AUTOMATION_PANEL_EVENT,
  type AutomationPanelDetail,
  isAutomationWindow,
} from "./automations-model";
import { useProjectMe } from "./card-gate";
import { CATALOG_WINDOW_EVENT, CatalogPluginPanel, type CatalogWindowDetail } from "./catalog";
import { usePlatform } from "./context";
import { FEEDBACK_WINDOW_EVENT, FeedbackButton, FeedbackPanel } from "./feedback";
import { FileWindow } from "./file-window";
import { useTasks } from "./home";
import { Icon } from "./icons";
import {
  INSTALLED_WINDOW_EVENT,
  InstalledPluginPanel,
  type InstalledWindowDetail,
} from "./installed";
import { SCREEN_WINDOW_EVENT, type ScreenWindowDetail, screenRefOf } from "./live-screen-model";
import type { NodeData } from "./node-data";
import type { NodeMenu } from "./node-menu";
import { NodeSwitchTop } from "./node-switch-top";
import { type PanelHead, Panels, type RefWords } from "./panels";
import {
  CENTER_MIN,
  closePanel,
  closeRef,
  EMPTY,
  fit,
  hereOf,
  hidePanels,
  type Layout,
  openFromMain,
  openInside,
  PANEL_MIN,
  panelCount,
  panelsOf,
  replaceRef,
  roomForPanel,
  shownAnywhere,
  usedWidth,
} from "./panels-model";
import {
  PIPELINE_CHANGE_DONE_EVENT,
  PIPELINE_CHANGE_WINDOW_EVENT,
  PipelineChangePanel,
  type PipelineChangeWindowDetail,
} from "./pipeline-change";
import {
  NewPipelineScreen,
  PipelineScreen,
  PipelinesScreen,
  ProposalScreen,
  proposalsWaiting,
  STEP_WINDOW_EVENT,
  StepWindow,
  type StepWindowDetail,
} from "./pipelines";
import { PluginScreen, PluginsScreen, usePluginProposalCount } from "./plugin-dev";
import { PLUGIN_PANEL_EVENT, type PluginPanelDetail, PluginPanelView } from "./plugin-places";
import { PLUGIN_WINDOW_EVENT, PluginPanel, type PluginWindowDetail } from "./plugin-screen";
import { isServed, isWaiting } from "./projects";
import { ReadinessScreen } from "./readiness";
import { ScreenWindow } from "./screen-window";
import { SessionPlace } from "./session-place";
import { ProjectSettingsScreen } from "./settings";
import { projectSection } from "./settings-menu";
import { SKILL_PROPOSAL_WINDOW_EVENT, SkillProposalPanel } from "./skill-proposal";
import { SKILL_WINDOW_EVENT, SkillPanel, type SkillWindowDetail } from "./skills-section";
import {
  FILE_WINDOW_EVENT,
  type FileWindowDetail,
  RunPanel,
  type RunWindowToggle,
  runWindowTitle,
  TaskFeedScreen,
} from "./task-feed";
import { NewTaskScreen } from "./task-new";
import { TaskPanel } from "./task-panel";
import { TasksTab } from "./tasks";
import { TerminalPanel } from "./terminal";
import { ThemeButton } from "./theme";
import { Toast } from "./ui";
import { usage } from "./usage";
import { outcomeOf, panelOf, placeOf } from "./usage-model";
import { UsageAsk, UsageDetails } from "./usage-ui";
import { VoiceMark } from "./voice";
import { WorkspacePanel } from "./where";
import {
  WORKSPACE_WINDOW_EVENT,
  type WorkspaceWindowDetail,
  wfileRefOf,
  workspaceTitle,
} from "./where-model";
import { useWide, WIDE_QUERY } from "./wide";
import {
  dotOf,
  fileName,
  fileRefOf,
  fileWinId,
  hashOf,
  leftColumnOf,
  leftCurrentOf,
  type ProjectFilter,
  panelRefOf,
  projectOfRun,
  runStateText,
  settingsHash,
  slugTaskProjects,
  stepRefOf,
  targetOf,
  type WinRef,
  type WsRoute,
  windowOf,
  workerHash,
  workHash,
  workTitle,
} from "./workspace-model";
import { FilesPanel, HistoryPanel, WorkspaceFileView } from "./workspace-windows";

/** The width of the left column, as a person drags it; kept on this device. The panels keep their own widths. */
/** The panels kept for a node, or none when what is kept is not a layout (another version wrote it, or nothing). */
function readLayout(key: string): Layout {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return EMPTY;
    const kept = JSON.parse(raw) as Partial<Layout>;
    const ok =
      Array.isArray(kept.cols) &&
      typeof kept.seq === "number" &&
      kept.cols.every((c) => Array.isArray((c as { panels?: unknown }).panels));
    return ok ? (kept as Layout) : EMPTY;
  } catch {
    return EMPTY;
  }
}

const WIDTHS_KEY = "kodel.workspace.widths";
const LEFT = { initial: 256, min: 180, max: 480 };
const clampTo = (limits: { min: number; max: number }, value: number) =>
  Math.round(Math.min(limits.max, Math.max(limits.min, value)));

function usePanelWidths(): [{ left: number }, (width: number, keep: boolean) => void] {
  const [widths, setWidths] = useState(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as { left?: unknown };
      return { left: typeof kept.left === "number" ? clampTo(LEFT, kept.left) : LEFT.initial };
    } catch {
      return { left: LEFT.initial };
    }
  });
  const set = (width: number, keep: boolean) => {
    const next = { left: clampTo(LEFT, width) };
    setWidths(next);
    if (keep) {
      try {
        localStorage.setItem(WIDTHS_KEY, JSON.stringify(next));
      } catch {
        // Kept for this page only.
      }
    }
  };
  return [widths, set];
}

/** The edge of the left column a person drags to change its width; a double click gives it its first width back. */
function Resizer(props: { onWidth: (width: number, keep: boolean) => void }) {
  return (
    <button
      type="button"
      class="ws-resize l"
      id="ws-resize-left"
      aria-label="Width of the left column"
      title="Drag to change the width; a double click resets it"
      onPointerDown={(e) => {
        e.preventDefault();
        const handle = e.currentTarget as HTMLElement;
        handle.setPointerCapture(e.pointerId);
        document.body.classList.add("ws-resizing");
        const move = (m: PointerEvent) => props.onWidth(m.clientX, false);
        const up = (u: PointerEvent) => {
          props.onWidth(u.clientX, true);
          document.body.classList.remove("ws-resizing");
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      }}
      onDblClick={() => props.onWidth(LEFT.initial, true)}
      onKeyDown={(e) => {
        // Arrows move the edge by 16 px, as a drag would.
        const step = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (step === 0) return;
        e.preventDefault();
        const edge = (e.currentTarget as HTMLElement).getBoundingClientRect();
        props.onWidth(edge.left + edge.width / 2 + step, true);
      }}
    />
  );
}

/** The groups of the left column a person folded (`managers`, `sessions`, `project:<id>`); kept on this device. */
const FOLDED_KEY = "kodel.workspace.folded";

function useFolded(): [(group: string) => boolean, (group: string) => void] {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as unknown;
      return new Set(Array.isArray(kept) ? kept.filter((g) => typeof g === "string") : []);
    } catch {
      return new Set();
    }
  });
  const toggle = (group: string) =>
    setFolded((old) => {
      const next = new Set(old);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]));
      } catch {
        // Kept for this page only.
      }
      return next;
    });
  return [(group) => folded.has(group), toggle];
}

/** The caption of a group of the left column: a click folds or unfolds it; folded, it says how many it holds. */
function GroupHead(props: {
  id: string;
  label: string;
  folded: boolean;
  count: number;
  onToggle: () => void;
  /** A project's caption, under Sessions: smaller. */
  sub?: boolean;
}) {
  return (
    <button
      type="button"
      class={props.sub ? "ws-sproj" : "ws-cap"}
      data-track="sessions_fold"
      id={props.id}
      aria-expanded={!props.folded}
      onClick={props.onToggle}
    >
      <span class="ws-fold">{props.folded ? "▸" : "▾"}</span>
      <span class="ws-lbl">{props.label}</span>
      {props.folded && props.count > 0 ? <span class="ws-gcount">{props.count}</span> : null}
    </button>
  );
}

function ProjectSwitch(props: {
  data: NodeData;
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
}) {
  const { data, filter } = props;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // A click anywhere else, or Escape, closes the menu.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const label = filter.all ? "All projects" : filter.project;
  const pick = (f: ProjectFilter) => {
    props.onFilter(f);
    setOpen(false);
  };
  return (
    <div class="ws-projsw" ref={box}>
      <button
        type="button"
        id="ws-project"
        class="ws-projbtn"
        data-track="project_switch"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span class="ws-logo">K</span>
        <span class="ws-pt">
          <span class="ws-pn">{label}</span>
          <span class="ws-ps">
            {data.projects.length} {data.projects.length === 1 ? "project" : "projects"}
          </span>
        </span>
        <span class="ws-chev">▾</span>
      </button>
      {open ? (
        <div class="ws-projmenu" id="ws-project-menu">
          <button
            type="button"
            class="ws-projadd"
            id="ws-project-add"
            onClick={() => {
              setOpen(false);
              location.hash = "#/onboarding";
            }}
          >
            <span class="ws-lbl">+ Add project</span>
          </button>
          <button type="button" aria-current={filter.all} onClick={() => pick({ all: true })}>
            <span class="ws-lbl">All projects</span>
          </button>
          {data.projects.map((p) => (
            <div key={p.id} class="ws-projrow">
              <button
                type="button"
                data-project={p.id}
                aria-current={!filter.all && filter.project === p.id}
                onClick={() => pick({ all: false, project: p.id })}
              >
                <span class="ws-lbl">{p.id}</span>
                {p.state === "error" || p.state === "missing" ? (
                  <span class="ws-faint">{p.state}</span>
                ) : null}
              </button>
              <button
                type="button"
                class="ws-projgear"
                data-settings={p.id}
                title={`Settings of ${p.id}`}
                aria-label={`Settings of ${p.id}`}
                onClick={() => {
                  setOpen(false);
                  location.hash = settingsHash(p.id);
                }}
              >
                <Icon name="gear" size={15} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function NavLink(props: {
  href: string;
  on: boolean;
  id: string;
  count?: number;
  children: ComponentChildren;
}) {
  return (
    <a class="ws-navlink" id={props.id} href={props.href} aria-current={props.on}>
      <span class="ws-lbl">{props.children}</span>
      {props.count ? <span class="ws-count">{props.count}</span> : null}
    </a>
  );
}

/** The project switch while the node is asked: its shape, muted, and nothing to click. */
function ProjectSwitchPending() {
  return (
    <div class="ws-projsw" id="ws-project-pending" aria-busy="true">
      <div class="ws-projbtn ws-pending-row">
        <span class="ws-logo">K</span>
        <span class="ws-pt">
          <span class="ws-skel" style={{ width: "62%" }} />
          <span class="ws-skel thin" style={{ width: "38%" }} />
        </span>
      </div>
    </div>
  );
}

/** The sessions of the left column while the node is asked: muted rows of their shape. */
function SessionsPending() {
  return (
    <>
      <span class="ws-cap ws-pending-cap">
        <span class="ws-skel thin" style={{ width: "34%" }} />
      </span>
      {["72%", "54%", "64%", "46%"].map((width) => (
        <span key={width} class="ws-sess ws-pending-row">
          <span class="ws-dot ws-skel-dot" />
          <span class="ws-skel" style={{ width }} />
        </span>
      ))}
    </>
  );
}

/** The page's own node, where the platform lists no nodes (the web UI of a node): one row, with its settings. */
function pageNode(data: NodeData | undefined): NodeMenu {
  return {
    open: "this",
    rows: [
      {
        id: "this",
        name: "This node",
        kind: "local",
        where: "this node",
        state: data === undefined ? "starting" : data.live ? "live" : "down",
        waiting: null,
      },
    ],
    settings: () => {
      location.hash = hashOf({ kind: "readiness" });
    },
  };
}

/**
 * The left column. Its frame (the space under the window's buttons, the sections, the nodes and the foot) stays
 * through a switch of node; what the node fills in (its projects and sessions) is drawn afresh for each node, and
 * stands muted while the node is asked (`data` absent).
 */
function Left(props: {
  data: NodeData | undefined;
  node: string | undefined;
  route: WsRoute;
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
  /** The question about usage data stands here; a phone has it over the place, where the column is folded. */
  ask: boolean;
}) {
  const { data, route } = props;
  const platform = usePlatform();
  const [isFolded, toggle] = useFolded();
  // Read again at each place the person opens, and when the node's data comes.
  const proposals = usePluginProposalCount(`${hashOf(route)}|${data === undefined ? "" : "live"}`);
  return (
    <aside class="ws-left" aria-label="Sections and sessions">
      {platform.titleBarInset ? (
        <div
          class="ws-drag"
          data-tauri-drag-region
          style={{ height: `${platform.titleBarInset}px` }}
        />
      ) : null}
      <NodeSwitchTop menu={platform.nodes?.() ?? pageNode(data)} />
      {data ? (
        <ProjectSwitch
          key={props.node ?? ""}
          data={data}
          filter={props.filter}
          onFilter={props.onFilter}
        />
      ) : (
        <ProjectSwitchPending />
      )}
      <nav class="ws-nav">
        <NavLink id="ws-new" href="#/" on={route.kind === "home"}>
          New session · board
        </NavLink>
        <NavLink id="ws-tasks" href="#/tasks" on={route.kind === "tasks"}>
          Tasks
        </NavLink>
        <NavLink
          id="ws-pipelines"
          href="#/pipelines"
          on={
            route.kind === "pipelines" ||
            route.kind === "pipeline" ||
            route.kind === "proposal" ||
            route.kind === "pipeline-new"
          }
          {...(data ? { count: proposalsWaiting(data, props.filter) } : {})}
        >
          Pipelines
        </NavLink>
        <NavLink
          id="ws-automations"
          href="#/automations"
          on={route.kind === "automations" || route.kind === "artifact"}
          {...(data ? { count: freshAutomations(data, props.filter) } : {})}
        >
          Automations
        </NavLink>
        <NavLink
          id="ws-plugins"
          href="#/plugins"
          on={route.kind === "plugins" || route.kind === "plugin"}
          count={proposals}
        >
          Plugins
        </NavLink>
      </nav>
      <div class="ws-hist" id="ws-sessions" aria-busy={data === undefined}>
        {data ? (
          <Sessions
            key={props.node ?? ""}
            data={data}
            route={route}
            filter={props.filter}
            isFolded={isFolded}
            toggle={toggle}
          />
        ) : (
          <SessionsPending />
        )}
      </div>
      {props.ask ? <UsageAsk /> : null}
      <div class="ws-sidefoot">
        <FeedbackButton on={`${hashOf(route)}|${data === undefined ? "" : "live"}`} />
        <div class="ws-footer">
          {platform.sideFooter ?? (
            <div class="ws-footer-line">
              <span class="ws-sp" />
              <ThemeButton />
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

/** The managers, the work and the sessions of the node, in the left column. */
function Sessions(props: {
  data: NodeData;
  route: WsRoute;
  filter: ProjectFilter;
  isFolded: (group: string) => boolean;
  toggle: (group: string) => void;
}) {
  const { data, route, filter, isFolded, toggle } = props;
  const column = useMemo(
    () => leftColumnOf(data.managers, data.workers, filter, data.runs),
    [data.managers, data.workers, filter, data.runs],
  );
  // A tracker's task run is headed by a slug of its branch: its task's title is read for it.
  const [taskRows] = useTasks(data, slugTaskProjects(column.work));
  // One an automation started is called by it: its first words are the same every time.
  const titled = (m: ManagerView) =>
    data.automations?.view.automations.find((a) => a.id === m.automation?.id)?.name ?? m.title;
  // A caption a project, only where the sessions of more than one could be listed.
  const captions = filter.all && column.sessions.length > 1;
  const sessionCount = column.sessions.reduce((n, g) => n + g.workers.length, 0);
  const current = leftCurrentOf(route);
  return (
    <>
      {column.managers.length > 0 ? (
        <GroupHead
          id="ws-group-managers"
          label="Managers"
          folded={isFolded("managers")}
          count={column.managers.length}
          onToggle={() => toggle("managers")}
        />
      ) : null}
      {(isFolded("managers") ? [] : column.managers).map((manager) => (
        <a
          key={`m:${manager.id}`}
          class="ws-sess"
          href={`#/manager/${encodeURIComponent(manager.id)}`}
          data-manager={manager.id}
          aria-current={manager.id === current}
          title={
            manager.engine === undefined
              ? titled(manager)
              : `${titled(manager)} · ${manager.engine}`
          }
        >
          <span class={`ws-dot d-mgr${manager.state === "running" ? "" : " d-off"}`} />
          <span class="ws-t">{titled(manager)}</span>
          <VoiceMark manager={manager.id} />
          {manager.engine === undefined ? null : (
            <span class="ws-a ws-sess-engine">{manager.engine}</span>
          )}
        </a>
      ))}
      {column.work.length > 0 ? (
        <GroupHead
          id="ws-group-work"
          label="Work"
          folded={isFolded("work")}
          count={column.work.length}
          onToggle={() => toggle("work")}
        />
      ) : null}
      {(isFolded("work") ? [] : column.work).map((entry) => {
        const { project, run } = entry;
        const state = runStateText(run);
        const title = workTitle(entry, taskRows);
        return (
          <a
            key={`r:${project}:${run.id}`}
            class="ws-sess"
            href={workHash(project, run.id)}
            data-run={run.id}
            data-project={project}
            data-task={run.taskKey}
            aria-current={run.id === current}
            title={[run.taskKey, title, state, project].filter(Boolean).join(" · ")}
          >
            <span class={`ws-dot d-${dotOf(run)}`} />
            <span class="ws-t">{title}</span>
            {run.taskKey ? <span class="ws-a ws-mono">{run.taskKey}</span> : null}
          </a>
        );
      })}
      <GroupHead
        id="ws-group-sessions"
        label="Sessions"
        folded={isFolded("sessions")}
        count={sessionCount}
        onToggle={() => toggle("sessions")}
      />
      {column.sessions.length === 0 && !isFolded("sessions") ? (
        <p class="ws-faint ws-pad">No sessions yet.</p>
      ) : null}
      {(isFolded("sessions") ? [] : column.sessions).map((group) => (
        <div key={group.project} class="ws-sgroup" data-project={group.project}>
          {captions ? (
            <GroupHead
              id={`ws-group-project-${group.project}`}
              label={group.project}
              folded={isFolded(`project:${group.project}`)}
              count={group.workers.length}
              onToggle={() => toggle(`project:${group.project}`)}
              sub
            />
          ) : null}
          {(captions && isFolded(`project:${group.project}`) ? [] : group.workers).map((worker) => (
            <a
              key={`w:${group.project}:${worker.wid}`}
              class="ws-sess"
              href={workerHash(group.project, worker.wid)}
              data-worker={worker.wid}
              data-project={group.project}
              aria-current={`${group.project}/${worker.wid}` === current}
              title={[
                group.project,
                worker.title,
                group.folded[worker.wid]
                  ? `${group.folded[worker.wid]} earlier on ${worker.task}`
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              <span class={`ws-dot d-run${worker.state === "running" ? "" : " d-off"}`} />
              <span class="ws-t">{worker.title}</span>
              {group.folded[worker.wid] ? (
                <span class="ws-a" data-folded={group.folded[worker.wid]}>
                  +{group.folded[worker.wid]}
                </span>
              ) : null}
            </a>
          ))}
        </div>
      ))}
    </>
  );
}

function Center(props: {
  data: NodeData & { me: Me };
  route: WsRoute;
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
  /** The run's window of the task screen in the centre, and its toggle. */
  runWindow: RunWindowToggle;
}) {
  const { data, route } = props;
  const { me, runs, project, choose } = data;
  const platform = usePlatform();
  const runId = route.kind === "run" || route.kind === "step" ? route.id : undefined;
  // The task screen names its project; a run's address does not, and its project is looked up.
  const runProject =
    route.kind === "work"
      ? route.project
      : runId === undefined
        ? undefined
        : projectOfRun(runs, runId);
  // A run is read from its own project: the client's calls go there first.
  useEffect(() => {
    if (runProject !== undefined && runProject !== project) choose(runProject);
  }, [runProject, project]);

  switch (route.kind) {
    // One place for the start of a session and the sessions themselves: a session started there goes on there.
    case "home":
    case "manager":
    case "worker":
      return <SessionPlace route={route} data={data} filter={props.filter} />;
    case "run":
    case "step":
      // A run's old address (`#/run/<id>`, a step's page) opens the run's feed: one screen for a run (TASK-PSJR).
      if (runProject === undefined || runProject !== project) {
        return <p class="ws-faint ws-pad">Opening…</p>;
      }
      return <RunAddress project={runProject} runId={route.id} />;
    case "work":
      if (route.project !== project) return <p class="ws-faint ws-pad">Opening…</p>;
      return (
        <TaskFeedScreen
          key={`${route.project}:${route.run}`}
          project={route.project}
          runId={route.run}
          data={data}
          runWindow={props.runWindow}
        />
      );
    case "tasks":
      return (
        <div class="ws-view ws-embed" id="ws-tasks-view">
          <TasksTab
            me={me}
            onMore={() => undefined}
            notify={data.notify}
            onNew={() => {
              location.hash = "#/task-new";
            }}
          />
        </div>
      );
    case "settings":
      return (
        <ProjectSettingsScreen
          key={route.project}
          project={route.project}
          section={projectSection(route.section)}
          projects={data.projects.map((p) => p.id)}
        />
      );
    case "pipelines":
      return <PipelinesScreen data={data} filter={props.filter} />;
    case "pipeline":
      return (
        <PipelineScreen
          key={`${route.project}:${route.name}`}
          project={route.project}
          name={route.name}
          data={data}
        />
      );
    case "proposal":
      return (
        <ProposalScreen
          key={`${route.project}:${route.name}`}
          project={route.project}
          name={route.name}
          data={data}
        />
      );
    case "plugins":
      return (
        <PluginsScreen
          key={route.proposal ?? ""}
          {...(route.proposal === undefined ? {} : { proposal: route.proposal })}
          {...(route.tab === undefined ? {} : { tab: route.tab })}
          {...(data.project === undefined ? {} : { project: data.project })}
        />
      );
    case "plugin":
      return (
        <PluginScreen
          key={route.id}
          id={route.id}
          {...(route.session === undefined ? {} : { session: route.session })}
          data={data}
        />
      );
    case "pipeline-new":
      return (
        <NewPipelineScreen
          key={route.project ?? ""}
          data={data}
          filter={props.filter}
          {...(route.project === undefined ? {} : { project: route.project })}
        />
      );
    case "readiness": {
      const open = props.filter.all ? undefined : props.filter.project;
      const project = open ?? data.projects[0]?.id;
      return (
        <ReadinessScreen
          projects={data.projects.map((p) => p.id)}
          {...(route.section === undefined ? {} : { section: route.section })}
          {...(project === undefined ? {} : { project })}
        />
      );
    }
    case "task-new":
      return (
        <NewTaskScreen
          key={route.project ?? ""}
          data={data}
          {...(route.project === undefined ? {} : { project: route.project })}
        />
      );
    case "node-add":
      return (
        <div class="ws-view ws-ap-place" id="ws-node-add">
          {platform.pairNode ?? null}
        </div>
      );
    case "automations":
      return <AutomationsScreen data={data} filter={props.filter} />;
    case "artifact":
      return (
        <ArtifactScreen
          key={`${route.automation}/${route.start}/${route.artifact}`}
          automation={route.automation}
          start={route.start}
          artifact={route.artifact}
          data={data}
        />
      );
    case "onboarding":
      return (
        <div class="ws-view ws-ap-place" id="ws-onboarding" data-tauri-drag-region>
          <AddProject
            onAdded={(id) => {
              props.onFilter({ all: false, project: id });
              location.hash = "#/";
            }}
          />
        </div>
      );
    case "usage":
      return (
        <div class="ws-view ws-ap-place" id="ws-usage">
          <UsageDetails onBack={() => history.back()} />
        </div>
      );
  }
}

const KIND_WORDS: Record<WinRef["kind"], string> = {
  task: "Task",
  run: "Run",
  file: "File",
  step: "Step",
  workspace: "Workspace",
  files: "Files",
  history: "History",
  terminal: "Terminal",
  wfile: "File",
  plugin: "Plugin",
  "catalog-plugin": "Plugin",
  "pipeline-change": "Pipeline change",
  "installed-plugin": "Plugin",
  "plugin-panel": "Plugin",
  skill: "Skill",
  "skill-proposal": "Skill",
  feedback: "Feedback",
  screen: "Browser",
  automation: "Automation",
  "automation-form": "Automation",
  "automation-start": "Start",
};

/** The words of what a panel shows: for its tab, the switcher and the ‹ back. */
function refWords(data: NodeData, ref: WinRef): RefWords {
  const kind = KIND_WORDS[ref.kind];
  const project = ref.project ?? data.project ?? "";
  switch (ref.kind) {
    case "automation":
    case "automation-form":
    case "automation-start": {
      const title = automationTitle(data, ref);
      return { kind, title, tip: title };
    }
    case "run": {
      const run = data.runs.get(project)?.sessions.find((s) => s.id === ref.id);
      const title = runWindowTitle(run, ref.id);
      return { kind, title, tip: `Run ${title}` };
    }
    case "file": {
      const f = fileRefOf(ref.id);
      return { kind, title: f ? fileName(f.path) : ref.id, tip: f ? f.path : ref.id };
    }
    case "step": {
      const st = stepRefOf(ref.id);
      return {
        kind,
        title: st?.slug ?? ref.id,
        tip: st ? `${st.slug} of ${st.pipeline}` : ref.id,
      };
    }
    case "workspace":
    case "files":
    case "history":
    case "terminal": {
      const what =
        ref.kind === "workspace"
          ? "Where"
          : ref.kind === "files"
            ? "The files of"
            : ref.kind === "terminal"
              ? "The shells of"
              : "The history of";
      return { kind, title: workspaceTitle(ref.id), tip: `${what} ${workspaceTitle(ref.id)}` };
    }
    case "wfile": {
      const wf = wfileRefOf(ref.id);
      return {
        kind,
        title: wf ? fileName(wf.path) : ref.id,
        tip: wf
          ? `${wf.path} in ${workspaceTitle(wf.ws)}${wf.sha ? `, as commit ${wf.sha.slice(0, 7)} changed it` : ", as it is now"}`
          : ref.id,
      };
    }
    case "task":
      return { kind, title: ref.id, tip: `Task ${ref.id}` };
    case "plugin":
      return { kind, title: ref.id, tip: `The plugin ${ref.id} of ${project}` };
    case "catalog-plugin":
      return { kind, title: ref.id, tip: `The plugin ${ref.id} of the plugin catalog` };
    case "pipeline-change":
      return { kind, title: "Pipeline change", tip: `The change of the pipeline of run ${ref.id}` };
    case "installed-plugin":
      return { kind, title: ref.id, tip: `The plugin ${ref.id} installed on this node` };
    case "skill":
      return ref.id === "new"
        ? { kind, title: "New skill", tip: `A new skill of ${project}` }
        : { kind, title: ref.id, tip: `The skill ${ref.id}` };
    case "feedback":
      return { kind, title: "My requests", tip: "Feedback to the kodel developers" };
    case "skill-proposal":
      return { kind, title: "Proposal", tip: `The skill proposal ${ref.id}` };
    case "screen": {
      const sc = screenRefOf(ref.id, project);
      if (sc === undefined) return { kind, title: ref.id, tip: ref.id };
      const w = sc.where;
      const whose =
        "run" in w ? w.run : "worker" in w ? `session ${w.worker}` : workspaceTitle(w.workspace);
      return {
        kind: sc.title,
        title: whose,
        tip:
          "workspace" in w
            ? `The ${sc.title.toLowerCase()} of ${whose}, which its sessions share`
            : `The ${sc.title.toLowerCase()} of the agent of ${"run" in w ? "run " : ""}${whose}`,
      };
    }
    case "plugin-panel": {
      const p = panelRefOf(ref.id);
      return {
        kind,
        title: p?.name ?? ref.id,
        tip: p ? `${p.plugin}: ${p.name} of run ${p.run}` : ref.id,
      };
    }
  }
}

/** What a panel shows, below its head; the head shows a title only when the tab went deeper or a file counts. */
function PanelBody(props: {
  data: NodeData & { me: Me };
  route: WsRoute;
  at: WinRef;
  head: PanelHead;
  deep: boolean;
  onOpenRun: (project: string, run: string) => void;
}) {
  const { data, route, at } = props;
  const project = at.project ?? data.project ?? "";
  const words = refWords(data, at);
  if (isAutomationWindow(at)) {
    return (
      <>
        {props.deep ? props.head(words.title, words.tip) : null}
        <AutomationPanel key={`${at.kind}:${at.id}`} at={at} data={data} />
      </>
    );
  }
  const file = at.kind === "file" ? fileRefOf(at.id) : undefined;
  const step = at.kind === "step" ? stepRefOf(at.id) : undefined;
  const wfile = at.kind === "wfile" ? wfileRefOf(at.id) : undefined;
  if (file) return <FileWindow project={project} file={file} data={data} bar={props.head} />;
  const head = wfile
    ? props.head(
        <>
          <span class="ws-wfile">{fileName(wfile.path)}</span>
          {wfile.sha ? <span class="ws-faint wh-mono">@ {wfile.sha.slice(0, 7)}</span> : null}
        </>,
        words.tip,
      )
    : props.deep
      ? props.head(words.title, words.tip)
      : null;
  const body =
    at.kind === "workspace" ? (
      <WorkspacePanel project={project} ws={at.id} />
    ) : at.kind === "files" ? (
      <FilesPanel project={project} ws={at.id} />
    ) : at.kind === "history" ? (
      <HistoryPanel project={project} ws={at.id} now={data.now} />
    ) : at.kind === "terminal" ? (
      <TerminalPanel project={project} ws={at.id} />
    ) : wfile ? (
      <WorkspaceFileView project={project} file={wfile} />
    ) : at.kind === "plugin" ? (
      <PluginPanel key={`${project}:${at.id}`} project={project} plugin={at.id} />
    ) : at.kind === "catalog-plugin" ? (
      <CatalogPluginPanel key={at.id} id={at.id} {...(project === "" ? {} : { project })} />
    ) : at.kind === "pipeline-change" ? (
      <ProjectPipelineChange runId={at.id} project={project} data={data} />
    ) : at.kind === "installed-plugin" ? (
      <InstalledPluginPanel key={at.id} id={at.id} />
    ) : at.kind === "skill" ? (
      <SkillPanel key={`${project}:${at.id}`} project={project} id={at.id} />
    ) : at.kind === "feedback" ? (
      <FeedbackPanel />
    ) : at.kind === "skill-proposal" ? (
      <SkillProposalPanel key={at.id} id={at.id} />
    ) : at.kind === "screen" && screenRefOf(at.id, project) !== undefined ? (
      <ScreenWindow
        key={at.id}
        screen={screenRefOf(at.id, project) as NonNullable<ReturnType<typeof screenRefOf>>}
        data={data}
      />
    ) : at.kind === "plugin-panel" && panelRefOf(at.id) !== undefined ? (
      <PluginPanelView
        key={at.id}
        project={project}
        {...(panelRefOf(at.id) as NonNullable<ReturnType<typeof panelRefOf>>)}
      />
    ) : step ? (
      <StepWindow project={project} pipeline={step.pipeline} slug={step.slug} />
    ) : at.kind === "run" ? (
      <RunPanel
        project={project}
        runId={at.id}
        feedOpen={route.kind === "work" && route.project === project && route.run === at.id}
        data={data}
      />
    ) : (
      <ProjectTaskPanel
        taskKey={at.id}
        project={project}
        data={data}
        onOpenRun={(run) => props.onOpenRun(project, run)}
      />
    );
  return (
    <>
      {head}
      <div
        class={`ws-wbody${wfile ? " ws-wfile-body" : ""}${at.kind === "screen" ? " ws-screen-body" : ""}`}
      >
        {body}
      </div>
    </>
  );
}

/** The change of a run's pipeline, with what this device may do in the run's project (whether it may decide it). */
function ProjectPipelineChange(props: { runId: string; project: string; data: NodeData }) {
  const me = useProjectMe(props.project, props.data);
  return (
    <PipelineChangePanel
      key={`${props.project}\n${props.runId}`}
      project={props.project}
      runId={props.runId}
      canDecide={me?.canDecide === true}
      notify={props.data.notify}
    />
  );
}

/** A task's window, with what this device may do in the task's project (whether it may approve it). */
function ProjectTaskPanel(props: {
  taskKey: string;
  project: string;
  data: NodeData;
  onOpenRun: (run: string) => void;
}) {
  const { data, project } = props;
  const me = useProjectMe(project, data);
  return (
    <TaskPanel
      key={`${project}\n${props.taskKey}`}
      taskKey={props.taskKey}
      project={project}
      sessions={data.runs.get(project)?.sessions}
      onOpenRun={props.onOpenRun}
      now={data.now}
      notify={data.notify}
      canApprove={me?.canApproveTask === true}
    />
  );
}

/**
 * The top of a phone's screen: the menu (the left column, over the whole screen), what the board shows, and the
 * node. The menu says how many things wait for the person while it is closed.
 */
function PhoneBar(props: {
  data: NodeData | undefined;
  filter: ProjectFilter;
  menu: boolean;
  onMenu: () => void;
  waiting: number;
  /** The open panels: how many, whether they are on the screen, and the switch between them and the centre. */
  panels?: { count: number; shown: boolean; flip: () => void } | undefined;
}) {
  const { data } = props;
  return (
    <header class="ws-phonebar" id="ws-phonebar">
      <button
        type="button"
        class="ws-menubtn"
        data-track="menu_open"
        id="ws-menu"
        aria-expanded={props.menu}
        aria-label={props.menu ? "Close the menu" : "Open the menu"}
        onClick={props.onMenu}
      >
        {props.menu ? "×" : "☰"}
        {!props.menu && props.waiting > 0 ? (
          <span class="ws-menubadge">{props.waiting}</span>
        ) : null}
      </button>
      <a class="ws-phonetitle" href="#/">
        <b>{props.menu ? "Kodel" : props.filter.all ? "All projects" : props.filter.project}</b>
        <span class="ws-faint">
          <span class={`ws-dot ${data?.live ? "d-done" : "d-fail"}`} />{" "}
          {data === undefined ? "connecting" : data.live ? "live" : "offline"}
        </span>
      </a>
      {props.panels !== undefined && !props.menu ? (
        <button
          type="button"
          class={`ws-phonepanels${props.panels.shown ? " on" : ""}`}
          id="ws-panels-flip"
          aria-pressed={props.panels.shown}
          aria-label={`Panels (${props.panels.count})`}
          title={props.panels.shown ? "Hide the panels" : "Show the panels"}
          onClick={props.panels.flip}
        >
          <span aria-hidden="true">▤</span>
          <span class="ws-phonepanels-n">{props.panels.count}</span>
        </button>
      ) : null}
      {data?.me?.canCreateTask && !props.menu ? (
        <a
          class="ws-phonenew"
          id="ws-phone-new"
          href="#/task-new"
          aria-label="New task"
          title="New task"
        >
          +
        </a>
      ) : null}
    </header>
  );
}

/**
 * `empty`: the node has no project yet. The left column stays (the nodes, the way to another one), and the middle
 * adds a project whatever the address says.
 *
 * Without `data` the node is being asked (or cannot be): the frame stands as it is, what the node fills in stands
 * muted, and the middle shows `pending` (the desktop's notice of the node). `node` names the node shown: what reads
 * it is drawn afresh for another one, and the windows of the one before are closed; the frame is not drawn again.
 */
/** An old address of a run: it is replaced by the run's feed, so the window keeps one screen for a run. */
function RunAddress(props: { project: string; runId: string }) {
  useEffect(() => {
    location.replace(workHash(props.project, props.runId));
  }, [props.project, props.runId]);
  return <p class="ws-faint ws-pad">Opening…</p>;
}

export function Workspace(props: {
  data?: (NodeData & { me: Me }) | undefined;
  empty?: boolean;
  node?: string | undefined;
  pending?: ComponentChildren;
  /** The node stopped answering: what was read stays, and this says so over the middle. */
  offline?: ComponentChildren;
}) {
  const { data } = props;
  const nodeKey = props.node ?? "";
  const platform = usePlatform();
  const start = targetOf(location.hash);
  const [chosen, setRoute] = useState<WsRoute>(
    "route" in start ? start.route : { kind: "automation" in start ? "automations" : "home" },
  );
  // With no project, only the node's own places open besides adding one.
  const route: WsRoute =
    props.empty &&
    chosen.kind !== "node-add" &&
    chosen.kind !== "readiness" &&
    chosen.kind !== "usage"
      ? { kind: "onboarding" }
      : chosen;
  const [widths, setWidth] = usePanelWidths();
  const widthsRef = useRef(widths);
  widthsRef.current = widths;
  // A phone shows one thing at a time: the left column is a menu over the screen, a panel covers the centre.
  const phone = !useWide();
  const [menu, setMenu] = useState(false);
  // The screen of a phone is what the keyboard leaves: iOS would scroll the page up under it instead, out of reach.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!phone || !vv) return;
    const root = document.documentElement;
    // The tallest the seen screen has been at this width: some iOS builds shrink the window with the keyboard too,
    // so the window's own height does not tell the keyboard apart.
    let full = { width: 0, height: 0 };
    const fit = () => {
      if (vv.width !== full.width) full = { width: vv.width, height: 0 };
      full.height = Math.max(full.height, vv.height, window.innerHeight);
      // The keyboard, or only the bar iOS shows above a field: either takes the bottom of the screen.
      const kb = full.height - vv.height > 24 || window.innerHeight - vv.height > 24;
      // iOS scrolls the page to bring the field into view, which takes the bar on top away; the workspace is already
      // cut to what is seen, so the page goes back to its top.
      if (kb && (window.scrollY !== 0 || vv.offsetTop !== 0)) window.scrollTo(0, 0);
      root.style.setProperty("--ws-vv-h", `${vv.height}px`);
      root.style.setProperty("--ws-vv-top", `${vv.offsetTop}px`);
      root.classList.toggle("ws-kb", kb);
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    window.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
      window.removeEventListener("scroll", fit);
      root.style.removeProperty("--ws-vv-h");
      root.style.removeProperty("--ws-vv-top");
      root.classList.remove("ws-kb");
    };
  }, [phone]);
  useEffect(() => {
    const close = () => setMenu(false);
    window.addEventListener("hashchange", close);
    return () => window.removeEventListener("hashchange", close);
  }, []);
  // The width the centre leaves the panels; below 1000 px they lie over the centre, on a phone over all of it.
  const roomNow = () =>
    !matchMedia(WIDE_QUERY).matches
      ? window.innerWidth
      : window.innerWidth <= 1000
        ? Math.max(PANEL_MIN, Math.floor(window.innerWidth * 0.92))
        : window.innerWidth - widthsRef.current.left - CENTER_MIN;
  // The panels open on this node are kept in the page's storage: a reload, an update of the app or a screen folded
  // to the phone's opens them again. The window the address names is shown among them.
  const layoutKey = `kodel.panels.${props.node ?? ""}`;
  const [layout, setRawLayout] = useState<Layout>(() => {
    const kept = readLayout(layoutKey);
    const first = windowOf(start);
    return first === undefined ? kept : openFromMain(kept, first, {}, roomNow());
  });
  // An automation's form with changes is never closed under them: what would close it is refused, and the form says so.
  const setLayout = (next: Layout | ((l: Layout) => Layout)) =>
    setRawLayout((old) => {
      const l = typeof next === "function" ? next(old) : next;
      return keepsForms(old, l) ? l : old;
    });
  // Set when the node changed: the layout drawn then is still the last node's, and is not saved under the new one.
  const nodeSwitched = useRef(false);
  useEffect(() => {
    if (nodeSwitched.current) {
      nodeSwitched.current = false;
      return;
    }
    try {
      localStorage.setItem(layoutKey, JSON.stringify(layout));
    } catch {
      // Kept for this page only.
    }
  }, [layout, layoutKey]);
  const [filter, setFilterState] = useState<ProjectFilter>({ all: true });
  const routeRef = useRef(route);
  routeRef.current = route;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // A phone's panels put aside stay open; a wider screen shows them all the same.
  const aside = phone && layout.hidden === true && layout.cols.length > 0;
  // A wider screen shows them, and forgets that they were put aside.
  useEffect(() => {
    if (!phone && layout.hidden === true) setLayout((l) => hidePanels(l, false));
  }, [phone, layout.hidden]);

  // A narrower window, or a wider left column, shrinks the panels; they never grow back by themselves.
  const [room, setRoom] = useState(roomNow);
  useEffect(() => {
    const onResize = () => setRoom(roomNow());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => setRoom(roomNow()), [widths.left]);
  useEffect(() => setLayout((l) => fit(l, room)), [room]);

  // Where the last click was and with which keys: a click inside a panel opens there (deeper, or with ⌘ in a new
  // panel); a click in the centre or the left opens in the panel of its kind (with ⇧ in a new tab). An in-app link
  // clicked with ⇧ or ⌘ stays in the app instead of opening a browser window.
  const lastClick = useRef<{ panel?: number; shift: boolean; cmd: boolean; at: number }>();
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      const panel = t?.closest<HTMLElement>("[data-panel]")?.dataset.panel;
      lastClick.current = {
        ...(panel === undefined ? {} : { panel: Number(panel) }),
        shift: e.shiftKey,
        cmd: e.metaKey || e.ctrlKey,
        at: Date.now(),
      };
      const link = t?.closest<HTMLAnchorElement>('a[href^="#/"]');
      if (link && (e.shiftKey || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        location.hash = link.getAttribute("href") ?? "#/";
      }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
  const openRef = (ref: WinRef, o: { apart?: boolean } = {}) => {
    const click = lastClick.current;
    lastClick.current = undefined;
    const fresh = click !== undefined && Date.now() - click.at < 1500;
    const r = roomNow();
    setLayout((l) =>
      fresh && click.panel !== undefined && panelsOf(l).some((p) => p.id === click.panel)
        ? openInside(l, click.panel, ref, { cmd: click.cmd || o.apart === true }, r)
        : openFromMain(l, ref, { shift: fresh && click.shift }, r),
    );
  };

  // A run's window acts on the open project: opening one opens its project, as its feed does.
  const dataRef = useRef(data);
  dataRef.current = data;
  const openRunProject = (win: WinRef | undefined) => {
    const now = dataRef.current;
    if (now && win?.kind === "run" && win.project !== undefined && win.project !== now.project) {
      now.choose(win.project);
    }
  };
  // The window the address opened, once the node can be asked.
  const firstWindow = useRef(windowOf(start));
  const hasData = data !== undefined;
  useEffect(() => {
    if (!hasData) return;
    openRunProject(firstWindow.current);
    firstWindow.current = undefined;
  }, [hasData]);

  // Another node: the windows and the project filter were the last one's; the panels kept for this node open again.
  const shownNode = useRef(props.node);
  useLayoutEffect(() => {
    if (shownNode.current === props.node) return;
    shownNode.current = props.node;
    firstWindow.current = undefined;
    nodeSwitched.current = true;
    dropForms();
    setRawLayout(readLayout(layoutKey));
    setFilterState({ all: true });
  }, [props.node]);

  // A file of a run opens in a panel, by where it was clicked.
  useEffect(() => {
    const onFile = (e: Event) => {
      const d = (e as CustomEvent<FileWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "file", id: fileWinId(d.file), project: d.project });
    };
    window.addEventListener(FILE_WINDOW_EVENT, onFile);
    return () => window.removeEventListener(FILE_WINDOW_EVENT, onFile);
  }, []);

  // Where a run or a session works opens in a panel (RWSP), by where it was clicked.
  useEffect(() => {
    const onWorkspace = (e: Event) => {
      const d = (e as CustomEvent<WorkspaceWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: d.kind, id: d.id, project: d.project });
    };
    window.addEventListener(WORKSPACE_WINDOW_EVENT, onWorkspace);
    return () => window.removeEventListener(WORKSPACE_WINDOW_EVENT, onWorkspace);
  }, []);

  // The browser beside an agent opens in a panel, by where its status line was pressed.
  useEffect(() => {
    const onScreen = (e: Event) => {
      const d = (e as CustomEvent<ScreenWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "screen", id: d.id, project: d.project }, { apart: d.apart === true });
    };
    window.addEventListener(SCREEN_WINDOW_EVENT, onScreen);
    return () => window.removeEventListener(SCREEN_WINDOW_EVENT, onScreen);
  }, []);

  // A plugin opens in a panel, by where it was clicked (its screen, part 9 of the plugin api).
  useEffect(() => {
    const onPlugin = (e: Event) => {
      const d = (e as CustomEvent<PluginWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "plugin", id: d.plugin, project: d.project });
    };
    window.addEventListener(PLUGIN_WINDOW_EVENT, onPlugin);
    return () => window.removeEventListener(PLUGIN_WINDOW_EVENT, onPlugin);
  }, []);

  // The change of a run's pipeline opens in a panel, by where it was clicked.
  useEffect(() => {
    const onChange = (e: Event) => {
      const d = (e as CustomEvent<PipelineChangeWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "pipeline-change", id: d.id, project: d.project });
    };
    window.addEventListener(PIPELINE_CHANGE_WINDOW_EVENT, onChange);
    // Once decided, the change is gone: its panel closes rather than say so.
    const onDone = (e: Event) => {
      const d = (e as CustomEvent<{ project: string | undefined; id: string }>).detail;
      if (!d) return;
      const project = d.project ?? dataRef.current?.project;
      setLayout((l) => closeRef(l, { kind: "pipeline-change", id: d.id, project }));
    };
    window.addEventListener(PIPELINE_CHANGE_DONE_EVENT, onDone);
    return () => {
      window.removeEventListener(PIPELINE_CHANGE_WINDOW_EVENT, onChange);
      window.removeEventListener(PIPELINE_CHANGE_DONE_EVENT, onDone);
    };
  }, []);

  // A plugin of the catalog opens in a panel, by where it was clicked (TASK-Y5R7).
  useEffect(() => {
    const onCatalog = (e: Event) => {
      const d = (e as CustomEvent<CatalogWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "catalog-plugin", id: d.plugin });
    };
    window.addEventListener(CATALOG_WINDOW_EVENT, onCatalog);
    return () => window.removeEventListener(CATALOG_WINDOW_EVENT, onCatalog);
  }, []);

  // A plugin's panel, opened by a `kodel://` link of its page or text (TASK-RDET part 3).
  useEffect(() => {
    const onPanel = (e: Event) => {
      const d = (e as CustomEvent<PluginPanelDetail>).detail;
      if (!d) return;
      openRef({ kind: "plugin-panel", id: d.id, project: d.project });
    };
    window.addEventListener(PLUGIN_PANEL_EVENT, onPanel);
    return () => window.removeEventListener(PLUGIN_PANEL_EVENT, onPanel);
  }, []);

  // A plugin of Installed opens in a panel the same way: its record, all its projects (TASK-Y5R7, task 5).
  useEffect(() => {
    const onInstalled = (e: Event) => {
      const d = (e as CustomEvent<InstalledWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "installed-plugin", id: d.plugin });
    };
    window.addEventListener(INSTALLED_WINDOW_EVENT, onInstalled);
    return () => window.removeEventListener(INSTALLED_WINDOW_EVENT, onInstalled);
  }, []);

  // A skill opens in its form in a panel (`docs/skills.md`, "Writing a skill").
  useEffect(() => {
    const onSkill = (e: Event) => {
      const d = (e as CustomEvent<SkillWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "skill", id: d.id, project: d.project });
    };
    window.addEventListener(SKILL_WINDOW_EVENT, onSkill);
    return () => window.removeEventListener(SKILL_WINDOW_EVENT, onSkill);
  }, []);

  // The feedback to the kodel developers, from the left column or a draft's card: one panel, whatever it shows.
  useEffect(() => {
    const onFeedback = () => openRef({ kind: "feedback", id: "requests" });
    window.addEventListener(FEEDBACK_WINDOW_EVENT, onFeedback);
    return () => window.removeEventListener(FEEDBACK_WINDOW_EVENT, onFeedback);
  }, []);

  // A skill an agent proposed opens beside the conversation that showed its card.
  useEffect(() => {
    const onProposal = (e: Event) => {
      const d = (e as CustomEvent<{ id: string }>).detail;
      if (!d) return;
      openRef({ kind: "skill-proposal", id: d.id });
    };
    window.addEventListener(SKILL_PROPOSAL_WINDOW_EVENT, onProposal);
    return () => window.removeEventListener(SKILL_PROPOSAL_WINDOW_EVENT, onProposal);
  }, []);

  // A step of a pipeline opens in a panel, by where it was clicked: the view panel takes the next step in its place.
  useEffect(() => {
    const onStep = (e: Event) => {
      const d = (e as CustomEvent<StepWindowDetail>).detail;
      if (!d) return;
      openRef({ kind: "step", id: d.id, project: d.project });
    };
    window.addEventListener(STEP_WINDOW_EVENT, onStep);
    return () => window.removeEventListener(STEP_WINDOW_EVENT, onStep);
  }, []);

  // An automation's form gives its panel to what it saved, and Escape closes a panel of theirs.
  useEffect(() => {
    const onPanel = (e: Event) => {
      const d = (e as CustomEvent<AutomationPanelDetail>).detail;
      if (!d) return;
      const { from, to } = d;
      setLayout((l) => (to === undefined ? closeRef(l, from) : replaceRef(l, from, to)));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="listbox"]') !== null) return;
      const panel = panelsOf(layoutRef.current).find((p) => isAutomationWindow(hereOf(p)));
      if (panel !== undefined) setLayout((l) => closePanel(l, panel.id));
    };
    window.addEventListener(AUTOMATION_PANEL_EVENT, onPanel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(AUTOMATION_PANEL_EVENT, onPanel);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    const onHash = () => {
      const target = targetOf(location.hash);
      const win = windowOf(target);
      if (win === undefined) {
        if ("route" in target) {
          setRoute(target.route);
          // On a phone a place opened from a panel is under it: the panel makes way.
          const click = lastClick.current;
          if (!matchMedia(WIDE_QUERY).matches && click?.panel !== undefined) {
            if (Date.now() - click.at < 1500) setLayout((l) => hidePanels(l, true));
          }
        }
        return;
      }
      // A task or a run's panel opens beside the place, which stays: the address goes back to it.
      openRef(win);
      openRunProject(win);
      history.replaceState(null, "", hashOf(routeRef.current));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // A project the node cannot open is shown as such and never becomes the one the calls go to.
  const brokenOpen = filter.all
    ? undefined
    : data?.projects.find((p) => p.id === filter.project && !isServed(p));
  // The task screen opens its run's panel beside it, where the centre keeps room for the feed.
  const workKey = route.kind === "work" ? `${route.project}\u0000${route.run}` : "";
  useEffect(() => {
    if (route.kind !== "work") return;
    const win: WinRef = { kind: "run", id: route.run, project: route.project };
    if (shownAnywhere(layoutRef.current, win)) return;
    if (!roomForPanel(layoutRef.current, window.innerWidth - widthsRef.current.left)) return;
    setLayout((l) => openFromMain(l, win, {}, roomNow()));
  }, [workKey]);
  const runWindow: RunWindowToggle = (() => {
    if (route.kind !== "work") return { state: "closed", flip: () => undefined };
    const win: WinRef = { kind: "run", id: route.run, project: route.project };
    return {
      state: shownAnywhere(layout, win) && !aside ? "open" : "closed",
      flip: () =>
        setLayout((l) =>
          aside
            ? openFromMain(l, win, {}, roomNow())
            : shownAnywhere(l, win)
              ? closeRef(l, win)
              : openFromMain(l, win, {}, roomNow()),
        ),
    };
  })();
  // A task's panel opens the feed of one of its runs in the centre, and the run in the panel (deeper, or with ⌘ in a
  // panel of its own).
  const openRun = (project: string, run: string) => {
    // A phone has room for the feed alone: the panels give way to it.
    if (matchMedia(WIDE_QUERY).matches) openRef({ kind: "run", id: run, project });
    else setLayout(EMPTY);
    location.hash = workHash(project, run);
  };

  const setFilter = (f: ProjectFilter) => {
    setFilterState(f);
    if (f.all || data === undefined) return;
    const p = data.projects.find((x) => x.id === f.project);
    if (p === undefined || isServed(p)) data.choose(f.project);
  };

  const waiting = data?.inbox.filter(isWaiting).length ?? 0;
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Kodel` : "Kodel";
  }, [waiting]);

  // Usage data (`docs/telemetry.md`): the place, the panels that open beside it, and the result of a run once it is seen.
  // While the node is away the app names its own screen; the place is told again once the node is back.
  const away = props.offline !== undefined;
  const place = placeOf(route);
  useEffect(() => {
    if (hasData && !away) usage.tracker.screen(place.screen, place.section);
  }, [hasData, away, place.screen, place.section]);
  const tops = panelsOf(layout).flatMap((p) => p.tabs[p.on]?.trail.at(-1) ?? []);
  const topsKey = tops.map((r) => `${r.kind} ${r.project ?? ""} ${r.id}`).join("\n");
  const seenPanels = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (!hasData) return;
    const keys = topsKey.split("\n");
    // The panels kept from the last time are not opened by the person now.
    if (seenPanels.current !== undefined)
      for (const [i, ref] of tops.entries())
        if (!seenPanels.current.has(keys[i] ?? "")) usage.tracker.panel(panelOf(ref));
    seenPanels.current = new Set(keys);
  }, [hasData, topsKey]);
  const seenRun = route.kind === "work" ? route.run : route.kind === "run" ? route.id : undefined;
  const seenOutcome = outcomeOf(
    seenRun === undefined
      ? undefined
      : data?.runs
          .get(route.kind === "work" ? route.project : (data.project ?? ""))
          ?.sessions.find((s) => s.id === seenRun)?.status,
  );
  useEffect(() => {
    usage.runShown(seenRun, seenOutcome);
  }, [seenRun, seenOutcome]);

  // A phone's panels put aside stay drawn, out of the screen, so that they slide away and back.
  const right = data !== undefined && layout.cols.length > 0;
  return (
    <div
      class={`ws${right && !aside ? "" : " no-right"}${phone ? " phone" : ""}${aside ? " aside" : ""}${menu ? " menu" : ""}`}
      data-route={route.kind}
      data-pending={data === undefined ? "" : undefined}
      style={{ "--ws-left-w": `${widths.left}px`, "--ws-right-w": `${usedWidth(layout)}px` }}
    >
      {phone ? (
        <PhoneBar
          data={data}
          filter={filter}
          menu={menu}
          onMenu={() => setMenu(!menu)}
          waiting={waiting}
          panels={
            right
              ? {
                  count: panelCount(layout),
                  shown: !aside,
                  flip: () => setLayout((l) => hidePanels(l, !aside)),
                }
              : undefined
          }
        />
      ) : null}
      <Left
        data={data}
        node={props.node}
        route={route}
        filter={filter}
        onFilter={setFilter}
        ask={!phone && route.kind !== "usage"}
      />
      {phone ? null : <Resizer onWidth={setWidth} />}
      <main class="ws-center" aria-label="Place">
        {props.offline && data ? (
          <div class="ws-offline" id="ws-offline" role="status">
            {props.offline}
          </div>
        ) : null}
        {phone && route.kind !== "usage" ? <UsageAsk /> : null}
        {brokenOpen ? (
          <div class="ws-view ws-ap-place">
            <BrokenProject project={brokenOpen} onRemoved={() => setFilter({ all: true })} />
          </div>
        ) : data ? (
          <Center
            key={nodeKey}
            data={data}
            route={route}
            filter={filter}
            onFilter={setFilter}
            runWindow={runWindow}
          />
        ) : route.kind === "node-add" ? (
          <div class="ws-view ws-ap-place" id="ws-node-add">
            {platform.pairNode ?? null}
          </div>
        ) : (
          <div class="ws-pending" id="ws-pending" data-tauri-drag-region>
            {props.pending}
          </div>
        )}
      </main>
      {right && data ? (
        <Panels
          key={nodeKey}
          layout={layout}
          room={room}
          phone={phone}
          onLayout={setLayout}
          words={(ref) => refWords(data, ref)}
          body={(at, head, deep) => (
            <PanelBody
              data={data}
              route={route}
              at={at}
              head={head}
              deep={deep}
              onOpenRun={openRun}
            />
          )}
        />
      ) : null}
      {data?.toast ? <Toast text={data.toast.text} ok={data.toast.ok} /> : null}
    </div>
  );
}
