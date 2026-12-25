/** @jsxImportSource preact */
/**
 * The workspace of a wide screen: the projects, the places and the sessions on the left, the place itself in the
 * centre, and the windows the person opened (tasks, the panels of runs) on the right. A narrow screen keeps the tabs of
 * `App`.
 */

import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { AddProject, BrokenProject } from "./add-project";
import { useProjectMe } from "./card-gate";
import { CATALOG_WINDOW_EVENT, CatalogPluginPanel, type CatalogWindowDetail } from "./catalog";
import { usePlatform } from "./context";
import { FileWindow } from "./file-window";
import { askCompose, useTasks } from "./home";
import { Icon, type IconName } from "./icons";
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
  closeRef,
  EMPTY,
  fit,
  hidePanels,
  type Layout,
  openFromMain,
  openInside,
  PANEL_MIN,
  panelCount,
  panelsOf,
  roomForPanel,
  shownAnywhere,
  usedWidth,
} from "./panels-model";
import { Picker } from "./picker";
import {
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
import { nameOf, RunScreen, StepScreen } from "./run";
import { ScreenWindow } from "./screen-window";
import { SessionPlace } from "./session-place";
import { ProjectSettingsScreen } from "./settings";
import { projectSection } from "./settings-menu";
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
import { ThemeButton } from "./theme";
import { Toast } from "./ui";
import { VoiceMark } from "./voice";
import { WorkspacePanel } from "./where";
import {
  WORKSPACE_WINDOW_EVENT,
  type WorkspaceWindowDetail,
  wfileRefOf,
  workspaceTitle,
} from "./where-model";
import { useWide, WIDE_QUERY } from "./wide";
import { useWorkKeepDays, WORK_KEEP_CHOICES, writeWorkKeepDays } from "./work-settings";

import {
  dotOf,
  fileName,
  fileRefOf,
  fileWinId,
  hashOf,
  leftColumnOf,
  leftCurrentOf,
  MANAGERS_SHOWN,
  panelRefOf,
  projectOfRun,
  runStateText,
  settingsHash,
  slugTaskProjects,
  stepRefOf,
  targetOf,
  type WinRef,
  WORKING_SHOWN,
  type WorkGroups,
  type WorkItem,
  type WsRoute,
  windowOf,
  workHash,
  workItemHash,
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

/** The project picked for a node on this device, or none. */
function readPicked(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function keepPicked(key: string, project: string | undefined): void {
  try {
    if (project === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, project);
  } catch {
    // Kept for this page only.
  }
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
  /** A caption inside a group (Done under Work): smaller. */
  sub?: boolean;
  /** A section of the column (Managers, Work): a line above it, and a + that starts one. */
  add?: { title: string; onAdd: () => void };
}) {
  const head = (
    <button
      type="button"
      class={props.sub ? "ws-sproj" : "ws-cap"}
      id={props.id}
      aria-expanded={!props.folded}
      onClick={props.onToggle}
    >
      <span class={`ws-fold${props.folded ? " folded" : ""}`}>
        <Icon name="chevron" size={12} />
      </span>
      <span class="ws-lbl">{props.label}</span>
      {props.folded && props.count > 0 ? <span class="ws-gcount">{props.count}</span> : null}
    </button>
  );
  if (props.add === undefined) return head;
  return (
    <div class="ws-sechead">
      {head}
      <button
        type="button"
        class="ws-secadd"
        id={`${props.id}-add`}
        title={props.add.title}
        aria-label={props.add.title}
        onClick={props.add.onAdd}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
  );
}

/** The colour of a project's mark, the same for its name on every device. */
const PROJECT_HUES = [210, 25, 155, 280, 340, 45, 120, 190];
const hueOf = (id: string): number => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PROJECT_HUES[h % PROJECT_HUES.length] ?? 210;
};

/** A project's mark: its first letter on its colour. */
function ProjectMark(props: { id: string }) {
  return (
    <span
      class="ws-projmark"
      style={{ "--ws-proj-hue": String(hueOf(props.id)) }}
      aria-hidden="true"
    >
      {props.id.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** What a project's line under its name says: what waits for the person there, what runs. */
function projectStateText(data: NodeData, id: string): string {
  const waiting = data.inbox.filter((e) => e.project === id && isWaiting(e)).length;
  const running = (data.runs.get(id)?.sessions ?? []).filter((s) => s.status === "running").length;
  const parts = [
    ...(waiting > 0 ? [`${waiting} waiting`] : []),
    ...(running > 0 ? [`${running} running`] : []),
  ];
  return parts.length === 0 ? "Nothing waits" : parts.join(" · ");
}

/**
 * The project the places under it are of: one is always picked (`data.project` until the person picks another). The
 * menu only picks; a project is added in the node's settings, and its own settings are a place under the switch.
 */
function ProjectSwitch(props: {
  data: NodeData;
  project: string | undefined;
  onPick: (project: string) => void;
}) {
  const { data, project } = props;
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
  const waits = (id: string) => data.inbox.filter((e) => e.project === id && isWaiting(e)).length;
  return (
    <div class="ws-projsw" ref={box}>
      <button
        type="button"
        id="ws-project"
        class="ws-projbtn"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {project === undefined ? null : <ProjectMark id={project} />}
        <span class="ws-pt">
          <span class="ws-pn">{project ?? "No project"}</span>
          {project === undefined ? null : (
            <span class="ws-ps">{projectStateText(data, project)}</span>
          )}
        </span>
        <span class="ws-chev">
          <Icon name="updown" size={14} />
        </span>
      </button>
      {open ? (
        <div class="ws-projmenu" id="ws-project-menu">
          {data.projects.map((p) => (
            <button
              key={p.id}
              type="button"
              data-project={p.id}
              aria-current={p.id === project}
              onClick={() => {
                props.onPick(p.id);
                setOpen(false);
              }}
            >
              <ProjectMark id={p.id} />
              <span class="ws-lbl">{p.id}</span>
              {p.state === "error" || p.state === "missing" ? (
                <span class="ws-faint">{p.state}</span>
              ) : waits(p.id) > 0 ? (
                <span class="ws-count">{waits(p.id)}</span>
              ) : null}
            </button>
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
  icon?: IconName;
  count?: number;
  children: ComponentChildren;
}) {
  return (
    <a class="ws-navlink" id={props.id} href={props.href} aria-current={props.on}>
      {props.icon === undefined ? null : (
        <span class="ws-navicon">
          <Icon name={props.icon} size={16} />
        </span>
      )}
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
 *
 * What is of the node is on top (the Inbox, Plugins, Settings); what is of one project is under the project switch.
 * A new place goes by the same rule. The managers and Work below them are of no one project.
 */
function Left(props: {
  data: NodeData | undefined;
  node: string | undefined;
  route: WsRoute;
  project: string | undefined;
  onPick: (project: string) => void;
}) {
  const { data, route, project } = props;
  const platform = usePlatform();
  const [isFolded, toggle] = useFolded();
  // Read again at each place the person opens, and when the node's data comes.
  const proposals = usePluginProposalCount(`${hashOf(route)}|${data === undefined ? "" : "live"}`);
  const waiting = data?.inbox.filter(isWaiting).length ?? 0;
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
      <nav class="ws-nav" id="ws-nav-node" aria-label="The node">
        <NavLink id="ws-inbox" href="#/" icon="inbox" on={route.kind === "home"} count={waiting}>
          Inbox
        </NavLink>
        <NavLink
          id="ws-plugins"
          href="#/plugins"
          icon="plug"
          on={route.kind === "plugins" || route.kind === "plugin"}
          count={proposals}
        >
          Plugins
        </NavLink>
        <NavLink
          id="ws-nav-node-settings"
          href="#/node"
          icon="gear"
          on={route.kind === "readiness"}
        >
          Settings
        </NavLink>
      </nav>
      <div class="ws-projblock" id="ws-project-block">
        <span class="ws-cap ws-seccap">Project</span>
        <div class="ws-projcard">
          {data ? (
            data.projects.length > 0 ? (
              <ProjectSwitch
                key={props.node ?? ""}
                data={data}
                project={project}
                onPick={props.onPick}
              />
            ) : (
              <a class="ws-navlink" id="ws-project-add" href="#/onboarding">
                <span class="ws-lbl">+ Add project</span>
              </a>
            )
          ) : (
            <ProjectSwitchPending />
          )}
          {project === undefined ? null : (
            <nav class="ws-nav" id="ws-nav-project" aria-label={`The project ${project}`}>
              <NavLink id="ws-nav-board" href="#/board" icon="board" on={route.kind === "board"}>
                Board
              </NavLink>
              <NavLink id="ws-tasks" href="#/tasks" icon="tasks" on={route.kind === "tasks"}>
                Tasks
              </NavLink>
              <NavLink
                id="ws-pipelines"
                href="#/pipelines"
                icon="route"
                on={
                  route.kind === "pipelines" ||
                  route.kind === "pipeline" ||
                  route.kind === "proposal" ||
                  route.kind === "pipeline-new"
                }
                {...(data ? { count: proposalsWaiting(data, project) } : {})}
              >
                Pipelines
              </NavLink>
              <NavLink
                id="ws-project-settings"
                href={settingsHash(project)}
                icon="gear"
                on={route.kind === "settings" && route.project === project}
              >
                Settings
              </NavLink>
            </nav>
          )}
        </div>
      </div>
      <div class="ws-hist" id="ws-sessions" aria-busy={data === undefined}>
        {data ? (
          <Sessions
            key={props.node ?? ""}
            data={data}
            route={route}
            project={project}
            isFolded={isFolded}
            toggle={toggle}
          />
        ) : (
          <SessionsPending />
        )}
      </div>
      <div class="ws-sidefoot">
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

/** A row of Work: a run (its task screen) or a session opened by hand, with its project and its task. */
function WorkRow(props: {
  item: WorkItem;
  current: string | undefined;
  title: string;
  showProject: boolean;
}) {
  const { item, current, showProject } = props;
  const tail = (task: string | undefined) => (
    <span class="ws-a ws-worktail">
      {task === undefined ? (
        <span class="ws-manual">manual</span>
      ) : (
        <span class="ws-mono">{task}</span>
      )}
      {showProject ? <span class="ws-workproj">{item.project}</span> : null}
    </span>
  );
  if (item.kind === "run") {
    const { run, project } = item;
    return (
      <a
        class="ws-sess"
        href={workItemHash(item)}
        data-run={run.id}
        data-project={project}
        data-task={run.taskKey}
        aria-current={run.id === current}
        title={[run.taskKey, props.title, runStateText(run), project].filter(Boolean).join(" · ")}
      >
        <span class={`ws-dot d-${dotOf(run)}`} />
        <span class="ws-t">{props.title}</span>
        {run.taskKey === undefined ? (
          showProject ? (
            <span class="ws-a ws-worktail">
              <span class="ws-workproj">{project}</span>
            </span>
          ) : null
        ) : (
          tail(run.taskKey)
        )}
      </a>
    );
  }
  const { worker, project, folded } = item;
  const live = worker.state === "running" || worker.state === "starting";
  const dot = !live
    ? worker.state === "lost"
      ? "fail"
      : "off"
    : worker.turn === "idle"
      ? "wait"
      : "run";
  return (
    <a
      class="ws-sess"
      href={workItemHash(item)}
      data-worker={worker.wid}
      data-project={project}
      aria-current={`${project}/${worker.wid}` === current}
      title={[project, worker.title, folded ? `${folded} earlier on ${worker.task}` : ""]
        .filter(Boolean)
        .join(" · ")}
    >
      <span class={`ws-dot d-${dot}`} />
      <span class="ws-t">{worker.title}</span>
      {tail(worker.task)}
    </a>
  );
}

/** The words of the groups of Work, in their order. */
const WORK_GROUPS: readonly (readonly [keyof WorkGroups, string])[] = [
  ["waiting", "Waiting for me"],
  ["failed", "Failed"],
  ["working", "Working"],
  ["done", "Done"],
];

/**
 * The managers and Work of the node, in the left column; neither depends on the project picked. Managers: the latest
 * `MANAGERS_SHOWN`, the rest behind "More". Work: what waits for the person and what failed whole, the first
 * `WORKING_SHOWN` of what works, and what ended in the last days folded.
 */
function Sessions(props: {
  data: NodeData;
  route: WsRoute;
  /** The project picked: a new session of Work opens there. */
  project: string | undefined;
  isFolded: (group: string) => boolean;
  toggle: (group: string) => void;
}) {
  const { data, route, isFolded, toggle } = props;
  const keepDays = useWorkKeepDays();
  const column = useMemo(
    () => leftColumnOf(data.managers, data.workers, data.runs, data.now, keepDays),
    [data.managers, data.workers, data.runs, data.now, keepDays],
  );
  const runs = WORK_GROUPS.flatMap(([g]) => column.work[g]).flatMap((w) =>
    w.kind === "run" ? [{ project: w.project, run: w.run }] : [],
  );
  // A tracker's task run is headed by a slug of its branch: its task's title is read for it.
  const [taskRows] = useTasks(data, slugTaskProjects(runs));
  const [allManagers, setAllManagers] = useState(false);
  const [allWorking, setAllWorking] = useState(false);
  const showProject = data.projects.length > 1;
  const current = leftCurrentOf(route);
  const managers = allManagers ? column.managers : column.managers.slice(0, MANAGERS_SHOWN);
  const workCount = WORK_GROUPS.reduce(
    (n, [g]) => n + (g === "done" ? 0 : column.work[g].length),
    0,
  );
  // Done is folded until the person opens it; the group key says it is open.
  const doneOpen = isFolded("work:done-open");
  const titleOf = (item: WorkItem) =>
    item.kind === "run"
      ? workTitle({ project: item.project, run: item.run }, taskRows)
      : item.worker.title;
  return (
    <>
      <GroupHead
        id="ws-group-managers"
        label="Managers"
        folded={isFolded("managers")}
        count={column.managers.length}
        onToggle={() => toggle("managers")}
        add={{
          title: "New manager session",
          onAdd: () => {
            location.hash = "#/";
            askCompose("manager");
          },
        }}
      />
      {(isFolded("managers") ? [] : managers).map((manager) => (
        <a
          key={`m:${manager.id}`}
          class="ws-sess"
          href={`#/manager/${encodeURIComponent(manager.id)}`}
          data-manager={manager.id}
          aria-current={manager.id === current}
          title={
            manager.engine === undefined ? manager.title : `${manager.title} · ${manager.engine}`
          }
        >
          <span class={`ws-dot d-mgr${manager.state === "running" ? "" : " d-off"}`} />
          <span class="ws-t">{manager.title}</span>
          <VoiceMark manager={manager.id} />
          {manager.engine === undefined ? null : (
            <span class="ws-a ws-sess-engine">{manager.engine}</span>
          )}
        </a>
      ))}
      {!isFolded("managers") && column.managers.length === 0 ? (
        <p class="ws-secempty">No conversations yet</p>
      ) : null}
      {!isFolded("managers") && column.managers.length > MANAGERS_SHOWN ? (
        <button
          type="button"
          class="ws-more"
          id="ws-managers-more"
          onClick={() => setAllManagers(!allManagers)}
        >
          {allManagers ? "Show fewer" : `More (${column.managers.length - MANAGERS_SHOWN})`}
        </button>
      ) : null}
      <GroupHead
        id="ws-group-work"
        label="Work"
        folded={isFolded("work")}
        count={workCount}
        onToggle={() => toggle("work")}
        {...(props.project === undefined
          ? {}
          : {
              add: {
                title: `New session in ${props.project}`,
                onAdd: () => {
                  location.hash = "#/board";
                  askCompose("worker");
                },
              },
            })}
      />
      {isFolded("work")
        ? null
        : WORK_GROUPS.map(([group, words]) => {
            const items = column.work[group];
            if (items.length === 0) return null;
            const done = group === "done";
            const shown =
              group === "working" && !allWorking
                ? items.slice(0, WORKING_SHOWN)
                : done && !doneOpen
                  ? []
                  : items;
            return (
              <div key={group} class="ws-sgroup" data-group={group}>
                {done ? (
                  <GroupHead
                    id="ws-group-work-done"
                    label={`${words} · ${keepDays === 1 ? "1 day" : `${keepDays} days`}`}
                    folded={!doneOpen}
                    count={items.length}
                    onToggle={() => toggle("work:done-open")}
                    sub
                  />
                ) : (
                  <span class="ws-sproj" id={`ws-group-work-${group}`}>
                    <span
                      class={`ws-dot d-${group === "waiting" ? "wait" : group === "failed" ? "fail" : "run"}`}
                    />
                    {words}
                    <span class="ws-gcount">{items.length}</span>
                  </span>
                )}
                {shown.map((item) => (
                  <WorkRow
                    key={
                      item.kind === "run"
                        ? `r:${item.project}:${item.run.id}`
                        : `w:${item.project}:${item.worker.wid}`
                    }
                    item={item}
                    current={current}
                    title={titleOf(item)}
                    showProject={showProject}
                  />
                ))}
                {done && doneOpen ? (
                  <div class="ws-keep">
                    <span>Keep for</span>
                    <Picker
                      id="ws-work-keep"
                      value={String(keepDays)}
                      label="How long ended work stays"
                      options={[...new Set([...WORK_KEEP_CHOICES, keepDays])]
                        .sort((x, y) => x - y)
                        .map((d) => ({ value: String(d), label: d === 1 ? "1 day" : `${d} days` }))}
                      onChange={(v) => writeWorkKeepDays(Number(v))}
                    />
                  </div>
                ) : null}
                {group === "working" && items.length > WORKING_SHOWN ? (
                  <button
                    type="button"
                    class="ws-more"
                    id="ws-working-more"
                    onClick={() => setAllWorking(!allWorking)}
                  >
                    {allWorking ? "Show fewer" : `More (${items.length - WORKING_SHOWN})`}
                  </button>
                ) : null}
              </div>
            );
          })}
      {!isFolded("work") && workCount === 0 && column.work.done.length === 0 ? (
        <p class="ws-secempty">Nothing works or waits</p>
      ) : null}
    </>
  );
}

/** The places of the project picked on the left: they read that project, so the client's calls go to it first. */
const PROJECT_PLACES: ReadonlySet<WsRoute["kind"]> = new Set(["board", "tasks", "pipelines"]);

function Center(props: {
  data: NodeData & { me: Me };
  route: WsRoute;
  /** The project picked on the left. */
  picked: string | undefined;
  /** The run's window of the task screen in the centre, and its toggle. */
  runWindow: RunWindowToggle;
}) {
  const { data, route, picked } = props;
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
  // A place of the picked project reads that project; a run is read from its own.
  const wanted = PROJECT_PLACES.has(route.kind) ? picked : runProject;
  useEffect(() => {
    if (wanted !== undefined && wanted !== project) choose(wanted);
  }, [wanted, project]);

  switch (route.kind) {
    // One place for the start of a session and the sessions themselves: a session started there goes on there.
    case "home":
    case "board":
    case "manager":
    case "worker":
      if (route.kind === "board" && picked !== project)
        return <p class="ws-faint ws-pad">Opening…</p>;
      return <SessionPlace route={route} data={data} project={picked} />;
    case "run":
    case "step": {
      if (runProject !== undefined && runProject !== project) {
        return <p class="ws-faint ws-pad">Opening…</p>;
      }
      const session = runs.get(project ?? "")?.sessions.find((s) => s.id === route.id);
      return (
        <div class="ws-view ws-embed" id="ws-run" data-run={route.id}>
          {route.kind === "step" ? (
            <StepScreen
              key={`${project}:${route.id}:${route.index}`}
              id={route.id}
              project={project}
              index={route.index}
              title={nameOf(session)}
            />
          ) : (
            <RunScreen
              key={`${project}:${route.id}`}
              id={route.id}
              project={project}
              session={session}
              me={me}
              now={data.now}
              notify={data.notify}
            />
          )}
        </div>
      );
    }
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
      if (picked !== project) return <p class="ws-faint ws-pad">Opening…</p>;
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
      return <PipelinesScreen data={data} project={picked} />;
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
          {...(route.project === undefined
            ? picked === undefined
              ? {}
              : { project: picked }
            : { project: route.project })}
        />
      );
    case "readiness": {
      const project = picked ?? data.projects[0]?.id;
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
    case "onboarding":
      return (
        <div class="ws-view ws-ap-place" id="ws-onboarding" data-tauri-drag-region>
          <AddProject />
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
  wfile: "File",
  plugin: "Plugin",
  "catalog-plugin": "Plugin",
  "pipeline-change": "Pipeline change",
  "installed-plugin": "Plugin",
  "plugin-panel": "Plugin",
  screen: "Browser",
};

/** The words of what a panel shows: for its tab, the switcher and the ‹ back. */
function refWords(data: NodeData, ref: WinRef): RefWords {
  const kind = KIND_WORDS[ref.kind];
  const project = ref.project ?? data.project ?? "";
  switch (ref.kind) {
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
    case "history": {
      const what =
        ref.kind === "workspace"
          ? "Where"
          : ref.kind === "files"
            ? "The files of"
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
  /** What the bar names: the Inbox, or the project picked for the places under it. */
  title: string;
  /** The project picked: a new task goes there. */
  project: string | undefined;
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
        <b>{props.menu ? "Kodel" : props.title}</b>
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
          href={
            props.project === undefined
              ? "#/task-new"
              : `#/task-new/${encodeURIComponent(props.project)}`
          }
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
  const [chosen, setRoute] = useState<WsRoute>("route" in start ? start.route : { kind: "home" });
  // With no project, only the node's own places open besides adding one.
  const route: WsRoute =
    props.empty && chosen.kind !== "node-add" && chosen.kind !== "readiness"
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
  const [layout, setLayout] = useState<Layout>(() => {
    const kept = readLayout(layoutKey);
    const first = windowOf(start);
    return first === undefined ? kept : openFromMain(kept, first, {}, roomNow());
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
  // The project the places under the project switch are of, kept for this node on this device. Opening a run of
  // another project points the client's calls there (`data.project`) but does not pick that project.
  const pickKey = `kodel.picked.${props.node ?? ""}`;
  const [pickedState, setPicked] = useState<string | undefined>(() => readPicked(pickKey));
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

  // Another node: the windows and the project picked were the last one's; the panels kept for this node open again.
  const shownNode = useRef(props.node);
  useLayoutEffect(() => {
    if (shownNode.current === props.node) return;
    shownNode.current = props.node;
    firstWindow.current = undefined;
    nodeSwitched.current = true;
    setLayout(readLayout(layoutKey));
    setPicked(readPicked(pickKey));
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
    return () => window.removeEventListener(PIPELINE_CHANGE_WINDOW_EVENT, onChange);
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

  useEffect(() => {
    const onHash = () => {
      const target = targetOf(location.hash);
      const win = windowOf(target);
      if (win === undefined) {
        if ("route" in target) setRoute(target.route);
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

  // The picked project while the node has it; else the one the client opened, else the first.
  const picked =
    data === undefined
      ? undefined
      : pickedState !== undefined && data.projects.some((p) => p.id === pickedState)
        ? pickedState
        : (data.project ?? data.projects[0]?.id);
  // A project the node cannot open is shown as such and never becomes the one the calls go to.
  const brokenOpen = data?.projects.find((p) => p.id === picked && !isServed(p));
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

  const pick = (project: string | undefined) => {
    setPicked(project);
    keepPicked(pickKey, project);
    if (project === undefined || data === undefined) return;
    const p = data.projects.find((x) => x.id === project);
    if (p === undefined || isServed(p)) data.choose(project);
  };

  const waiting = data?.inbox.filter(isWaiting).length ?? 0;
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Kodel` : "Kodel";
  }, [waiting]);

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
          title={route.kind === "home" ? "Inbox" : (picked ?? "Kodel")}
          project={picked}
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
      <Left data={data} node={props.node} route={route} project={picked} onPick={pick} />
      {phone ? null : <Resizer onWidth={setWidth} />}
      <main class="ws-center" aria-label="Place">
        {props.offline && data ? (
          <div class="ws-offline" id="ws-offline" role="status">
            {props.offline}
          </div>
        ) : null}
        {brokenOpen ? (
          <div class="ws-view ws-ap-place">
            <BrokenProject project={brokenOpen} onRemoved={() => pick(undefined)} />
          </div>
        ) : data ? (
          <Center key={nodeKey} data={data} route={route} picked={picked} runWindow={runWindow} />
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
