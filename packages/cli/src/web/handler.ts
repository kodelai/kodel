/**
 * The node's web API (`/v1`, TASK-JEGN), as a function from a request to a response: no sockets, so that
 * every rule (who may call what, from where, for which project) is tested without a port. `server.ts`
 * puts it on `node:http`; `scope.ts` is the table of what it answers.
 *
 * Who may call: a paired device (`devices.ts`), by its cookie, or by its credential sent as `Authorization: Bearer`
 * (a client the node does not serve: the desktop app on another machine). Nothing but the app's own files, the
 * health check and the pairing itself answer without one. A write must come from a page of this very
 * server (`Origin`), as JSON, so another site cannot make a browser send it; a write that carries the device in
 * `Authorization` and no `Origin` is no page's (a browser cannot add that header to another site's request without
 * a CORS preflight, which the node never grants). An MCP token (`kodel_...`) is no device. Every project is
 * answered with its own API and its own redaction.
 *
 * The node's unix socket (`<state base>/run/node.sock`) is the other way in: a request that the server of that
 * socket marks `local` passes as the device `local`, with no cookie and no `Origin` (a write still has to be JSON).
 * Whoever can open the socket is the person at this machine (`docs/daemon.md`, "Local sign-in"); a TCP request is
 * never local, and the marker is set by the server alone, never read from a header.
 *
 * The person's commands as calls (`ADMIN_ROUTES`: the engines, a folder's check, a clone, adding and
 * removing a project, its settings) answer every paired device, as they answer the socket
 * (TASK-PSBC): a device is the person. Each call is audited with where it came from: the socket, this machine (a
 * TCP call whose raw peer is the loopback, that no proxy forwarded, to a node opened at no outside address), or
 * remote (`docs/web.md`).
 */

import { createHash } from "node:crypto";
import type { OverrideCheck, SettingsService, SkipCheck, SkipMarkCheck } from "@kodel-ai/local";
import {
  type AnswerCheck,
  type CallBodyView,
  type HandEditLook,
  NODE_API_HEADER,
  NODE_API_VERSION,
  type NodeReadiness,
  type PipelineChangeView,
  type ProjectSettingsPatch,
  type ReadinessGroup,
  type RerunCheckView,
  type RerunView,
  type RunInterveneView,
  type RunLinkView,
  type RunOverrideView,
  type RunSkipView,
  type RunStopView,
  type SkillEditView,
  type SkillProposalView,
  type SkillSaveBody,
  type SkillsAnswer,
  type TaskAutomation,
  type TaskDraftView,
  type WebDiff,
  type WebDiffRow,
} from "@kodel-ai/node-client";
import {
  CARD_VIA_PATTERN,
  type CallBody,
  type CardNote,
  cardOfVia,
  checkCardNote,
  type Decider,
  effortSchema,
  FEEDBACK_DRAFT_ID_PATTERN,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_TYPES,
  type ForcedWarning,
  isCallBodyId,
  isRightName,
  KodelError,
  LOG_PAGE,
  MAX_INTERVENTION_REASON,
  MAX_SKIP_REASON,
  MODEL_NAME,
  type OverridePin,
  QUESTION_LIMITS,
  redactText,
} from "@kodel-ai/pipeline-core";
import { analyzerSettingsPatchSchema } from "@kodel-ai/pipeline-core/analysis";
import {
  MANAGER_IDLE_STOP_S,
  MANAGER_INSTRUCTIONS_BYTES,
  PROJECT_ID_PATTERN,
  type StoredSelection,
} from "@kodel-ai/pipeline-core/node";
import type {
  PlaceCallBody,
  PlacePage,
  RunPlaceView,
  RunPluginView,
  ViewCallAnswer,
  ViewData,
} from "@kodel-ai/pipeline-core/plugins";
import { AUTH_NAME } from "@kodel-ai/pipeline-core/plugins";
import { QUEUE_OPS } from "@kodel-ai/pipeline-core/queue";
import { resolveSetting } from "@kodel-ai/pipeline-core/settings";
import type { RunFeedAnswer } from "@kodel-ai/run-feed";
import { z } from "zod/v3";
import { type CancelAnswer, checkReason } from "../cancel-run";
import { type CheckOutput, checkIndexOf } from "../check-items";
import type { GateQuestionResult } from "../gate-question";
import { ManagerError, type ManagerService } from "../manager-service";
import type { WebWorkspaces } from "../manager-workspaces";
import type { ManualRestartResult } from "../manual-restart";
import type { ManualCheck, ManualStartResult } from "../manual-start";
import type { ManualStopResult } from "../manual-stop";
import { type AnalyzerService, NoSuchProject } from "../node/analyzer";
import type { AutomationsService } from "../node/automations";
import type { EngineSignIn } from "../node/engine-sign-in";
import { NoSuchQueueProject, QueueChanged, type QueueService } from "../node/queue-service";
import type { SelfUpdate } from "../node/self-update";
import type { OverrideAsk } from "../override-run";
import { plain } from "../plain";
import type { SkipAsk } from "../skip-run";
import type { TelemetryService } from "../telemetry/service";
import type { DecisionRequest } from "../tui/decide";
import { highlight, languageOf, parseDiff, placeOf } from "../tui/diffview";
import type {
  CheckResult,
  Comment,
  DecisionOutcome,
  DecisionRef,
  DiffOptions,
  DiffState,
  GateDetail,
  Session,
} from "../tui/session";
import type { CardSlot, NewTaskInput, PublishedTask, TaskRow, TasksLoad } from "../tui/tasks-load";
import type { NodeDictation } from "../voice/dictation";
import type { NodeVoice } from "../voice/node-voice";
import { TALK_LINES_SHOWN, type VoiceTalks } from "../voice/talks";
import { LOOPBACK } from "./address";
import type { AdminFailure, AdminResult, FilesPlan, NodeAdmin } from "./admin";
import { AGENT_TEXT_LIMIT, type WebAgent } from "./agent";
import type { AnswerRequest } from "./answer";
import {
  AskError,
  type AskRef,
  type AskThread,
  MAX_REFS,
  QUESTION_CHARS,
  REF_CODE_CHARS,
  REF_NOTE_CHARS,
} from "./ask";
import { automationRoute } from "./automations";
import { connectorPutBody, entryOfPutBody, type NodeConnectors } from "./connectors";
import type { Device, DeviceStore } from "./devices";
import type { ForwardCaller, ForwardPlacer } from "./forward-exposure";
import { ForwardRefusal, type WebForwards } from "./forwards-api";
import { FRAME_CSP, FRAME_HTML } from "./frame-host";
import {
  catalogInstallBody,
  installBody,
  installedEnableBody,
  installedOffBody,
  installedOptionsBody,
  installedTrustBody,
  installedUpdateBody,
  type NodeInstalled,
} from "./installed";
import type { NodeMcpAccess } from "./mcp-access";
import type { NodeWebSource, SettleStatus } from "./node-web";
import { redactDeep, type WebPipelines } from "./pipelines";
import type { AddPluginBody, NodePlugins, PolicyBody, SourceQueryTarget } from "./plugins";
import type { WebRepositories } from "./repositories";
import type { RunFeedStream } from "./run-feed";
import type { NodeSandbox } from "./sandbox";
import {
  ADMIN_ROUTES,
  ANALYSIS_ROUTES,
  CATALOG_ROUTES,
  CONNECTOR_ROUTES,
  DICTATION_ROUTES,
  FEEDBACK_ROUTES,
  INSTALLED_ROUTES,
  isAutomationRoute,
  isMcpRoute,
  MCP_ACCESS_ROUTES,
  matchRoute,
  PLUGIN_DEV_ROUTES,
  PLUGIN_ROUTES,
  QUEUE_ROUTES,
  type RouteKey,
  routeKey,
  SANDBOX_ROUTES,
  SCOPE,
  SETTINGS_ROUTES,
  STREAM_ROUTES,
  TELEMETRY_ROUTES,
  TUNNEL_ROUTES,
  UPGRADE_ROUTES,
  UPLOAD_ROUTES,
  VOICE_ROUTES,
} from "./scope";
import { sidecarStartBody } from "./sidecar-jobs";
import { TOKEN_PREFIX } from "./tokens";
import type { WorkerSessions } from "./workers";
import type { WorkspaceScreens } from "./workspace-screens";
import type { WorkspaceTerminals } from "./workspace-terminals";

export type { WebDiff, WebDiffRow } from "@kodel-ai/node-client";

export const COOKIE = "kodel_device";
/** A person accepts the committed version of a project's skill. */
const skillAcceptBody = z
  .object({ name: z.string().min(2).max(41), version: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();

/** A person saves a skill they wrote or changed in the form. */
const skillSaveBody = z
  .object({
    scope: z.enum(["project", "node"]),
    name: z.string().min(1).max(64),
    description: z.string().max(1024),
    roles: z
      .array(z.enum(["worker", "manager"]))
      .min(1)
      .max(2),
    explicit: z.boolean().optional(),
    body: z.string().max(48 * 1024),
    version: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;
/** Failed pairings an address may make in a window, and in all. */
const PAIR_LIMIT_PER_IP = 10;
const PAIR_LIMIT_ALL = 30;
const PAIR_WINDOW_MS = 60_000;
/** The largest body a request may carry. */
export const MAX_BODY = 64 * 1024;

/** The one device of the unix socket: not in the store, never paired, never listed, and the same for every client of it. */
export const LOCAL_DEVICE: Device = Object.freeze({ id: "local", name: "local", createdAt: 0 });
/** Compared by identity: the id of a paired device is made by the store and can never be this object. */
export const isLocal = (device: Device): boolean => device === LOCAL_DEVICE;

/** Who decided, as the journal keeps it: the local socket, or a paired device by its id (never its token). */
export const deciderOf = (device: Device): Decider =>
  isLocal(device) ? { via: "local" } : { via: "web", by: device.id };

/** Who a line of the audit names: the local socket, or a device with its id (and name where the line has always had it). */
const whoOf = (device: Device, named = false): string =>
  isLocal(device)
    ? "local"
    : named
      ? `device ${device.id} "${device.name}"`
      : `device ${device.id}`;

export interface WebRequest {
  method: string;
  /** The path, without the query. */
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body?: string;
  /** The peer's address, as the socket has it; empty on the unix socket. */
  ip: string;
  /** The raw TCP peer (`req.socket.remoteAddress`), never a forwarded one; absent on the unix socket. */
  peer?: string;
  /** Set by the server of the node's unix socket and by nothing else: no cookie and no `Origin` are asked. */
  local?: true;
}

export interface WebResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

/** What the server can read and do, the same functions the terminal UI is given. */
export interface WebApi {
  /** `demo` (sample data, nothing is written) or `project`. */
  source: "demo" | "project";
  project: string;
  sessions(): Promise<{ sessions: Session[]; proposals: number }>;
  detail(runId: string, pick?: DecisionRef): Promise<GateDetail | undefined>;
  /** One file's diff from the run's start, or from where it reached the gate `since`; `full`: the whole file. */
  diff(runId: string, path: string, options?: DiffOptions): Promise<DiffState>;
  /**
   * The views plugins add to the run's card (`ui.views`, plugin api part 10), each with its data; absent where no
   * plugin is read (the demo).
   */
  runViews?(runId: string): Promise<RunPluginView[]>;
  /** The places of plugins a run shows (TASK-RDET part 3). */
  runPlaces?(runId: string): Promise<RunPlaceView[]>;
  /** A page of a place, for the frame host; undefined when the run shows no such page. */
  placePage?(
    runId: string,
    plugin: string,
    place: string,
    name: string,
  ): Promise<PlacePage | undefined>;
  /** What a page gets (`onData`); undefined when the run shows no such place. */
  placeData?(
    runId: string,
    plugin: string,
    place: string,
    name: string,
    step: string | undefined,
  ): Promise<ViewData | undefined>;
  /** A page's call of its plugin's read-only tool (the views lane). */
  placeCall?(runId: string, plugin: string, body: PlaceCallBody): Promise<ViewCallAnswer>;
  addComment?(runId: string, node: string, attempt: number, comment: Comment): Promise<void>;
  deleteComment?(runId: string, node: string, attempt: number, index: number): Promise<void>;
  check?(runId: string, request: DecisionRequest): Promise<CheckResult>;
  decide?(runId: string, request: DecisionRequest): Promise<DecisionOutcome>;
  /**
   * The person's answer to a question a step asks (TASK-F8Y4), as `kodel answer`: what it will send, then the write.
   * Absent where nothing is written.
   */
  checkAnswer?(runId: string, request: AnswerRequest): Promise<AnswerCheck>;
  answer?(runId: string, request: AnswerRequest): Promise<DecisionOutcome>;
  /** Questions about a run to a read-only fork of its agent session; absent unless the config turns them on. */
  ask?(runId: string, question: string, refs: AskRef[]): Promise<AskThread>;
  askThread?(runId: string): Promise<AskThread>;
  /** The project's tasks, as the terminal reads them; absent when the server reads none. */
  tasks?(): Promise<TasksLoad>;
  task?(key: string): Promise<CardSlot>;
  /**
   * The same reads past what the node keeps for its windows (GH-181): what the node decides by (the queue, a cancel,
   * the analyzer) must be the tracker's answer now. Absent where `tasks` and `task` keep nothing.
   */
  tasksNow?(): Promise<TasksLoad>;
  taskNow?(key: string): Promise<CardSlot>;
  addTaskComment?(key: string, text: string): Promise<void>;
  createTask?(input: NewTaskInput): Promise<{ key: string }>;
  /** A person's publish of a task to another task source (`kodel task publish`); absent where nothing is written. */
  publishTask?(key: string, to: string): Promise<PublishedTask>;
  /** A person's approval of a task (`kodel task approve`); `seen` is the `updated_at` the task was shown with. */
  approveTask?(key: string, seen: string): Promise<void>;
  /**
   * A run whose state was changed outside kodel: what it says now, and the person's acceptance of it, as `kodel ack`.
   * Absent where nothing can be written. `look` answers `ended` for a finished run (its files are accepted with
   * `kodel seal`), `ok` for a run whose state is as kodel wrote it; `seen` is the fingerprint of the state it read,
   * and `accept` refuses a state that no longer has it (`state_changed`): only what was shown is accepted.
   */
  handEdit?: {
    look(
      runId: string,
    ): Promise<
      { kind: "modified"; look: HandEditLook; seen: string } | { kind: "ok" | "ended" | "missing" }
    >;
    accept(
      runId: string,
      note: string | undefined,
      source: Decider | undefined,
      seen: string,
    ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  };
  /**
   * The change of a run's pipeline that waits for the person (the agent's proposal, or an edit of the run's pipeline
   * file), shown and decided as `kodel pipeline changes` does. `decide` writes only what was shown: the source, the
   * hash and, for an accept, `standing` and `file_hash` must still be those of the change (`modified`). Absent where
   * nothing can be written.
   */
  pipelineChange?: {
    look(
      runId: string,
    ): Promise<
      { kind: "found"; change: PipelineChangeView } | { kind: "none" } | { kind: "missing" }
    >;
    decide(
      runId: string,
      input: {
        action: "accept" | "discard";
        source: "proposal" | "file";
        hash: string;
        standing?: string;
        fileHash?: string;
        decider: Decider;
      },
    ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  };
  /** Cancels a run (NE3N) with the person's reason; absent where nothing can be written. */
  cancel?(runId: string, reason: string, source?: Decider): Promise<WebCancelOutcome>;
  /**
   * Start a task by request, as the terminal's `s` does. Absent in the demo, on Windows and when tasks
   * are off: that is all the page's button depends on (the keys of `decisions.agent` are for agents).
   */
  startTask?: {
    check(key: string, via?: WebVia): Promise<ManualCheck>;
    /** `force` is the warnings the person was shown, never more. */
    start(input: {
      key: string;
      pipeline?: string;
      /** The engine the person chose among those the check offered; absent: the rule's, else the default. */
      engine?: string;
      force: ForcedWarning[];
      /** The door the start came through: the page (default) or the node's local socket. */
      via?: WebVia;
    }): Promise<ManualStartResult>;
  };
  /** Stop a run after its current step (`kodel run stop`); absent where nothing can be written. */
  stopRun?(runId: string, source?: Decider): Promise<RunStopView>;
  /**
   * Intervene in an agent step, or end the open intervention (`kodel run intervene`, TASK-S8RK): `check` only says
   * what would be done, before the person confirms. Absent where nothing can be written.
   */
  interveneRun?(
    runId: string,
    ask: { node?: string; reason: string } | { node?: string; end: true },
    options: { check?: true; source?: Decider },
  ): Promise<RunInterveneView>;
  /**
   * What an override of a check would do (`kodel run override`, TASK-S8RK step 4); undefined for no such run. Absent with
   * `override`, where nothing can be written.
   */
  overrideCheck?(runId: string, ask: OverrideAsk): Promise<OverrideCheck | undefined>;
  /**
   * Override a check with the person's reason, of what they were shown (`expect`, the check's `pin`): a run that moved
   * on since refuses it (`OVERRIDE_STALE`).
   */
  override?(
    runId: string,
    check: string,
    reason: string,
    source?: Decider,
    expect?: OverridePin,
  ): Promise<RunOverrideView>;
  /**
   * A re-run at the run's gate (`kodel gate rerun`, TASK-S8RK step 3): what it would run, then the run of it, which
   * goes on in this process. Absent where nothing can be written.
   */
  checkRerun?(runId: string, ask: RerunAsk): Promise<RerunCheckView>;
  rerun?(runId: string, ask: RerunAsk & { node: string }, source?: Decider): Promise<RerunView>;
  /**
   * What a skip of a step at a pause would do (`kodel run skip`, TASK-S8RK); undefined for no such run. Absent with
   * `skip`, where nothing can be written.
   */
  skipCheck?(runId: string, ask: SkipAsk): Promise<SkipCheck | undefined>;
  /** Skip a step at a pause with the person's reason. */
  skip?(runId: string, node: string, reason: string, source?: Decider): Promise<RunSkipView>;
  /** What a mark to skip a step on its next entry would do (`kodel run skip --mark`); undefined for no such run. */
  skipMarkCheck?(runId: string, node: string): Promise<SkipMarkCheck | undefined>;
  /** Marks a step to be skipped on its next entry with the person's reason, or lifts the mark (`clear`). */
  skipMark?(
    runId: string,
    node: string,
    change: { mark: string } | { clear: true },
    source?: Decider,
  ): Promise<RunSkipView>;
  /**
   * Ties a run started without a task to one afterwards (TS5, `kodel run link`); absent where nothing can be written
   * or tasks cannot be read.
   */
  linkTask?(runId: string, key: string, source?: Decider): Promise<RunLinkView>;
  /** A task drafted from a run's history (its goal, the files it changed, how it ended); absent with `linkTask`. */
  runTaskDraft?(runId: string): Promise<TaskDraftView | undefined>;
  /** Stop the agent of a run (the run stays open); absent in the demo and on Windows. */
  stopAgent?(runId: string, via?: WebVia): Promise<ManualStopResult>;
  /**
   * Start the agent of a run again where the run stands, after it ended outside a wait (the run is kept); absent in
   * the demo and on Windows.
   */
  restartAgent?(runId: string, via?: WebVia): Promise<ManualRestartResult>;
  /**
   * The agent of a run driven over its engine's protocol (`worker: sdk`): its session, and its stream (served by
   * `server.ts`, not here). Absent where the server reads no agent (the demo, Windows).
   */
  agentSession?: WebAgent["agentSession"];
  agentEvents?: WebAgent["agentEvents"];
  /** The live screen of a plugin's sidecar beside that agent (served by `server.ts` as a WebSocket). */
  agentScreen?: WebAgent["agentScreen"];
  /** A message to that agent and an interrupt of its turn (D-9: no flag, no confirmation); absent where nothing is written. */
  agentInterrupt?: WebAgent["agentInterrupt"];
  agentSend?: WebAgent["agentSend"];
  /**
   * A person's question to the agent of a run that waits at a gate (`gate-question.ts`): answered in the run's feed,
   * and the gate keeps waiting. Absent where nothing is written.
   */
  agentQuestion?(runId: string, question: string, via: WebVia): Promise<GateQuestionResult>;
  /**
   * One run's feed (`@kodel-ai/run-feed`): its rail and the events of every agent session of it, and its stream
   * (served by `server.ts`). Absent where the server reads no run (the demo).
   */
  runFeed?(runId: string): Promise<RunFeedAnswer | undefined>;
  /**
   * One call of an agent of the run, whole (`GET R/calls/{body}`, TASK-PSJR): the body a session of the run keeps by
   * that id (`tool.completed.body`). Undefined when none of the run's sessions keeps it. Absent where no run is read.
   */
  callBody?(runId: string, body: string): Promise<CallBody | undefined>;
  /**
   * All one check of a run printed (`GET R/checks/{node}/{attempt}/{index}/output`), as the node kept it: the card of
   * a check shows a tail and offers this. Undefined when that check kept nothing. Absent where no run is read.
   */
  checkOutput?(
    runId: string,
    node: string,
    attempt: number,
    index: number | "command",
  ): Promise<CheckOutput | undefined>;
  runFeedEvents?(runId: string, from: string | undefined): Promise<RunFeedStream | undefined>;
  /**
   * The sessions a person starts by hand, with no run (the Worker mode): their list, start, stream and stop. Absent in
   * the demo, on Windows and where the server starts nothing.
   */
  workers?: WorkerSessions;
  /**
   * Where a workspace works (RWSP): the machine, the folder, each repository's branch and base. `UNKNOWN_WORKSPACE`
   * for one the project does not have; absent where the server reads none (the demo).
   */
  workspaces?: WebWorkspaces;
  /** The browser a workspace's sessions share: listed, started and watched with no session. */
  workspaceScreens?: WorkspaceScreens;
  /** A person's shells in a workspace (TASK-7GGE): listed, opened, closed; reached over `…/io`. Absent: none here. */
  workspaceTerminals?: WorkspaceTerminals;
  /** The repositories of the project (TASK-WS): read, and a person's adding and taking out. Absent: not served here. */
  repositories?: WebRepositories;
  /** The forwarded ports of its workspaces (TASK-WS): read, and the person's links, closing and sharing. */
  forwards?: WebForwards;
  /**
   * The project's pipelines: read, checked by the engine, saved by the person, and the agent's proposals accepted or
   * dropped (`docs/pipelines.md`). Absent where the server reads no pipeline (the demo).
   */
  pipelines?: WebPipelines;
  /** The project's skills for a role (`docs/skills.md`). Absent where the server reads none (the demo). */
  skills?: {
    list(role?: "worker" | "manager"): Promise<SkillsAnswer>;
    /** A person accepts the committed version of a project's skill. */
    accept(name: string, version: string): Promise<{ ref: string; hash: string }>;
    /** A project's or the node's skill as the form edits it; undefined, none or not readable. */
    editable?(scope: "project" | "node", name: string): Promise<SkillEditView | undefined>;
    /** A person writes a skill: a new one, or a change of the version they opened. */
    save?(body: SkillSaveBody): Promise<{ ref: string; commit?: string }>;
  };
}

/** The doors a person's action comes through at this server: a paired device's page, or the local socket. */
export type WebVia = "web" | "local";

/** What a cancel answers: the command's answer, or why it was refused, with its error code. */
export type WebCancelOutcome = CancelAnswer | { ok: false; code: string; message: string };

export interface Assets {
  html: string;
  js: string;
  css: string;
}

export interface HandlerOptions {
  /** The projects the node serves, and the node itself. */
  source: NodeWebSource;
  devices: DeviceStore;
  assets: Assets;
  /** The address the server is opened at from outside (`--url`); its host is let in as an origin. */
  publicUrl?: URL;
  /** Whether the cookie is sent over HTTPS only: on when the public address is `https:`. */
  secureCookie: boolean;
  /** One line about what a device did (paired, decided, commented), with the project it did it in. */
  audit(line: string, project?: string): void;
  clock?: () => number;
  /** The person's commands about the projects of this machine; absent (the demo) those routes are not found. */
  admin?: NodeAdmin;
  /** The plugins of the projects (TASK-PC62); without it the plugin routes answer 404. */
  plugins?: NodePlugins;
  /** The node's MCP connectors (TASK-YX58); without it the connector routes answer 404. */
  connectors?: NodeConnectors;
  /** The node's sandbox and the workspace setups (TASK-8K3T); without it those routes answer 404. */
  sandbox?: NodeSandbox;
  /** The window's sign-in of an engine for the sandbox (TASK-8K3T); without it those routes answer 404. */
  engineSignIn?: EngineSignIn;
  /** The plugins installed on the node, one record each (TASK-Y5R7); without it those routes answer 404. */
  installed?: NodeInstalled;
  /** The node's MCP access (`web/mcp-access.ts`): its switch and its tokens; without it those routes answer 404. */
  mcpAccess?: NodeMcpAccess;
  /** The node's voice providers (`docs/voice.md`); without it the voice routes answer 404. */
  voice?: NodeVoice;
  /** Dictation into the message field (`docs/voice.md`); without it its routes answer 404. */
  dictation?: NodeDictation;
  /** The settings of the node and its projects (TASK-9W9E); without it the settings routes answer 404. */
  settings?: SettingsService;
  /** The usage data of the node (`docs/telemetry.md`); without it its routes answer 404. */
  telemetry?: Pick<TelemetryService, "status" | "relay" | "forget">;
  /** The skills agents proposed (`docs/skills.md`); without it those routes answer 404. */
  skillProposals?: {
    list(): Promise<SkillProposalView[]>;
    accept(id: string): Promise<{ ref: string; commit?: string }>;
    discard(id: string): Promise<boolean>;
  };
  /** What was said with the voice of each conversation. */
  talks?: VoiceTalks;
  /** The node runs with `--url`: opened from outside, so no TCP call to it is written as one from this machine. */
  remoteUrl?: boolean;
  /**
   * Where a forwarded port opens for who asks (TASK-TH8Q, `forward-exposure.ts`): absent, on the node's machine only
   * (or behind the desktop's tunnel), as before.
   */
  /** Where a forward opens for who asks; a link for anyone (`share`) opens where other devices reach it. */
  forwardPlacer?: (caller: ForwardCaller, purpose: "link" | "share") => ForwardPlacer;
  /** Whether the node can work on its own; absent (the demo) the route is not found. */
  readiness?: {
    check(): Promise<NodeReadiness>;
    machine?(): Promise<{ checked_at: number; groups: ReadinessGroup[]; projects: string[] }>;
    project?(id: string): Promise<ReadinessGroup | undefined>;
  };
  /** The node's update of its own kodel (`--self-update`); absent, the routes are not found. */
  selfUpdate?: SelfUpdate;
  /** The automations of the node (`docs/automations.md`) and the state base their files are in; without them 404. */
  automations?: { service: AutomationsService; base: string };
  /** The node's analyzer (TASK-JVAR); without it the routes of a project's analysis answer 404. */
  analysis?: AnalyzerService;
  /** The Queue of the node's projects (TASK-NBWQ); without it the routes of a project's Queue answer 404. */
  queue?: QueueService;
  /** Pauses or resumes the queue of the node or of a project (the registry); absent (the demo) the routes are not found. */
  autostart?: (input: {
    project?: string;
    paused: boolean;
    by: string;
    at: number;
  }) => Promise<{ by: string; at: number } | undefined>;
}

// ── request bodies ──────────────────────────────────────────────────────────

/** The parts of a plugin a project turns on one by one (`installed.ts` of pipeline-core). */
const PART_NAMES = ["tasks", "tools", "steps", "code"] as const;

const settingValueBody = z.union([
  z.boolean(),
  z.number(),
  z.string().max(8_192),
  z.null(),
  // A list of folders (TASK-8K3T, the `paths` control).
  z.array(z.string().max(4_096)).max(64),
]);
const settingIdBody = z.string().min(1).max(200);
/** A credential typed in the window: one line, at most what a secret of a project holds. */
const credentialBody = z.string().min(1).max(16_384);
const settingsChangeBody = z
  .object({
    scope: z.enum(["node", "project"]),
    project: z.string().min(1).max(64).optional(),
    follow: z.object({ bring_pipelines: z.boolean().optional() }).strict().optional(),
    values: z
      .array(
        z.object({ setting: settingIdBody, from: settingValueBody, to: settingValueBody }).strict(),
      )
      .max(80)
      .optional(),
    credentials: z
      .array(
        z
          .object({
            setting: settingIdBody,
            action: z.enum(["set", "remove"]),
            value: credentialBody.optional(),
          })
          .strict(),
      )
      .max(3)
      .optional(),
  })
  .strict();
const settingsAcceptBody = z
  .object({
    overrides: z.record(settingIdBody, settingValueBody).optional(),
    dropped: z.array(settingIdBody).max(40).optional(),
    credentials: z.record(settingIdBody, credentialBody).optional(),
    seen: z.record(settingIdBody, settingValueBody).optional(),
    via: z.string().max(64).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body.credentials ?? {}).length <= 3, {
    message: "at most three credentials at once",
  });
const settingsDiscardBody = z.object({ via: z.string().max(64).optional() }).strict();

const refSchema = z.object({
  kind: z.enum(["gate", "pause"]),
  node: z.string().min(1).max(200),
  attempt: z.number().int().min(1).optional(),
  prompt: z.string().max(10_000).default(""),
  command: z.string().max(2_000).default(""),
});

const askBody = z.object({
  question: z.string().max(QUESTION_CHARS).default(""),
  refs: z
    .array(
      z.object({
        place: z.string().min(1).max(300),
        code: z.string().max(REF_CODE_CHARS),
        note: z.string().max(REF_NOTE_CHARS).default(""),
      }),
    )
    .max(MAX_REFS)
    .default([]),
});

const taskCommentBody = z.object({ text: z.string().trim().min(1).max(10_000) });

const publishTaskBody = z.object({ to: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/) });
const approveTaskBody = z.object({ seen: z.string().min(1).max(40) }).strict();

const newTaskBody = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().max(20_000).optional(),
  priority: z.enum(["high", "normal", "low"]).optional(),
  parent: z.string().max(100).optional(),
});

const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What a person asks of a project's analyzer: an analysis of some tasks, or a change of its settings. */
const analysisBody = z.union([
  z
    .object({
      analyze: z.union([z.literal("all"), z.array(z.string().regex(TASK_KEY)).min(1).max(500)]),
    })
    .strict(),
  z.object({ settings: analyzerSettingsPatchSchema }).strict(),
]);

/** What a person changes of a project's Queue (TASK-NBWQ). */
const queueBody = z.union([
  z
    .object({
      op: z.enum(QUEUE_OPS),
      keys: z.array(z.string().regex(TASK_KEY)).min(1).max(100),
      expect: z.string().max(64).optional(),
    })
    .strict(),
  z
    .object({
      autostart: z
        .object({
          enabled: z.boolean().optional(),
          size: z.number().int().optional(),
          min: z.number().int().optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ hold_new: z.boolean() }).strict(),
  z.object({ retry: z.literal(true) }).strict(),
  z.object({ pass_limit: z.literal(true) }).strict(),
  z
    .object({
      dispatcher: z
        .object({
          enabled: z.boolean().optional(),
          n: z.number().int().optional(),
          reconsider: z.boolean().optional(),
          analyze: z.boolean().optional(),
          engine: z.enum(["claude", "codex", "opencode"]).optional(),
          model: z.string().max(200).nullable().optional(),
          effort: z
            .enum(["minimal", "low", "medium", "high", "xhigh", "max"])
            .nullable()
            .optional(),
          prompt: z.string().max(16_000).nullable().optional(),
          budget_usd: z.number().optional(),
        })
        .strict(),
    })
    .strict(),
]);

/** How long the list of a project's engines waits for the models the engines are being asked for. */
const MODELS_WAIT_MS = 1_500;

/** A pipeline's text as the window sends it: at most what an agent may propose. */
const PIPELINE_TEXT = z
  .string()
  .min(1)
  .max(256 * 1024);
const PIPELINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const pathPart = z.union([z.string().min(1).max(100), z.number().int().min(0).max(10_000)]);
const pipelineEdit = z.discriminatedUnion("op", [
  z
    .object({ op: z.literal("set"), path: z.array(pathPart).min(1).max(8), value: z.unknown() })
    .strict(),
  z
    .object({
      op: z.literal("add_step"),
      after: z.string().regex(PIPELINE_NAME),
      slug: z.string().max(63),
      // A plugin's kind carries its id: `github.pr`.
      kind: z.string().regex(/^[a-z][a-z0-9_-]{0,31}(\.[a-z][a-z0-9_-]{0,31})?$/),
    })
    .strict(),
  z.object({ op: z.literal("remove_step"), slug: z.string().regex(PIPELINE_NAME) }).strict(),
  z
    .object({
      op: z.literal("duplicate_step"),
      slug: z.string().regex(PIPELINE_NAME),
      as: z.string().max(63).optional(),
    })
    .strict(),
]);
const pipelineCheckBody = z
  .object({
    yaml: PIPELINE_TEXT,
    base: z.string().regex(PIPELINE_NAME).optional(),
    edits: z.array(pipelineEdit).max(64).optional(),
  })
  .strict();
const pipelineSaveBody = z
  .object({
    yaml: PIPELINE_TEXT,
    base_hash: z.string().max(128).optional(),
    summary: z.string().max(300).optional(),
  })
  .strict();
const proposalAcceptBody = z.object({ hash: z.string().min(1).max(128) }).strict();

/** As the terminal's form: a text keeps its line breaks and loses every other control character; a line keeps none. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters taken out
const CONTROLS_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters taken out
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const cleanText = (t: string) => t.replace(CONTROLS_BUT_NEWLINE, "");
const cleanLine = (t: string) => t.replace(CONTROLS, " ").trim();

/** What a task says is text people and agents wrote: it is redacted before it leaves the machine. */
function redactCard(slot: CardSlot, redactText: (text: string) => string): CardSlot {
  if (slot.status !== "ready") return slot;
  const c = slot.card;
  return {
    status: "ready",
    ...(slot.refreshing === true ? { refreshing: true } : {}),
    card: {
      ...c,
      title: redactText(c.title),
      ...(c.body === undefined ? {} : { body: redactText(c.body) }),
      comments: c.comments.map((m) => ({ ...m, text: redactText(m.text) })),
      subtasks: c.subtasks.map((k) => ({ ...k, title: redactText(k.title) })),
    },
  };
}

function redactTasks(load: TasksLoad, redactText: (text: string) => string): TasksLoad {
  if (load.status !== "ready") return load;
  const row = (r: TaskRow): TaskRow => ({ ...r, title: redactText(r.title) });
  return { ...load, rows: load.rows.map(row), todo: load.todo.map(row) };
}

const pairBody = z.object({ code: z.string().min(1).max(200), name: z.string().max(200) });

const commentBody = z.object({
  node: z.string().min(1).max(200),
  attempt: z.number().int().min(1),
  location: z.string().min(1).max(1_000),
  description: z.string().trim().min(1).max(10_000),
});

/** `<node>:<attempt>` of a query (`since`): a step's slug and a try, or nothing for anything else. */
function stepRefOf(text: string): { node: string; attempt: number } | undefined {
  const m = /^([A-Za-z0-9][A-Za-z0-9_-]{0,199}):([1-9][0-9]{0,5})$/.exec(text);
  return m?.[1] && m[2] ? { node: m[1], attempt: Number(m[2]) } : undefined;
}

const deleteCommentBody = z.object({
  node: z.string().min(1).max(200),
  attempt: z.number().int().min(1),
  index: z.number().int().min(0),
});

/** A decision made from a manager's card (`card:<ui.show event id>`): the node tells that manager what was done. */
const viaSchema = z.string().regex(CARD_VIA_PATTERN).optional();

/** The commit the person was shown at a gate (the head of its pull request); an approval records it. */
const headSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
  .optional();

const checkBody = z.object({
  ref: refSchema,
  decision: z.enum(["approve", "reject", "resume"]),
  reason: z.string().trim().max(10_000).optional(),
  comments: z.enum(["carry", "drop"]).optional(),
  via: viaSchema,
  head: headSchema,
  outdated_reason: z.string().trim().max(2_000).optional(),
});

const decideBody = z.object({ flow: z.number().int().min(1), via: viaSchema, head: headSchema });

/** A person's answer to a question a step asks: the limits are the engine's (`QUESTION_LIMITS`), which refuses more. */
const answerCheckBody = z.object({
  node: z.string().min(1).max(200).optional(),
  question: z.string().min(1).max(200),
  reply: z.string().max(QUESTION_LIMITS.reply).optional(),
  answers: z
    .array(
      z.object({
        question: z.string().min(1).max(20),
        option: z.string().min(1).max(40).optional(),
        other: z.string().max(QUESTION_LIMITS.other).optional(),
      }),
    )
    .max(QUESTION_LIMITS.questions),
});

const answerBody = z.object({ flow: z.number().int().min(1) });

/** The acceptance of a state changed outside kodel: the `flow` of its look, and what the person changed. */
const ackBody = z.object({
  flow: z.number().int().min(1),
  note: z.string().trim().max(1_000).optional(),
});

/** The person's decision on the change of a run's pipeline they were shown (`GET …/pipeline-change`). */
const pipelineChangeAcceptBody = z.object({
  source: z.enum(["proposal", "file"]),
  hash: z.string().min(1).max(200),
  standing: z.string().min(1).max(2_000),
  file_hash: z.string().min(1).max(200).optional(),
});
const pipelineChangeDiscardBody = z.object({
  source: z.enum(["proposal", "file"]),
  hash: z.string().min(1).max(200),
});

/** Longer than a cancel takes, so that the length is refused with `checkReason`'s own words. */
const cancelCheckBody = z.object({ reason: z.string().max(20_000) });
/** The check to override, or the pause whose failed check it is (the window knows the pause, not the check). */
const overrideCheckBody = z
  .object({
    check: z.string().min(1).max(300).optional(),
    pause: z.string().min(1).max(200).optional(),
  })
  .refine((b) => (b.check === undefined) !== (b.pause === undefined));
const overrideBody = z.object({ flow: z.number().int(), reason: z.string().max(20_000) });
/** The step to skip, or the pause whose step it is (the window knows the pause, not the step it names). */
const skipCheckBody = z
  .object({
    node: z.string().min(1).max(200).optional(),
    pause: z.string().min(1).max(200).optional(),
    /** A mark to skip `node` on its next entry (step 6), not a skip at a pause. */
    mark: z.literal(true).optional(),
  })
  .refine(
    (b) =>
      (b.node === undefined) !== (b.pause === undefined) &&
      (b.mark !== true || b.node !== undefined),
  );
/** The skip (or the mark) a check named with the person's reason, or a mark lifted. */
const skipBody = z.union([
  z.object({ flow: z.number().int(), reason: z.string().max(20_000) }),
  z.object({ node: z.string().min(1).max(200), clear: z.literal(true) }),
]);

/** How long the cancel check waits for the tracker to say whether the run's task is closed (F21). */
export const CANCEL_TASK_READ_MS = 2_000;

/** How long a checked cancel may wait for its second tap. */
const CANCEL_FLOW_MS = 10 * 60_000;
/** Without `flow` it asks; with the `flow` of that answer it does it. */
const startBody = z.object({
  pipeline: z.string().min(1).max(200).optional(),
  engine: z.string().min(1).max(100).optional(),
  flow: z.number().int().min(1).optional(),
});
const stopBody = z.object({ flow: z.number().int().min(1).optional() });
/** An intervention asked for (TASK-S8RK): what the agent is to do outside its step, or the end of the open one. */
const interveneBody = z
  .object({
    flow: z.number().int().min(1).optional(),
    node: z.string().min(1).max(200).optional(),
    reason: z.string().max(MAX_INTERVENTION_REASON).optional(),
    end: z.literal(true).optional(),
  })
  .strict();

/** What a person asks to run again at a gate (TASK-S8RK, step 3): checks by id, command steps by slug. */
const rerunCheckBody = z.object({
  node: z.string().trim().min(1).max(200).optional(),
  items: z
    .array(
      z
        .object({
          node: z.string().trim().min(1).max(200),
          check_id: z.string().trim().min(1).max(300).optional(),
        })
        .strict(),
    )
    .min(1)
    .max(64),
});
const rerunBody = z.object({ flow: z.number().int().min(1) });

/** What a person asks to run again at a gate. */
export interface RerunAsk {
  node?: string;
  items: { node: string; check_id?: string }[];
}
/** A link of a run or a session to a task (TS5): an existing key, or a task made from the draft the person edited. */
const linkBody = z.union([
  z.object({ key: z.string().trim().min(1).max(300) }).strict(),
  z.object({ create: newTaskBody.omit({ parent: true }) }).strict(),
]);
const managerRefs = z
  .array(z.object({ project: z.string().min(1).max(100), task: z.string().min(1).max(100) }))
  .max(20)
  .optional();
/** The ids of files uploaded for a message (`docs/attachments.md`): at most five, each an id the node made. */
const attachmentIds = z
  .array(z.string().regex(/^[0-9a-f]{32}$/))
  .max(5)
  .optional();
/** The id of a draft the window made for the first message of a new session, and the files uploaded to it. */
const draftId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .optional();
const managerStartBody = z.object({
  text: z.string().max(AGENT_TEXT_LIMIT * 4),
  refs: managerRefs,
  engine: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(128).optional(),
  effort: effortSchema.optional(),
  draft: draftId,
  attachments: attachmentIds,
});
const managerSendBody = z.object({
  text: z.string().max(AGENT_TEXT_LIMIT * 4),
  refs: managerRefs,
  attachments: attachmentIds,
});
/** A shell to open: the size of the window's terminal, which its first resize sets again anyway. */
const openTerminalBody = z
  .object({
    cols: z.number().int().min(1).max(4096).optional(),
    rows: z.number().int().min(1).max(4096).optional(),
  })
  .strict();

const startWorkerBody = z.object({
  text: z.string().max(AGENT_TEXT_LIMIT),
  task: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
    .optional(),
  engine: z.string().min(1).max(100).optional(),
  branch: z.enum(["same", "own"]).optional(),
  flow: z.number().int().min(1).optional(),
  request_id: z.string().min(1).max(64).optional(),
  draft: draftId,
  attachments: attachmentIds,
});
/** The text goes to the engine as the person wrote it; the stream shows it only through the holder's release. */
const agentSendBody = z.object({ text: z.string().max(AGENT_TEXT_LIMIT) });
const workerSendBody = z.object({
  text: z.string().max(AGENT_TEXT_LIMIT),
  attachments: attachmentIds,
});
const modelBody = z.object({ model: z.string().regex(MODEL_NAME) }).strict();
/** The person's settings of the node's manager conversations: a key left out stays as it is. */
const managerSettingsBody = z
  .object({
    instructions: z
      .string()
      .refine((text) => Buffer.byteLength(text) <= MANAGER_INSTRUCTIONS_BYTES)
      .optional(),
    idle_stop_s: z
      .number()
      .int()
      .min(MANAGER_IDLE_STOP_S.min)
      .max(MANAGER_IDLE_STOP_S.max)
      .nullable()
      .optional(),
    wake: z.boolean().optional(),
  })
  .strict();
/** The options of a manager's conversation from its next turn on: one of them or both. */
const managerOptionsBody = z
  .object({ model: z.string().regex(MODEL_NAME).optional(), effort: effortSchema.optional() })
  .strict()
  .refine((body) => body.model !== undefined || body.effort !== undefined);

const folderBody = z.object({ path: z.string() }).strict();
const cloneBody = z
  .object({
    url: z.string(),
    path: z.string(),
    name: z.string().optional(),
    token: z.string().optional(),
    token_env: z.string().optional(),
    github: z.boolean().optional(),
  })
  .strict();
const mcpSwitchBody = z.object({ enabled: z.boolean() }).strict();
const mcpRights = z.union([
  z.literal("all"),
  z
    .array(z.string().max(80).refine(isRightName, "not a group of MCP access"))
    .max(64)
    .transform((list) => [...new Set(list)]),
]);
const mcpProjects = z.union([
  z.literal("all"),
  z
    .array(z.string().regex(PROJECT_ID_PATTERN))
    .max(500)
    .transform((list) => [...new Set(list)]),
]);
const mcpTokenBody = z
  .object({ name: z.string().trim().min(1).max(80), rights: mcpRights, projects: mcpProjects })
  .strict();
const mcpTokenChange = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    rights: mcpRights.optional(),
    projects: mcpProjects.optional(),
  })
  .strict();
const selfUpdateBody = z.object({ version: z.string().max(64) }).strict();
const emptyBody = z.object({}).strict();
const addBody = z.object({ path: z.string(), id: z.string().optional() }).strict();
const autostartBody = z.object({ paused: z.boolean() }).strict();
const policy = z.enum(["off", "person", "agent"]);
const addPluginBody = z
  .object({
    git: z
      .object({
        url: z.string().min(1).max(2_000),
        ref: z.string().min(1).max(200).optional(),
        path: z.string().min(1).max(500).optional(),
      })
      .strict()
      .optional(),
    folder: z.string().min(1).max(2_000).optional(),
    prefix: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,31}$/)
      .optional(),
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .optional(),
    options: z.record(z.unknown()).optional(),
    create: policy.optional(),
    transition: policy.optional(),
    select: z.record(z.unknown()).optional(),
  })
  .strict();
/** The source a question of a form is about: one of the project's, or the bundled one it is adding (TASK-NXKZ). */
const queryTarget = {
  source: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
  draft: z
    .object({
      kind: z.string().regex(/^plugin:[a-z][a-z0-9-]{1,30}$/),
      from: z.string().min(1).max(2_000),
      options: z.record(z.unknown()).optional(),
    })
    .strict()
    .optional(),
};
const oneTarget = (b: { source?: string; draft?: unknown }) =>
  (b.source === undefined) !== (b.draft === undefined);
const queryFieldsBody = z.object(queryTarget).strict().refine(oneTarget);
const queryValuesBody = z
  .object({ ...queryTarget, field: z.string().min(1).max(100), q: z.string().max(100).optional() })
  .strict()
  .refine(oneTarget);
const queryCountBody = z
  .object({ ...queryTarget, where: z.array(z.unknown()).max(20) })
  .strict()
  .refine(oneTarget);
/** The selection as the form saves it; the settings check its shape and limits when it is written. */
const selectionBody = z
  .object({
    where: z.array(z.record(z.unknown())).max(20).optional(),
    order: z.array(z.record(z.unknown())).max(5).optional(),
  })
  .strict();
const updatePluginBody = z.object({ ref: z.string().min(1).max(200).optional() }).strict();
/** A permission key of a plugin (`grants.ts`): what the person turns off or allows. */
const permissionKey = z.string().min(1).max(600);
/** The person's update of a plugin to the version the node offers (part 4 of the plugin api). */
const updateToBody = z
  .object({
    version: z.string().min(1).max(64),
    /** The commit the person was shown: required, so a newer commit of the same version is never taken unseen. */
    commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
    allow: z.array(permissionKey).max(512),
  })
  .strict();
/** Which permissions of a plugin are off now (part 4 of the plugin api). */
const permissionsBody = z.object({ off: z.array(permissionKey).max(512) }).strict();
const optionsBody = z.object({ options: z.record(z.unknown()) }).strict();
/** A secret of a project (TASK-PSBC): a new value, or what is known about it; the value is never sent back. */
const secretBody = z
  .object({
    name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/),
    value: z.string().min(1).max(16_384).optional(),
    from: z.literal("github").optional(),
    expires_at: z.number().int().positive().nullable().optional(),
    agents: z.boolean().optional(),
  })
  .strict();
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** A secret field of a plugin (docs/plans/plugin_api_design.md, section 5): its value is never sent back. */
const pluginSecretBody = z
  .object({
    field: z.string().regex(AUTH_NAME),
    value: z.string().min(1).max(16_384),
  })
  .strict();
/** The person's own OAuth app for a sign-in of a plugin; `null` takes a key away. */
const signInClientBody = z
  .object({
    client_id: z.string().min(1).max(4096).nullable().optional(),
    client_secret: z.string().min(1).max(4096).nullable().optional(),
  })
  .strict();
const hash64 = z.string().regex(/^[0-9a-f]{64}$/);
const trustBody = z
  .object({
    hashes: z.object({ tree: hash64, manifest: hash64, config: hash64 }).strict(),
    /** the permissions the person turns off as they trust it. */
    off: z.array(z.string().min(1).max(600)).max(512).optional(),
  })
  .strict();
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
/** A repository the person adds to a project (TASK-WS); the catalog checks the name and the URL again. */
const repositoryBody = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
    clone_url: z.string().min(1).max(2048),
    default_branch: z.string().min(1).max(200),
    lazy: z.boolean().optional(),
    add: z.enum(["ask", "agent"]).optional(),
  })
  .strict();
/** How a repository of the catalog comes into a workspace, as the window changes it. */
const repositoryChangeBody = z
  .object({ lazy: z.boolean().optional(), add: z.enum(["ask", "agent"]).optional() })
  .strict();
/** A catalog entry as the window sends it; the store checks it whole (`catalogEntrySchema`). */
const connectorProbeBody = z.object({ project: z.string().min(1).max(64).optional() }).strict();

const registrySignInBody = z
  .object({
    host: z.string().min(1).max(260),
    username: z.string().min(1).max(256),
    password: z
      .string()
      .min(1)
      .max(16 * 1024),
  })
  .strict();
const setupBody = z.object({ setup: z.record(z.unknown()) }).strict();
const engineSignInBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("device") }).strict(),
  z.object({ method: z.literal("token"), token: z.string().min(1).max(8192) }).strict(),
  z
    .object({
      method: z.literal("key"),
      provider: z.string().min(1).max(64),
      key: z.string().min(1).max(8192),
    })
    .strict(),
]);
const connectorApproveBody = z
  .object({ config: hash64, tools_hash: hash64, project: z.string().min(1).max(64).optional() })
  .strict();
const connectorGrantBody = z
  .object({
    tools: z
      .array(z.string().regex(/^[A-Za-z0-9_.*-]{1,128}$/))
      .max(64)
      .optional(),
  })
  .strict();
const feedbackBody = z
  .object({
    type: z.enum(FEEDBACK_TYPES),
    message: z.string().trim().min(1).max(FEEDBACK_MESSAGE_MAX),
    draft: z.string().regex(FEEDBACK_DRAFT_ID_PATTERN).optional(),
  })
  .strict();
const feedbackReplyBody = z
  .object({ text: z.string().trim().min(1).max(FEEDBACK_MESSAGE_MAX) })
  .strict();
const devPluginCreateBody = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    description: z.string().min(1).max(200).optional(),
  })
  .strict();
const devPluginAcceptBody = z
  .object({
    shown: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
    note: z.string().min(1).max(500).optional(),
  })
  .strict();
const devPluginRestoreBody = z.object({ version: z.number().int().min(1).max(999_999) }).strict();
const devSessionStartBody = z
  .object({
    text: z
      .string()
      .min(1)
      .max(AGENT_TEXT_LIMIT * 4),
  })
  .strict();
const voiceDefaultBody = z.object({ default: z.string().max(64).nullable() }).strict();
const voiceProviderBody = z
  .object({
    enabled: z.boolean().optional(),
    model: z.string().min(1).max(100).optional(),
    voice: z.string().min(1).max(100).optional(),
    language: z.string().max(3).nullable().optional(),
    limit: z.number().positive().max(1000).nullable().optional(),
    mic: z.enum(["near", "far"]).optional(),
    patience: z.enum(["eager", "normal", "patient"]).optional(),
    record: z.boolean().optional(),
    key: z.string().max(4096).optional(),
  })
  .strict();
const voiceSampleBody = z
  .object({ voice: z.string().min(1).max(100), key: z.string().max(4096).optional() })
  .strict();
const voiceModelsBody = z.object({ key: z.string().max(4096).optional() }).strict();
const VOICE_PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
// What a call may set of dictation: never a program of its own (`docs/voice.md`); only a preset of kodel's list.
const dictationBody = z
  .object({
    engine: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .nullable()
      .optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .nullable()
      .optional(),
    model: z.string().min(1).max(100).nullable().optional(),
    max_seconds: z.number().int().min(5).max(300).optional(),
    local: z
      .object({
        preset: z.string().min(1).max(64),
        model_path: z.string().min(1).max(4096).optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
const dictationStartBody = z
  .object({
    language: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .optional(),
  })
  .strict();
const dictationCheckBody = z
  .object({
    engine: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .optional(),
  })
  .strict();
const dictationAudioBody = z.object({ pcm: z.string().max(60_000) }).strict();
const DICTATION_ID = /^[0-9a-f]{24}$/;

const nodeSecretBody = z
  .object({
    name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/),
    value: z.string().min(1).max(16_384),
    expires_at: z.number().int().positive().nullable().optional(),
  })
  .strict();
const SOURCE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** A person's change of the policies of a task source; the autostart is checked by the node (`task-autostart.ts`). */
const policyBody = z
  .object({
    create: policy.optional(),
    transition: policy.optional(),
    autostart: z.unknown().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined));
/** The task sources of a project, a list; the admin checks each source as the tracker reads it. */
const taskSourcesBody = z
  .object({ sources: z.array(z.record(z.unknown())).min(1).max(16) })
  .strict();

/** The `serve.start` rules of a project, or `null` for none; the admin checks each rule. */
const serveStartBody = z
  .object({
    start: z.array(z.record(z.unknown())).max(64).nullable(),
    base: z.string().max(128).optional(),
  })
  .strict();

/** The names of a place's address: a plugin's id, a place, an entry's name; never a path. */
const placeParams = (p: Record<string, string | undefined>): boolean =>
  /^[a-z][a-z0-9-]{1,30}$/.test(p.plugin ?? "") &&
  /^(step_cards|run_sections|panels)$/.test(p.place ?? "") &&
  /^[a-z](?:[a-z0-9]|_(?!_)){0,31}$/.test(p.name ?? "");

/** A page's call: a tool of its plugin, its arguments (at most 64 KB), the frame and the step it shows. */
const placeCallBody = z
  .object({
    tool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    args: z.record(z.unknown()).refine((a) => JSON.stringify(a).length <= 64 * 1024),
    frame: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    step: z.string().max(128).optional(),
  })
  .strict();

// ── helpers ─────────────────────────────────────────────────────────────────

/** The page may load only what this server serves, and nothing may frame it. */
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src blob:; connect-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  // The microphone is the page's own, for the voice of a manager (`docs/voice.md`); no frame of another site gets it.
  "permissions-policy": "camera=(), microphone=(self), geolocation=()",
};

/** Every answer names the version of the API it speaks. */
export const API_VERSION: Record<string, string> = { [NODE_API_HEADER]: NODE_API_VERSION };

function respond(status: number, type: string, body: string, extra: Record<string, string> = {}) {
  return {
    status,
    headers: { ...SECURITY_HEADERS, ...API_VERSION, "content-type": type, ...extra },
    body,
  };
}

const json = (status: number, value: unknown, extra: Record<string, string> = {}): WebResponse =>
  respond(status, "application/json; charset=utf-8", JSON.stringify(value), {
    "cache-control": "no-store",
    ...extra,
  });

const fail = (status: number, code: string, message: string) =>
  json(status, { ok: false, code, message });

/**
 * The node's readiness: whole, or a part at a time so that the window shows each group as it comes in
 * (`?part=machine`: the machine and the engines, with the ids of the projects; `?project=<id>`: one project's group).
 */
async function readinessAnswer(
  readiness: HandlerOptions["readiness"],
  query: URLSearchParams,
): Promise<WebResponse> {
  if (readiness === undefined)
    return fail(404, "not_found", "This node does not check its readiness.");
  const project = query.get("project");
  if (query.get("part") === "machine" && readiness.machine) {
    return json(200, { ok: true, machine: await readiness.machine() });
  }
  if (project !== null && readiness.project) {
    const group = await readiness.project(project);
    return group === undefined
      ? fail(404, "project_not_found", "This node does not serve that project.")
      : json(200, { ok: true, group });
  }
  return json(200, { ok: true, readiness: await readiness.check() });
}

/** The value of `Authorization: Bearer <value>`, or nothing. */
export function bearerOf(header: string | undefined): string | undefined {
  return /^Bearer\s+(\S+)\s*$/i.exec(header ?? "")?.[1];
}

export function cookieOf(header: string | undefined): string | undefined {
  return cookiesNamed(header)[0];
}

/**
 * Every value of the device cookie a request carries, the first few: a page of the same host (a forwarded port of the
 * pool shares the node's host) may set one of its own beside the node's, and must not log the person out by it.
 */
export function cookiesNamed(header: string | undefined, name = COOKIE, most = 4): string[] {
  if (header === undefined) return [];
  const found: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) found.push(part.slice(eq + 1).trim());
    if (found.length >= most) break;
  }
  return found;
}

/** The device of the first value of the device cookie that is one; none for none. */
export async function deviceOfCookies(
  devices: Pick<DeviceStore, "verify">,
  header: string | undefined,
): Promise<Device | undefined> {
  for (const value of cookiesNamed(header)) {
    const device = await devices.verify(value).catch(() => undefined);
    if (device !== undefined) return device;
  }
  return undefined;
}

function parse<T>(schema: z.ZodType<T>, body: string | undefined): T | undefined {
  try {
    const found = schema.safeParse(JSON.parse(body ?? ""));
    return found.success ? found.data : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a JSON text names one key twice in one object, which `JSON.parse` takes silently (the last one wins). */
export function repeatsAKey(text: string): boolean {
  const keys: (Set<string> | undefined)[] = [];
  let atKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const seen = keys.at(-1);
      if (atKey && seen !== undefined) {
        let key: string;
        try {
          key = JSON.parse(text.slice(i, end + 1)) as string;
        } catch {
          return true;
        }
        if (seen.has(key)) return true;
        seen.add(key);
        atKey = false;
      }
      i = end;
    } else if (c === "{") {
      keys.push(new Set());
      atKey = true;
    } else if (c === "[") {
      keys.push(undefined);
      atKey = false;
    } else if (c === "}" || c === "]") {
      keys.pop();
    } else if (c === ",") {
      atKey = keys.at(-1) !== undefined;
    }
  }
  return false;
}

/** A body of a person's command: also refused when it names a key twice, so what is read is what was sent. */
function parseStrict<T>(schema: z.ZodType<T>, body: string | undefined): T | undefined {
  const found = parse(schema, body);
  return found === undefined || repeatsAKey(body ?? "") ? undefined : found;
}

/** Why a body is refused, as its schema says it: for a form whose fields a person fills. */
function schemaWords(schema: z.ZodTypeAny, body: string | undefined): string {
  let value: unknown;
  try {
    value = JSON.parse(body ?? "");
  } catch {
    return "The request is not JSON.";
  }
  const read = schema.safeParse(value);
  const issue = read.success ? undefined : read.error.issues[0];
  if (issue === undefined) return "The request repeats a key.";
  const where = issue.path.filter((part) => part !== "spec").join(".");
  return redactText(`${where === "" ? "" : `${where}: `}${issue.message}`);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A diff ready to draw: rows, colours and the place a comment on each row lands. The working tree is
 * not history and has not been through `redact`; what leaves the machine does go through it.
 */
export function diffRows(
  path: string,
  state: DiffState,
  redact: (text: string) => string = (t) => redactText(t),
): WebDiff {
  if (state.kind !== "text") return state;
  const language = languageOf(path);
  const rows = parseDiff(redact(state.text)).map((row): WebDiffRow => {
    const code = row.kind === "add" || row.kind === "del" || row.kind === "ctx";
    return {
      kind: row.kind,
      ...(row.old === undefined ? {} : { old: row.old }),
      ...(row.new === undefined ? {} : { new: row.new }),
      segs: code
        ? highlight(row.text, language).map((s) =>
            s.type === undefined ? { text: s.text } : { text: s.text, type: s.type },
          )
        : [{ text: row.text }],
      ...(code ? { place: placeOf(path, row) } : {}),
    };
  });
  return { kind: "rows", rows, truncated: state.truncated };
}

/** Whether a page at `origin` is this server's own: the address it was opened at, or the public one. */
export function sameSite(origin: string, host: string | undefined, publicUrl?: URL): boolean {
  let from: string;
  try {
    from = new URL(origin).host;
  } catch {
    return false;
  }
  if (publicUrl !== undefined && from === publicUrl.host) return true;
  return host !== undefined && from === host;
}

/** Every string of a JSON-like value through `redact`; keys and other values as they are. */
export function redactAll<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactAll(v, redact)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactAll(v, redact)] as const),
    ) as T;
  }
  return value;
}

/** A reason of a project's state as the pages get it: fixed words from the node, redacted all the same. */
export function projectViews(source: NodeWebSource) {
  return source.projects().map((p) => {
    const own = source.project(p.id)?.redact;
    const clean = (text: string) => redactText(own ? own(text) : text);
    return {
      id: p.id,
      ...(p.uuid === undefined ? {} : { uuid: p.uuid }),
      ...(p.repositories === undefined ? {} : { repositories: p.repositories }),
      state: p.state,
      ...(p.reason === undefined ? {} : { reason: clean(p.reason) }),
      ...(p.autostart === undefined
        ? {}
        : {
            autostart: {
              ...p.autostart,
              ...(p.autostart.why === undefined ? {} : { why: clean(p.autostart.why) }),
            },
          }),
      ...(p.serving_since === undefined ? {} : { serving_since: p.serving_since }),
      ...(p.counts === undefined ? {} : { counts: p.counts }),
    };
  });
}

// ── one project's routes ────────────────────────────────────────────────────

type ProjectRoute = (
  key: RouteKey,
  request: WebRequest,
  device: Device,
  params: Record<string, string>,
) => Promise<WebResponse>;

/** The answer of a route of attached files: the codes a client tells apart. */
/**
 * A picture of a chat as the window shows it: the bytes of the node's original, an image by its bytes and its record.
 * The answer cannot be run as a page (`nosniff`, a policy that allows nothing) and is the device's only.
 */
/** `filename*` of a `content-disposition`: the name as RFC 5987 spells it, so no quote or byte of it is read as syntax. */
const dispositionName = (name: string): string =>
  `UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

function contentAnswer(
  done:
    | { ok: true; mime: string; name: string; bytes: Buffer }
    | { ok: false; code: string; reason: string },
  redact: (text: string) => string,
): WebResponse {
  if (!done.ok) return attachAnswer(done, redact);
  const image = done.mime.startsWith("image/");
  return {
    status: 200,
    headers: {
      "content-type": done.mime,
      // a file that is not a picture is only ever saved, never shown by the browser at the node's address
      "content-disposition": `${image ? "inline" : "attachment"}; filename*=${dispositionName(redact(done.name))}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=3600",
    },
    body: new Uint8Array(done.bytes),
  };
}

function attachAnswer(
  done: { ok: true; [key: string]: unknown } | { ok: false; code: string; reason: string },
  redact: (text: string) => string,
): WebResponse {
  if (done.ok) {
    // A name is the person's text: what the window is given has been through the redaction, like an error's.
    const named = (value: unknown): unknown =>
      typeof value === "object" &&
      value !== null &&
      typeof (value as { name?: unknown }).name === "string"
        ? { ...value, name: redact((value as { name: string }).name) }
        : value;
    const { attachment, attachments, ...rest } = done;
    return json(200, {
      ...rest,
      ...(attachment === undefined ? {} : { attachment: named(attachment) }),
      ...(Array.isArray(attachments) ? { attachments: attachments.map(named) } : {}),
    });
  }
  const status =
    done.code === "too_large"
      ? 413
      : done.code === "not_found"
        ? 404
        : done.code === "bad_name" || done.code === "aborted"
          ? 400
          : 409;
  return fail(status, done.code, redact(done.reason));
}

/**
 * The routes of one project, with the state a two-step action keeps (a check, then its decision): each
 * project has its own, so a flow of one project never decides in another.
 */
function projectRoutes(
  api: WebApi,
  redact: (text: string) => string,
  audit: (line: string) => void,
  clock: () => number,
  id: string,
  noteCard?: (note: CardNote) => Promise<unknown>,
  /** The node's managers: the models each engine listed to them (`GET …/engines`). */
  managers?: () => ManagerService | undefined,
  /** Where a forwarded port opens for the browser or client that asks (TASK-TH8Q). */
  placeFor?: (request: WebRequest, purpose: "link" | "share") => ForwardPlacer | undefined,
  /** Which automation created a task (`docs/automations.md`). */
  creatorOf?: (task: string) => TaskAutomation | undefined,
): ProjectRoute {
  /** The checks a device asked for, by flow: a decision writes only what was checked. */
  const flows = new Map<
    number,
    { device: string; runId: string; request: DecisionRequest; at: number; via?: string }
  >();
  /** The answers a device checked, by flow: only what was checked is sent, and only by that device. */
  const answerFlows = new Map<
    number,
    { device: string; runId: string; request: AnswerRequest; at: number }
  >();
  /** The looks at a state changed outside kodel, by flow: only the device that looked accepts it. */
  const ackFlows = new Map<number, { device: string; runId: string; at: number; seen: string }>();
  /** The cancels a device asked for, by flow: only the second request of the same device cancels. */
  const cancelFlows = new Map<
    number,
    { device: string; runId: string; reason: string; at: number }
  >();
  /** What a device was asked to confirm for a start or a stop: only that is done at its second call. */
  type Action =
    | {
        kind: "start";
        device: string;
        key: string;
        warnings: ForcedWarning[];
        /** The engines the person was offered; a start names one of them or none. */
        engines?: string[];
        at: number;
      }
    | { kind: "stop"; device: string; runId: string; at: number }
    | { kind: "restart"; device: string; runId: string; at: number }
    | { kind: "run_stop"; device: string; runId: string; at: number }
    | { kind: "rerun"; device: string; runId: string; ask: RerunAsk & { node: string }; at: number }
    | { kind: "run_skip"; device: string; runId: string; node: string; at: number }
    | { kind: "run_skip_mark"; device: string; runId: string; node: string; at: number }
    | {
        kind: "run_override";
        device: string;
        runId: string;
        check: string;
        /** Where the run waited and for which attempt, as the person was shown it. */
        pin: OverridePin;
        at: number;
      }
    | {
        kind: "run_intervene";
        device: string;
        runId: string;
        at: number;
        ask: { node?: string; reason: string } | { node?: string; end: true };
      }
    | {
        /** The settings of a session started by hand that the person was shown: only that very block is started. */
        kind: "worker";
        device: string;
        hash: string;
        fingerprint: string;
        at: number;
      };
  const actions = new Map<number, Action>();
  /** The starts of sessions by hand that a `request_id` names, for ten minutes: a repeat gets the same answer. */
  const requested = new Map<
    string,
    { hash: string; at: number; answer: Promise<{ response: WebResponse; started: boolean }> }
  >();
  let nextFlow = 1;
  const remember = (flow: number, action: Action) => {
    actions.set(flow, action);
    for (const [k, a] of actions) if (clock() - a.at > 30 * 60_000) actions.delete(k);
  };
  /** The words of an answer come from tasks and runs: they leave the machine redacted. */
  const redactStart = (r: ManualStartResult): ManualStartResult =>
    r.status === "started"
      ? r
      : {
          ...r,
          reason: redact(r.reason),
          ...(r.hint === undefined ? {} : { hint: redact(r.hint) }),
          ...(r.warnings === undefined
            ? {}
            : { warnings: r.warnings.map((w) => ({ ...w, reason: redact(w.reason) })) }),
        };
  const redactStop = (r: ManualStopResult): ManualStopResult =>
    r.status === "stopped" ? { ...r, note: redact(r.note) } : { ...r, reason: redact(r.reason) };
  const redactRestart = (r: ManualRestartResult): ManualRestartResult =>
    r.status === "restarted" ? r : { ...r, reason: redact(r.reason) };

  const startWorker = async (request: WebRequest, device: Device): Promise<WebResponse> => {
    const workers = api.workers;
    if (!workers) return fail(403, "read_only", "Sessions cannot be started here.");
    const body = parse(startWorkerBody, request.body);
    if (!body) {
      return fail(
        400,
        "bad_request",
        `The request is not understood (the message is at most ${AGENT_TEXT_LIMIT} characters).`,
      );
    }
    if (body.text.trim() === "") return fail(400, "bad_request", "The message is empty.");
    const ids = body.attachments ?? [];
    if (ids.length > 0 && body.draft === undefined) {
      return fail(400, "bad_request", "Files of a first message come with their draft.");
    }
    const input = {
      text: body.text,
      ...(body.task === undefined ? {} : { task: body.task }),
      ...(body.engine === undefined ? {} : { engine: body.engine }),
      branch: body.branch ?? ("own" as const),
      ...(body.draft === undefined || ids.length === 0
        ? {}
        : { files: { project: id, draft: body.draft, ids } }),
    };
    // What was asked for, without the `flow` that confirms it and the id that repeats it.
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          input.text,
          input.task ?? null,
          input.engine ?? null,
          input.branch,
          body.draft ?? null,
          ids,
        ]),
      )
      .digest("hex");
    const stale = () =>
      fail(409, "flow_stale", "Nothing was asked for this start, or it is too old; look again.");

    const attempt = async (): Promise<{ response: WebResponse; started: boolean }> => {
      const checked = await workers.check(input);
      if (!checked.ok) {
        const status =
          checked.code === "bad_request" ? 400 : checked.code === "not_found" ? 404 : 409;
        return { response: fail(status, checked.code, redact(checked.message)), started: false };
      }
      const confirm = (): { response: WebResponse; started: boolean } => {
        const flow = nextFlow++;
        remember(flow, {
          kind: "worker",
          device: device.id,
          hash,
          fingerprint: checked.fingerprint,
          at: clock(),
        });
        return {
          response: json(200, {
            ok: true,
            step: "confirm",
            flow,
            diffs: redactAll(checked.diffs, redact),
          }),
          started: false,
        };
      };
      if (body.flow !== undefined) {
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (
          asked?.kind !== "worker" ||
          asked.device !== device.id ||
          asked.hash !== hash ||
          clock() - asked.at > 30 * 60_000
        ) {
          return { response: stale(), started: false };
        }
        // The settings changed since they were shown: what was shown is not what would start.
        if (asked.fingerprint !== checked.fingerprint) return confirm();
      } else if (checked.diffs.length > 0) {
        return confirm();
      }
      const result = await workers.start(input, checked);
      if (!result.ok) {
        audit(`device ${device.id} tried to start a session by hand: refused (${result.code})`);
        const status = result.code === "not_found" ? 404 : 409;
        return { response: fail(status, result.code, redact(result.message)), started: false };
      }
      // The words stay out of the log: who, which session, for which task, and how long.
      audit(
        `device ${device.id} started the session ${result.worker.name}${input.task === undefined ? "" : ` for task ${input.task}`} (${input.text.length} characters${ids.length === 0 ? "" : `, ${ids.length} files`})`,
      );
      return {
        response: json(200, { ok: true, worker: redactAll(result.worker, redact) }),
        started: true,
      };
    };

    if (body.request_id === undefined) return (await attempt()).response;
    const key = `${device.id}\u0000${body.request_id}`;
    const now = clock();
    for (const [k, v] of requested) if (now - v.at > 10 * 60_000) requested.delete(k);
    const prior = requested.get(key);
    if (prior !== undefined) {
      if (prior.hash !== hash) {
        return fail(409, "request_id_reused", "This request id was used with another request.");
      }
      return (await prior.answer).response;
    }
    // Registered before anything is awaited: a repeat that comes while the start goes joins it.
    const answer = attempt();
    requested.set(key, { hash, at: now, answer });
    try {
      const done = await answer;
      // A confirmation and a failed start do not take the id: the person may ask again.
      if (!done.started) requested.delete(key);
      return done.response;
    } catch (error) {
      requested.delete(key);
      throw error;
    }
  };

  // A project's server always reads tasks; only a partial API (a test's) has no reader.
  const noTasks = () => fail(404, "not_found", "This server reads no tasks.");
  const noPipelines = () => fail(404, "not_found", "This server reads no pipelines.");

  /** The door a person's action came through, for the history that keeps it. */
  const doorOf = (device: Device): WebVia => (isLocal(device) ? "local" : "web");

  /**
   * A link to a task (TS5): to the key the person gave, or to a task made first from the draft they edited (in the
   * project's `default_create` source). A task made and then refused for the link stays, and the answer names it.
   */
  const linked = async (
    request: WebRequest,
    device: Device,
    what: string,
    link: (key: string) => Promise<RunLinkView>,
  ) => {
    const body = parse(linkBody, request.body);
    if (!body) return fail(400, "bad_request", "The link is not understood.");
    let key: string;
    let made = false;
    if ("key" in body) {
      key = cleanLine(body.key);
      if (key === "") return fail(400, "bad_request", "Which task?");
    } else {
      if (!api.tasks || !api.task) return noTasks();
      if (!api.createTask) return fail(403, "read_only", "Tasks cannot be created here.");
      const title = cleanLine(body.create.title);
      const text = body.create.body === undefined ? "" : cleanText(body.create.body).trim();
      if (title === "") return fail(400, "bad_request", "A task needs a title.");
      key = (
        await api.createTask({
          title,
          ...(text === "" ? {} : { body: text }),
          ...(body.create.priority === undefined ? {} : { priority: body.create.priority }),
        })
      ).key;
      made = true;
      audit(`${whoOf(device)} created task ${key}`);
    }
    const result = await link(key);
    audit(
      result.status === "refused"
        ? `${whoOf(device)} tried to link ${what} to task ${key}: refused (${result.code})`
        : `${whoOf(device)} linked ${what} to task ${result.key}`,
    );
    const shown: RunLinkView =
      result.status === "refused"
        ? { ...result, reason: redact(result.reason) }
        : {
            ...result,
            key: redact(result.key),
            ...(result.warning === undefined ? {} : { warning: redact(result.warning) }),
          };
    return json(200, { ok: true, result: shown, ...(made ? { created: redact(key) } : {}) });
  };

  const startTask = async (request: WebRequest, device: Device, key: string) => {
    const start = api.startTask;
    if (!start) return fail(403, "read_only", "Tasks cannot be started here.");
    const body = parse(startBody, request.body);
    if (!body) return fail(400, "bad_request", "The request is not understood.");
    try {
      if (body.flow === undefined) {
        const checked = await start.check(key, doorOf(device));
        if (!checked.ok) {
          return json(200, { ok: true, step: "done", result: redactStart(checked.result) });
        }
        const flow = nextFlow++;
        const warnings = checked.warnings.map((w) => w.why);
        remember(flow, {
          kind: "start",
          device: device.id,
          key,
          warnings,
          ...(checked.engines === undefined ? {} : { engines: checked.engines }),
          at: clock(),
        });
        return json(200, {
          ok: true,
          step: "confirm",
          flow,
          pipelines: checked.pipelines,
          ...(checked.engines === undefined ? {} : { engines: checked.engines }),
          warnings: checked.warnings.map((w) => ({ ...w, reason: redact(w.reason) })),
          ...(checked.note === undefined ? {} : { note: redact(checked.note) }),
        });
      }
      const asked = actions.get(body.flow);
      actions.delete(body.flow);
      if (asked?.kind !== "start" || asked.device !== device.id || asked.key !== key) {
        return fail(409, "not_checked", "Nothing was asked for this start; look again.");
      }
      if (body.engine !== undefined && !(asked.engines ?? []).includes(body.engine)) {
        return fail(400, "bad_engine", `${body.engine} was not offered for this start.`);
      }
      const result = await start.start({
        key,
        ...(body.pipeline === undefined ? {} : { pipeline: body.pipeline }),
        ...(body.engine === undefined ? {} : { engine: body.engine }),
        force: asked.warnings,
        via: doorOf(device),
      });
      audit(
        result.status === "started"
          ? `${whoOf(device)} started ${key} (run ${result.run_id})`
          : `${whoOf(device)} tried to start ${key}: refused (${result.why})`,
      );
      return json(200, { ok: true, step: "done", result: redactStart(result) });
    } catch (error) {
      if (error instanceof KodelError && error.code === "TASK_NOT_FOUND") {
        return fail(404, "not_found", "There is no such task.");
      }
      if (error instanceof KodelError && error.code === "INVALID_ARGUMENTS") {
        return fail(400, "bad_pipeline", redact(error.message));
      }
      throw error;
    }
  };

  /**
   * A working copy, read (RWSP): where it is, a folder of it, a file whole with what the work did to it, the files the
   * work changed, its log and a commit. Reads only, through the project's redaction; refusals by their code.
   */
  const workspaceRead = async (
    key: RouteKey,
    request: WebRequest,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const ws = api.workspaces;
    if (!ws) return fail(404, "not_found", "Working copies are not read here.");
    const id = params.ws ?? "";
    const q = request.query;
    try {
      switch (key) {
        case "GET /v1/projects/{id}/workspaces/{ws}":
          return json(200, { ok: true, workspace: redactAll(await ws.place(id), redact) });
        case "GET /v1/projects/{id}/workspaces/{ws}/tree":
          return json(200, {
            ok: true,
            tree: redactAll(await ws.tree(id, q.get("path") ?? ""), redact),
          });
        case "GET /v1/projects/{id}/workspaces/{ws}/view": {
          const path = q.get("path");
          if (!path) return fail(400, "bad_request", "Which file?");
          const sha = q.get("sha") ?? undefined;
          const view = await ws.view(id, { path, ...(sha === undefined ? {} : { sha }) });
          // The same rows as a gate's diff: the window shows it with the same viewer.
          const diff: WebDiff =
            view.kind === "text"
              ? diffRows(path, { kind: "text", text: view.text, truncated: view.truncated }, redact)
              : view.kind === "missing"
                ? { kind: "missing" }
                : {
                    kind: "error",
                    message:
                      view.kind === "binary"
                        ? "A binary file: it is not shown here."
                        : `Too large to show here (${Math.round(view.bytes / 1024 / 1024)} MB).`,
                  };
          return json(200, { ok: true, diff });
        }
        case "GET /v1/projects/{id}/workspaces/{ws}/changes":
          return json(200, { ok: true, changes: redactAll(await ws.changes(id), redact) });
        case "GET /v1/projects/{id}/workspaces/{ws}/log": {
          const skip = Number(q.get("skip") ?? "0");
          const limit = Number(q.get("limit") ?? String(LOG_PAGE.default));
          if (!Number.isInteger(skip) || !Number.isInteger(limit) || skip < 0 || limit < 1) {
            return fail(400, "bad_request", "skip and limit are whole numbers.");
          }
          return json(200, { ok: true, log: redactAll(await ws.log(id, { skip, limit }), redact) });
        }
        case "GET /v1/projects/{id}/workspaces/{ws}/commits/{sha}":
          return json(200, {
            ok: true,
            commit: redactAll(await ws.show(id, params.sha ?? ""), redact),
          });
        default:
          return fail(404, "not_found", "Not found.");
      }
    } catch (error) {
      if (error instanceof KodelError) {
        if (error.code === "UNKNOWN_WORKSPACE")
          return fail(404, "unknown_workspace", redact(error.message));
        if (error.code === "FILE_NOT_FOUND") return fail(404, "not_found", redact(error.message));
        if (error.code === "PATH_REFUSED") return fail(403, "path_refused", redact(error.message));
        if (error.code === "GIT_REQUIRED")
          return fail(409, "not_a_repository", redact(error.message));
        if (error.code === "INVALID_ARGUMENTS")
          return fail(400, "bad_request", redact(error.message));
      }
      throw error;
    }
  };

  return async (key, request, device, params) => {
    const runId = params.run ?? "";
    const taskKey = params.key ?? "";
    const wid = params.wid ?? "";
    switch (key) {
      case "GET /v1/projects/{id}/me":
        return json(200, {
          ok: true,
          device,
          project: id,
          source: api.source,
          canDecide: api.decide !== undefined,
          canComment: api.addComment !== undefined,
          canAsk: api.ask !== undefined,
          canCommentTask: api.addTaskComment !== undefined,
          canCreateTask: api.createTask !== undefined,
          canPublishTask: api.publishTask !== undefined,
          canApproveTask: api.approveTask !== undefined,
          canCancel: api.cancel !== undefined,
          canStartTask: api.startTask !== undefined,
          canStopAgent: api.stopAgent !== undefined,
          canRestartAgent: api.restartAgent !== undefined,
          canStopRun: api.stopRun !== undefined,
          canIntervene: api.interveneRun !== undefined,
          canOverride: api.override !== undefined && api.overrideCheck !== undefined,
          canSkip: api.skip !== undefined && api.skipCheck !== undefined,
          canMarkSkip: api.skipMark !== undefined && api.skipMarkCheck !== undefined,
          canLinkTask: api.linkTask !== undefined,
          canAck: api.handEdit !== undefined,
          canChat: api.agentSend !== undefined && api.agentInterrupt !== undefined,
          canWorkers: api.workers !== undefined,
          canPipelines: api.pipelines !== undefined,
        });
      case "GET /v1/projects/{id}/runs": {
        const loaded = await api.sessions();
        return json(200, {
          ok: true,
          sessions: redactAll(loaded.sessions, redact),
          proposals: loaded.proposals,
        });
      }
      case "GET /v1/projects/{id}/tasks":
        if (!api.tasks || !api.task) return noTasks();
        return json(200, { ok: true, tasks: redactTasks(await api.tasks(), redact) });
      case "POST /v1/projects/{id}/tasks": {
        if (!api.tasks || !api.task) return noTasks();
        if (!api.createTask) return fail(403, "read_only", "Tasks cannot be created here.");
        const body = parse(newTaskBody, request.body);
        if (!body) return fail(400, "bad_request", "The task is not understood.");
        const title = cleanLine(body.title);
        const text = body.body === undefined ? "" : cleanText(body.body).trim();
        const parent = body.parent === undefined ? "" : cleanLine(body.parent);
        if (title === "") return fail(400, "bad_request", "A task needs a title.");
        const made = await api.createTask({
          title,
          ...(text === "" ? {} : { body: text }),
          ...(body.priority === undefined ? {} : { priority: body.priority }),
          ...(parent === "" ? {} : { parent }),
        });
        audit(`${whoOf(device)} created task ${made.key}`);
        return json(200, { ok: true, key: made.key });
      }
      case "GET /v1/projects/{id}/tasks/{key}":
      case "POST /v1/projects/{id}/tasks/{key}/comments":
      case "POST /v1/projects/{id}/tasks/{key}/publish":
      case "POST /v1/projects/{id}/tasks/{key}/approve":
      case "POST /v1/projects/{id}/tasks/{key}/start": {
        if (!api.tasks || !api.task) return noTasks();
        if (!TASK_KEY.test(taskKey)) return fail(400, "bad_request", "Which task?");
        if (key === "GET /v1/projects/{id}/tasks/{key}") {
          const made = creatorOf?.(taskKey);
          const slot = redactCard(await api.task(taskKey), redact);
          return json(200, {
            ok: true,
            task:
              made === undefined || slot.status !== "ready"
                ? slot
                : {
                    ...slot,
                    card: { ...slot.card, automation: { ...made, name: redact(made.name) } },
                  },
          });
        }
        if (key === "POST /v1/projects/{id}/tasks/{key}/start") {
          return await startTask(request, device, taskKey);
        }
        if (key === "POST /v1/projects/{id}/tasks/{key}/approve") {
          if (!api.approveTask) return fail(403, "read_only", "Tasks cannot be approved here.");
          const body = parse(approveTaskBody, request.body);
          if (!body) return fail(400, "bad_request", "Approve which version of the task?");
          try {
            await api.approveTask(taskKey, body.seen);
            audit(`${whoOf(device)} approved task ${taskKey}`);
            return json(200, { ok: true });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            audit(`${whoOf(device)} tried to approve task ${taskKey}: refused`);
            return fail(409, "refused", redact(message));
          }
        }
        if (key === "POST /v1/projects/{id}/tasks/{key}/publish") {
          if (!api.publishTask) return fail(403, "read_only", "Tasks cannot be published here.");
          const body = parse(publishTaskBody, request.body);
          if (!body) return fail(400, "bad_request", "Where to?");
          try {
            const published = await api.publishTask(taskKey, body.to);
            audit(`${whoOf(device)} published task ${taskKey} to ${body.to} as ${published.key}`);
            return json(200, { ok: true, published: redactAll(published, redact) });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return fail(409, "refused", redact(message));
          }
        }
        if (!api.addTaskComment) return fail(403, "read_only", "Comments cannot be written here.");
        const body = parse(taskCommentBody, request.body);
        if (!body) return fail(400, "bad_request", "The comment is not understood.");
        const text = cleanText(body.text).trim();
        if (text === "") return fail(400, "bad_request", "The comment is empty.");
        await api.addTaskComment(taskKey, text);
        audit(`${whoOf(device)} commented on task ${taskKey}`);
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/runs/{run}": {
        const kind = request.query.get("kind");
        const node = request.query.get("node");
        const pick: DecisionRef | undefined =
          (kind === "gate" || kind === "pause") && node
            ? { kind, node, prompt: "", command: "" }
            : undefined;
        const detail = await api.detail(runId, pick);
        return detail
          ? json(200, { ok: true, detail: redactAll(detail, redact) })
          : fail(404, "not_found", "This run has nothing to show.");
      }
      case "GET /v1/projects/{id}/runs/{run}/ask":
        if (!api.askThread) return fail(403, "ask_off", "Questions are off for this project.");
        return json(200, { ok: true, thread: redactAll(await api.askThread(runId), redact) });
      case "POST /v1/projects/{id}/runs/{run}/ask": {
        if (!api.ask) return fail(403, "ask_off", "Questions are off for this project.");
        const body = parse(askBody, request.body);
        if (!body) return fail(400, "bad_request", "The question is not understood.");
        try {
          const question = body.question ?? "";
          const refs = (body.refs ?? []).map((r) => ({
            place: r.place,
            code: r.code,
            note: r.note ?? "",
          }));
          const thread = await api.ask(runId, question, refs);
          audit(
            `${whoOf(device)} asked about ${runId} (${question.length} chars, ${refs.length} places)`,
          );
          return json(200, { ok: true, thread: redactAll(thread, redact) });
        } catch (error) {
          if (error instanceof AskError) {
            return fail(error.code === "bad_question" ? 400 : 409, error.code, error.message);
          }
          throw error;
        }
      }
      case "GET /v1/projects/{id}/runs/{run}/diff": {
        const path = request.query.get("path");
        if (!path) return fail(400, "bad_request", "Which file?");
        // `since=<node>:<attempt>`: from where the run reached that gate, not from its start.
        const sinceText = request.query.get("since");
        const since = sinceText ? stepRefOf(sinceText) : undefined;
        if (sinceText && !since) return fail(400, "bad_request", "Since which gate?");
        // `full=1`: every line of the file as context, so the page can show the whole new text from the one diff.
        const full = request.query.get("full") === "1";
        const options = { ...(since ? { since } : {}), ...(full ? { full } : {}) };
        return json(200, {
          ok: true,
          diff: diffRows(path, await api.diff(runId, path, options), redact),
        });
      }
      case "GET /v1/projects/{id}/runs/{run}/places": {
        const places = api.runPlaces === undefined ? [] : await api.runPlaces(runId);
        return json(200, { ok: true, places: redactAll(places, redact) });
      }
      case "GET /v1/projects/{id}/runs/{run}/places/{plugin}/{place}/{name}": {
        if (!placeParams(params)) return fail(404, "not_found", "The run shows no such page.");
        const page =
          api.placePage === undefined
            ? undefined
            : await api.placePage(
                runId,
                params.plugin ?? "",
                params.place ?? "",
                params.name ?? "",
              );
        if (page === undefined) return fail(404, "not_found", "The run shows no such page.");
        // The plugin's own file, pinned by the person's trust: the frame host writes it as it is.
        return json(200, { ok: true, page });
      }
      case "GET /v1/projects/{id}/runs/{run}/places/{plugin}/{place}/{name}/data": {
        if (!placeParams(params)) return fail(404, "not_found", "The run shows no such place.");
        const step = request.query.get("step") ?? undefined;
        const data =
          api.placeData === undefined
            ? undefined
            : await api.placeData(
                runId,
                params.plugin ?? "",
                params.place ?? "",
                params.name ?? "",
                step,
              );
        if (data === undefined) return fail(404, "not_found", "The run shows no such place.");
        return json(200, { ok: true, data: redactAll(data, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/places/{plugin}/call": {
        // A plugin's id only: a name that is a path never reaches the plugins.
        if (!/^[a-z][a-z0-9-]{1,30}$/.test(params.plugin ?? ""))
          return fail(404, "not_found", "No such plugin.");
        if (api.placeCall === undefined)
          return fail(403, "read_only", "Plugin pages cannot call here.");
        const body = parse(placeCallBody, request.body);
        if (!body) return fail(400, "bad_request", "The call is not understood.");
        const answer = await api.placeCall(runId, params.plugin ?? "", body);
        return json(200, { ok: true, answer: redactAll(answer, redact) });
      }
      case "GET /v1/projects/{id}/runs/{run}/views": {
        // Read only, and redacted like the rest of the run: a title or a check's name came from outside.
        const views = api.runViews === undefined ? [] : await api.runViews(runId);
        return json(200, { ok: true, views: redactAll(views, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/comments": {
        if (!api.addComment) return fail(403, "read_only", "Comments cannot be written here.");
        const body = parse(commentBody, request.body);
        if (!body) return fail(400, "bad_request", "The comment is not understood.");
        await api.addComment(runId, body.node, body.attempt, {
          location: body.location,
          description: body.description,
        });
        audit(`${whoOf(device)} commented on ${runId} ${body.node}#${body.attempt}`);
        return json(200, { ok: true });
      }
      case "DELETE /v1/projects/{id}/runs/{run}/comments": {
        if (!api.deleteComment) return fail(403, "read_only", "Comments cannot be written here.");
        const body = parse(deleteCommentBody, request.body);
        if (!body) return fail(400, "bad_request", "Which comment?");
        await api.deleteComment(runId, body.node, body.attempt, body.index);
        audit(`${whoOf(device)} removed a comment on ${runId} ${body.node}#${body.attempt}`);
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/runs/{run}/decisions/check": {
        if (!api.check) return fail(403, "read_only", "Decisions cannot be made here.");
        const body = parse(checkBody, request.body);
        if (!body) return fail(400, "bad_request", "The decision is not understood.");
        // A gate is decided at the attempt the page showed, never at whatever it waits at now.
        if (body.ref.kind === "gate" && body.ref.attempt === undefined) {
          return fail(400, "bad_request", "The decision names no attempt of the gate; look again.");
        }
        const flow = nextFlow++;
        const decision: DecisionRequest = {
          flow,
          ref: body.ref as DecisionRef,
          decision: body.decision,
          ...(body.reason === undefined || body.reason === "" ? {} : { reason: body.reason }),
          ...(body.comments === undefined ? {} : { comments: body.comments }),
          ...(body.head === undefined ? {} : { head: body.head }),
          ...(body.outdated_reason === undefined || body.outdated_reason === ""
            ? {}
            : { outdatedReason: body.outdated_reason }),
          // A page approves the commit it showed: a gate a merge stands on is not approved without it.
          headRequired: true,
          source: deciderOf(device),
        };
        const result = await api.check(runId, decision);
        if (result.ok) {
          flows.set(flow, {
            device: device.id,
            runId,
            request: decision,
            at: clock(),
            ...(body.via === undefined ? {} : { via: body.via }),
          });
          for (const [k, f] of flows) if (clock() - f.at > 30 * 60_000) flows.delete(k);
        }
        return json(200, { ok: true, flow, result: redactAll(result, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/decisions": {
        if (!api.decide) return fail(403, "read_only", "Decisions cannot be made here.");
        const body = parse(decideBody, request.body);
        if (!body) return fail(400, "bad_request", "The decision is not understood.");
        const checked = flows.get(body.flow);
        flows.delete(body.flow);
        if (!checked || checked.device !== device.id || checked.runId !== runId) {
          return fail(409, "not_checked", "Nothing was checked for this decision; look again.");
        }
        if (body.via !== undefined && checked.via !== undefined && body.via !== checked.via) {
          return fail(400, "bad_request", "The decision was checked from another card.");
        }
        const via = body.via ?? checked.via;
        if (
          body.head !== undefined &&
          checked.request.head !== undefined &&
          body.head !== checked.request.head
        ) {
          return fail(
            400,
            "bad_request",
            "The decision was checked for another commit; look again.",
          );
        }
        const outcome = await api.decide(
          runId,
          body.head === undefined ? checked.request : { ...checked.request, head: body.head },
        );
        const { decision, ref } = checked.request;
        audit(
          `${whoOf(device, true)}: ${decision} ${runId} ${ref.node}${ref.attempt === undefined ? "" : `#${ref.attempt}`}${via === undefined ? "" : " from a card"}: ${outcome.ok ? "written" : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        const card = cardOfVia(via);
        if (outcome.ok && card !== undefined && noteCard !== undefined) {
          // The note is the node's record of what was written, never the page's words; it never holds the answer up.
          const at = clock();
          void (async () => {
            const task = (await api.sessions()).sessions.find((s) => s.id === runId)?.taskKey;
            const note = checkCardNote({
              card,
              kind: ref.kind,
              outcome:
                decision === "approve"
                  ? "approved"
                  : decision === "reject"
                    ? "sent_back"
                    : "resumed",
              project: id,
              run: runId,
              ...(task === undefined ? {} : { task }),
              node: ref.node,
              comments: outcome.sent ?? 0,
              at,
            });
            if (note.ok) await noteCard(note.value);
          })().catch(() => undefined);
        }
        const { sent: _sent, ...shown } = outcome;
        return json(200, { ok: true, outcome: redactAll(shown, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/answers/check": {
        if (!api.checkAnswer) return fail(403, "read_only", "Answers cannot be sent here.");
        const body = parse(answerCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The answer is not understood.");
        const flow = nextFlow++;
        const reply = body.reply === undefined ? "" : cleanText(body.reply);
        const answer: AnswerRequest = {
          question: body.question,
          ...(body.node === undefined ? {} : { node: body.node }),
          ...(reply.trim() === "" ? {} : { reply }),
          answers: body.answers.map((a) => ({
            question: a.question,
            ...(a.option === undefined ? {} : { option: a.option }),
            ...(a.other === undefined || cleanText(a.other).trim() === ""
              ? {}
              : { other: cleanText(a.other) }),
          })),
          source: deciderOf(device),
        };
        const result = await api.checkAnswer(runId, answer);
        if (result.ok) {
          answerFlows.set(flow, { device: device.id, runId, request: answer, at: clock() });
          for (const [k, f] of answerFlows) if (clock() - f.at > 30 * 60_000) answerFlows.delete(k);
        }
        return json(200, { ok: true, flow, result: redactAll(result, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/answers": {
        if (!api.answer) return fail(403, "read_only", "Answers cannot be sent here.");
        const body = parse(answerBody, request.body);
        if (!body) return fail(400, "bad_request", "The answer is not understood.");
        const checked = answerFlows.get(body.flow);
        answerFlows.delete(body.flow);
        if (!checked || checked.device !== device.id || checked.runId !== runId) {
          return fail(409, "not_checked", "Nothing was checked for this answer; look again.");
        }
        const outcome = await api.answer(runId, checked.request);
        const { question, node } = checked.request;
        audit(
          `${whoOf(device, true)}: answered ${question} of ${runId}${node === undefined ? "" : ` ${node}`}: ${outcome.ok ? "written" : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        const { sent: _sent, ...shown } = outcome;
        return json(200, { ok: true, outcome: redactAll(shown, redact) });
      }
      case "POST /v1/projects/{id}/runs/{run}/agent/stop": {
        const stop = api.stopAgent;
        if (!stop) return fail(403, "read_only", "Agents cannot be stopped here.");
        const body = parse(stopBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        if (body.flow === undefined) {
          const flow = nextFlow++;
          remember(flow, { kind: "stop", device: device.id, runId, at: clock() });
          return json(200, { ok: true, step: "confirm", flow });
        }
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (asked?.kind !== "stop" || asked.device !== device.id || asked.runId !== runId) {
          return fail(409, "not_checked", "Nothing was asked for this stop; look again.");
        }
        const result = await stop(runId, doorOf(device));
        audit(
          result.status === "stopped"
            ? `${whoOf(device)} stopped the agent of ${runId}`
            : `${whoOf(device)} tried to stop the agent of ${runId}: refused (${result.why})`,
        );
        return json(200, { ok: true, step: "done", result: redactStop(result) });
      }
      case "POST /v1/projects/{id}/runs/{run}/agent/restart": {
        const restart = api.restartAgent;
        if (!restart) return fail(403, "read_only", "Agents cannot be started again here.");
        const body = parse(stopBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        if (body.flow === undefined) {
          const flow = nextFlow++;
          remember(flow, { kind: "restart", device: device.id, runId, at: clock() });
          return json(200, { ok: true, step: "confirm", flow });
        }
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (asked?.kind !== "restart" || asked.device !== device.id || asked.runId !== runId) {
          return fail(409, "not_checked", "Nothing was asked for this restart; look again.");
        }
        const result = await restart(runId, doorOf(device));
        audit(
          result.status === "restarted"
            ? `${whoOf(device)} restarted the agent of ${runId} (${result.agent})`
            : `${whoOf(device)} tried to restart the agent of ${runId}: refused (${result.why})`,
        );
        return json(200, { ok: true, step: "done", result: redactRestart(result) });
      }
      case "POST /v1/projects/{id}/runs/{run}/stop": {
        const stopRun = api.stopRun;
        if (!stopRun) return fail(403, "read_only", "Runs cannot be stopped here.");
        const body = parse(stopBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        if (body.flow === undefined) {
          const flow = nextFlow++;
          remember(flow, { kind: "run_stop", device: device.id, runId, at: clock() });
          return json(200, { ok: true, step: "confirm", flow });
        }
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (asked?.kind !== "run_stop" || asked.device !== device.id || asked.runId !== runId) {
          return fail(409, "not_checked", "Nothing was asked for this stop; look again.");
        }
        const result = await stopRun(runId, deciderOf(device));
        audit(
          result.status === "refused"
            ? `${whoOf(device)} tried to stop ${runId} after its step: refused (${result.code})`
            : `${whoOf(device)} stopped ${runId} after its step (${result.status})`,
        );
        return json(200, {
          ok: true,
          step: "done",
          result:
            result.status === "refused"
              ? { ...result, reason: redact(result.reason) }
              : { ...result, at: result.at.map(redact) },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/intervene": {
        const intervene = api.interveneRun;
        if (!intervene) return fail(403, "read_only", "Runs cannot be intervened in here.");
        const body = parse(interveneBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        const source = deciderOf(device);
        const answer = (result: RunInterveneView) =>
          json(200, {
            ok: true,
            step: "done",
            result:
              result.status === "refused"
                ? { ...result, reason: redact(result.reason) }
                : { ...result, node: redact(result.node) },
          });
        if (body.flow === undefined) {
          if (body.end === true && body.reason !== undefined) {
            return fail(400, "bad_request", "An end takes no reason.");
          }
          const ask =
            body.end === true
              ? { end: true as const, ...(body.node === undefined ? {} : { node: body.node }) }
              : {
                  reason: body.reason ?? "",
                  ...(body.node === undefined ? {} : { node: body.node }),
                };
          const seen = await intervene(runId, ask, { check: true });
          if (seen.status === "refused" || seen.status === "already") return answer(seen);
          const flow = nextFlow++;
          remember(flow, { kind: "run_intervene", device: device.id, runId, at: clock(), ask });
          return json(200, { ok: true, step: "confirm", flow });
        }
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (
          asked?.kind !== "run_intervene" ||
          asked.device !== device.id ||
          asked.runId !== runId
        ) {
          return fail(409, "not_checked", "Nothing was asked for this intervention; look again.");
        }
        const result = await intervene(runId, asked.ask, { source });
        const what = "end" in asked.ask ? "ended an intervention in" : "intervened in";
        audit(
          result.status === "refused"
            ? `${whoOf(device)} tried to intervene in ${runId}: refused (${result.code})`
            : `${whoOf(device)} ${what} ${runId} at ${result.node} (${result.status})`,
        );
        return answer(result);
      }
      case "POST /v1/projects/{id}/runs/{run}/rerun/check": {
        const check = api.checkRerun;
        if (!check || !api.rerun) return fail(403, "read_only", "Checks cannot be run again here.");
        const body = parse(rerunCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        const ask: RerunAsk = {
          ...(body.node === undefined ? {} : { node: body.node }),
          items: body.items.map((i) => ({
            node: i.node,
            ...(i.check_id === undefined ? {} : { check_id: i.check_id }),
          })),
        };
        const result = await check(runId, ask);
        const flow = nextFlow++;
        if (result.ok) {
          remember(flow, {
            kind: "rerun",
            device: device.id,
            runId,
            ask: { ...ask, node: result.gate },
            at: clock(),
          });
        }
        return json(200, {
          ok: true,
          flow,
          result: result.ok ? result : { ...result, message: redact(result.message) },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/rerun": {
        const rerun = api.rerun;
        if (!rerun) return fail(403, "read_only", "Checks cannot be run again here.");
        const body = parse(rerunBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        const asked = actions.get(body.flow);
        actions.delete(body.flow);
        if (
          asked?.kind !== "rerun" ||
          asked.device !== device.id ||
          asked.runId !== runId ||
          clock() - asked.at > 30 * 60_000
        ) {
          return fail(409, "not_checked", "Nothing was checked for this re-run; look again.");
        }
        const result = await rerun(runId, asked.ask, deciderOf(device));
        const names = asked.ask.items.map((i) => i.check_id ?? i.node).join(", ");
        audit(
          result.ok
            ? `${whoOf(device)}: ran again at ${asked.ask.node} of ${runId}: ${cleanLine(redact(names))}`
            : `${whoOf(device)}: tried to run again at ${asked.ask.node} of ${runId}: refused (${cleanLine(redact(result.message))})`,
        );
        return json(200, {
          ok: true,
          result: result.ok ? result : { ...result, message: redact(result.message) },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/override/check": {
        const { overrideCheck } = api;
        if (!overrideCheck || !api.override)
          return fail(403, "read_only", "Checks cannot be overridden here.");
        const body = parse(overrideCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The override is not understood.");
        const found = await overrideCheck(
          runId,
          body.check !== undefined ? { check: body.check } : { pause: body.pause ?? "" },
        );
        if (found === undefined) return fail(404, "unknown_run", "There is no such run.");
        if (!found.ok) {
          return json(200, {
            ok: true,
            check: {
              ok: false,
              check: redact(found.check),
              code: found.error.code,
              reason: redact(found.error.message),
              targets: found.targets.map(redact),
            },
          });
        }
        const flow = nextFlow++;
        remember(flow, {
          kind: "run_override",
          device: device.id,
          runId,
          check: found.check,
          pin: found.pin,
          at: clock(),
        });
        return json(200, {
          ok: true,
          check: {
            ok: true,
            check: redact(found.check),
            node: redact(found.node),
            attempt: found.attempt,
            at: found.at,
            ...(found.pause === undefined ? {} : { pause: found.pause }),
            ...(found.gate === undefined ? {} : { gate: redact(found.gate) }),
            flow,
          },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/override": {
        const override = api.override;
        if (!override) return fail(403, "read_only", "Checks cannot be overridden here.");
        const body = parse(overrideBody, request.body);
        if (!body) return fail(400, "bad_request", "The override is not understood.");
        const asked = actions.get(body.flow);
        if (asked?.kind !== "run_override" || asked.device !== device.id || asked.runId !== runId) {
          actions.delete(body.flow);
          return fail(409, "not_checked", "Nothing was checked for this override; look again.");
        }
        // A reason the engine refuses leaves the check standing, so the person can say it again.
        const reason = cleanText(body.reason);
        if (reason.trim() === "")
          return fail(400, "bad_reason", "Say why the check is overridden.");
        const result = await override(runId, asked.check, reason, deciderOf(device), asked.pin);
        if (result.status === "overridden" || result.code !== "SECRET_IN_RECORD") {
          actions.delete(body.flow);
        }
        audit(
          result.status === "refused"
            ? `${whoOf(device)} tried to override ${asked.check} in ${runId}: refused (${result.code})`
            : `${whoOf(device)} overrode ${asked.check} in ${runId} at the ${result.at} (reason: ${cleanLine(redact(reason))})`,
        );
        return json(200, {
          ok: true,
          result:
            result.status === "refused"
              ? { ...result, reason: redact(result.reason) }
              : { ...result, check: redact(result.check) },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/skip/check": {
        const { skipCheck } = api;
        if (!skipCheck || !api.skip) return fail(403, "read_only", "Steps cannot be skipped here.");
        const body = parse(skipCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The skip is not understood.");
        if (body.mark === true) {
          const { skipMarkCheck } = api;
          if (!skipMarkCheck || !api.skipMark) {
            return fail(403, "read_only", "Steps cannot be marked to skip here.");
          }
          const marking = await skipMarkCheck(runId, body.node ?? "");
          if (marking === undefined) return fail(404, "unknown_run", "There is no such run.");
          if (!marking.ok) {
            return json(200, {
              ok: true,
              check: {
                ok: false,
                node: redact(marking.node),
                code: marking.error.code,
                reason: redact(marking.error.message),
              },
            });
          }
          const markFlow = nextFlow++;
          remember(markFlow, {
            kind: "run_skip_mark",
            device: device.id,
            runId,
            node: marking.node,
            at: clock(),
          });
          return json(200, {
            ok: true,
            check: {
              ok: true,
              node: redact(marking.node),
              label: redact(marking.label),
              next: redact(marking.next),
              attachments: marking.dependents.attachments.map(redact),
              readers: marking.dependents.readers.map((r) => ({
                node: redact(r.node),
                reads: r.reads.map(redact),
              })),
              flow: markFlow,
            },
          });
        }
        const check = await skipCheck(
          runId,
          body.node !== undefined ? { node: body.node } : { pause: body.pause ?? "" },
        );
        if (check === undefined) return fail(404, "unknown_run", "There is no such run.");
        if (!check.ok) {
          return json(200, {
            ok: true,
            check: {
              ok: false,
              node: redact(check.node),
              code: check.error.code,
              reason: redact(check.error.message),
              targets: check.targets.map(redact),
            },
          });
        }
        const flow = nextFlow++;
        remember(flow, {
          kind: "run_skip",
          device: device.id,
          runId,
          node: check.node,
          at: clock(),
        });
        return json(200, {
          ok: true,
          check: {
            ok: true,
            node: redact(check.node),
            pause: check.pause,
            ...(check.attempt === undefined ? {} : { attempt: check.attempt }),
            label: redact(check.label),
            next: redact(check.next),
            attachments: check.dependents.attachments.map(redact),
            readers: check.dependents.readers.map((r) => ({
              node: redact(r.node),
              reads: r.reads.map(redact),
            })),
            flow,
          },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/skip": {
        const skip = api.skip;
        if (!skip) return fail(403, "read_only", "Steps cannot be skipped here.");
        const body = parse(skipBody, request.body);
        if (!body) return fail(400, "bad_request", "The skip is not understood.");
        const via = deciderOf(device);
        if ("clear" in body) {
          const { skipMark } = api;
          if (!skipMark) return fail(403, "read_only", "Steps cannot be marked to skip here.");
          const cleared = await skipMark(runId, body.node, { clear: true }, via);
          if (cleared.status === "cleared" && cleared.noop !== true) {
            audit(`${whoOf(device)} lifted the mark to skip ${body.node} in ${runId}`);
          }
          return json(200, {
            ok: true,
            result:
              cleared.status === "refused"
                ? { ...cleared, reason: redact(cleared.reason) }
                : { ...cleared, node: redact(cleared.node) },
          });
        }
        const asked = actions.get(body.flow);
        if (
          (asked?.kind !== "run_skip" && asked?.kind !== "run_skip_mark") ||
          asked.device !== device.id ||
          asked.runId !== runId
        ) {
          actions.delete(body.flow);
          return fail(409, "not_checked", "Nothing was checked for this skip; look again.");
        }
        // A reason that is refused (empty, too long, a credential in it) leaves the check standing, so the
        // person can say it again: the first two are refused here, a credential by the engine.
        const reason = cleanText(body.reason);
        const said = reason.trim();
        if (said === "") return fail(400, "bad_reason", "Say why the step is skipped.");
        if (said.length > MAX_SKIP_REASON) {
          return fail(400, "bad_reason", `Say it in at most ${MAX_SKIP_REASON} characters.`);
        }
        if (asked.kind === "run_skip_mark") {
          const { skipMark } = api;
          if (!skipMark) return fail(403, "read_only", "Steps cannot be marked to skip here.");
          const marked = await skipMark(runId, asked.node, { mark: reason }, via);
          if (marked.status !== "refused" || marked.code !== "SECRET_IN_RECORD") {
            actions.delete(body.flow);
          }
          audit(
            marked.status === "refused"
              ? `${whoOf(device)} tried to mark ${asked.node} to skip in ${runId}: refused (${marked.code})`
              : `${whoOf(device)} marked ${asked.node} to skip in ${runId} (reason: ${cleanLine(redact(reason))})`,
          );
          return json(200, {
            ok: true,
            result:
              marked.status === "refused"
                ? { ...marked, reason: redact(marked.reason) }
                : { ...marked, node: redact(marked.node) },
          });
        }
        const result = await skip(runId, asked.node, reason, via);
        if (result.status !== "refused" || result.code !== "SECRET_IN_RECORD") {
          actions.delete(body.flow);
        }
        audit(
          result.status === "refused"
            ? `${whoOf(device)} tried to skip ${asked.node} in ${runId}: refused (${result.code})`
            : `${whoOf(device)} skipped ${asked.node} in ${runId} (reason: ${cleanLine(redact(reason))})`,
        );
        return json(200, {
          ok: true,
          result:
            result.status === "refused"
              ? { ...result, reason: redact(result.reason) }
              : { ...result, node: redact(result.node) },
        });
      }
      case "GET /v1/projects/{id}/runs/{run}/task/draft": {
        if (!api.runTaskDraft)
          return fail(403, "read_only", "Runs cannot be linked to tasks here.");
        const draft = await api.runTaskDraft(runId);
        return draft
          ? json(200, { ok: true, draft: { title: redact(draft.title), body: redact(draft.body) } })
          : fail(404, "not_found", "There is no such run.");
      }
      case "POST /v1/projects/{id}/runs/{run}/task": {
        const linkTask = api.linkTask;
        if (!linkTask) return fail(403, "read_only", "Runs cannot be linked to tasks here.");
        return await linked(request, device, `run ${runId}`, (key) =>
          linkTask(runId, key, deciderOf(device)),
        );
      }
      case "GET /v1/projects/{id}/workers/{wid}/task/draft": {
        if (!api.workers) return fail(403, "read_only", "Sessions cannot be linked to tasks here.");
        const draft = await api.workers.taskDraft(wid);
        return draft
          ? json(200, { ok: true, draft: { title: redact(draft.title), body: redact(draft.body) } })
          : fail(404, "not_found", "There is no such session.");
      }
      case "POST /v1/projects/{id}/workers/{wid}/task": {
        const workers = api.workers;
        if (!workers) return fail(403, "read_only", "Sessions cannot be linked to tasks here.");
        return await linked(request, device, `the session ${wid}`, async (key) => {
          const done = await workers.linkTask(wid, key);
          return done.ok
            ? {
                status: done.already ? "already" : "linked",
                key: done.key,
                ...(done.warning === undefined ? {} : { warning: done.warning }),
              }
            : { status: "refused", code: done.code, reason: done.reason };
        });
      }
      case "GET /v1/projects/{id}/runs/{run}/checks/{node}/{attempt}/{index}/output": {
        const attempt = Number(params.attempt);
        const index = checkIndexOf(params.index ?? "");
        if (!Number.isSafeInteger(attempt) || attempt < 1 || index === undefined) {
          return fail(400, "bad_request", "Which check?");
        }
        const output = api.checkOutput
          ? await api.checkOutput(runId, params.node ?? "", attempt, index)
          : undefined;
        return output
          ? json(200, { ok: true, output: { ...output, text: redact(output.text) } })
          : fail(404, "not_found", "This check kept no output.");
      }
      case "GET /v1/projects/{id}/runs/{run}/calls/{body}": {
        const id = params.body ?? "";
        if (!isCallBodyId(id)) return fail(400, "bad_request", "Which call?");
        const found = api.callBody
          ? await api.callBody(runId, id).catch(() => undefined)
          : undefined;
        if (!found) return fail(404, "not_found", "This call was not kept.");
        // Stored redacted; redacted again by this node's rules, as every text it serves.
        const view: CallBodyView = {
          tool: redact(found.tool),
          name: redact(found.name),
          ...(found.input === undefined ? {} : { input: redact(found.input) }),
          ...(found.output === undefined ? {} : { output: redact(found.output) }),
          truncated: found.truncated === true,
        };
        return json(200, { ok: true, call: view });
      }
      case "GET /v1/projects/{id}/runs/{run}/feed": {
        const feed = api.runFeed ? await api.runFeed(runId) : undefined;
        return feed
          ? json(200, redactAll(feed, redact))
          : fail(404, "not_found", "This run has nothing to show.");
      }
      case "GET /v1/projects/{id}/runs/{run}/agent": {
        const agent = api.agentSession ? await api.agentSession(runId) : undefined;
        return agent
          ? json(200, { ok: true, agentSession: redactAll(agent, redact) })
          : fail(404, "no_agent", "This run has no agent driven over its engine's protocol.");
      }
      case "POST /v1/projects/{id}/runs/{run}/agent/interrupt": {
        const interrupt = api.agentInterrupt;
        if (!interrupt) return fail(403, "read_only", "The agent cannot be interrupted here.");
        const done = await interrupt(runId);
        if (!done.ok) return fail(409, "not_running", redact(done.reason));
        audit(`${whoOf(device)} interrupted the agent of ${runId}`);
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/runs/{run}/agent/send": {
        const send = api.agentSend;
        if (!send) return fail(403, "read_only", "Messages cannot be sent to the agent here.");
        const body = parse(agentSendBody, request.body);
        if (!body) {
          return fail(
            400,
            "bad_request",
            `The message is not understood (at most ${AGENT_TEXT_LIMIT} characters).`,
          );
        }
        if (body.text.trim() === "") return fail(400, "bad_request", "The message is empty.");
        const done = await send(runId, body.text);
        if (!done.ok) return fail(409, "not_running", redact(done.reason));
        // The words stay out of the log: only who, to which run, and how long.
        audit(
          `${whoOf(device)} sent a message to the agent of ${runId} (${body.text.length} characters)`,
        );
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/runs/{run}/agent/question": {
        const question = api.agentQuestion;
        if (!question) return fail(403, "read_only", "The agent cannot be asked here.");
        const body = parse(agentSendBody, request.body);
        if (!body) {
          return fail(
            400,
            "bad_request",
            `The question is not understood (at most ${AGENT_TEXT_LIMIT} characters).`,
          );
        }
        if (body.text.trim() === "") return fail(400, "bad_request", "The question is empty.");
        const done = await question(runId, body.text, doorOf(device));
        if (!done.ok) return fail(409, done.why, redact(done.reason));
        // The words stay out of the log: only who, to which run, and how long.
        audit(
          `${whoOf(device)} asked the agent of ${runId} at its gate (${body.text.length} characters)`,
        );
        return json(200, { ok: true, how: done.how });
      }
      case "GET /v1/projects/{id}/repositories": {
        if (api.repositories === undefined)
          return fail(404, "not_found", "Repositories are not read here.");
        return json(200, {
          ok: true,
          repositories: redactAll(await api.repositories.list(), redact),
        });
      }
      case "POST /v1/projects/{id}/repositories":
      case "POST /v1/projects/{id}/repositories/{name}":
      case "DELETE /v1/projects/{id}/repositories/{name}": {
        const repos = api.repositories;
        if (repos === undefined)
          return fail(404, "not_found", "Repositories are not changed here.");
        try {
          if (key === "POST /v1/projects/{id}/repositories") {
            const body = parseStrict(repositoryBody, request.body);
            if (body === undefined)
              return fail(400, "bad_request", "A repository is a name, a clone URL and a branch.");
            const list = await repos.add(body);
            audit(`${whoOf(device)} added the repository ${body.name} (${redact(body.clone_url)})`);
            return json(200, { ok: true, repositories: redactAll(list, redact) });
          }
          const name = params.name ?? "";
          if (key === "POST /v1/projects/{id}/repositories/{name}") {
            const body = parseStrict(repositoryChangeBody, request.body);
            if (body === undefined)
              return fail(400, "bad_request", "A change of a repository is lazy and add.");
            const list = await repos.update(name, body);
            const said = [
              ...(body.lazy === undefined ? [] : [`lazy ${body.lazy}`]),
              ...(body.add === undefined ? [] : [`add ${body.add}`]),
            ].join(", ");
            audit(`${whoOf(device)} changed the repository ${name} (${said || "nothing"})`);
            return json(200, { ok: true, repositories: redactAll(list, redact) });
          }
          const list = await repos.remove(name);
          audit(`${whoOf(device)} took the repository ${name} out of the project`);
          return json(200, { ok: true, repositories: redactAll(list, redact) });
        } catch (error) {
          if (
            error instanceof KodelError &&
            (error.code === "INVALID_ARGUMENTS" || error.code === "CONFIG_INVALID")
          ) {
            return fail(400, "bad_request", redact(error.message));
          }
          throw error;
        }
      }
      case "GET /v1/projects/{id}/forwards": {
        if (api.forwards === undefined)
          return fail(404, "not_found", "Forwarded ports are not read here.");
        return json(200, { ok: true, forwards: redactAll(await api.forwards.list(), redact) });
      }
      case "POST /v1/projects/{id}/forwards/{forward}/link":
      case "POST /v1/projects/{id}/forwards/{forward}/close":
      case "POST /v1/projects/{id}/forwards/{forward}/share":
      case "POST /v1/projects/{id}/forwards/{forward}/unshare": {
        const forwards = api.forwards;
        if (forwards === undefined)
          return fail(404, "not_found", "Forwarded ports are not changed here.");
        if (!parseStrict(emptyBody, request.body ?? "{}"))
          return fail(400, "bad_request", "No body.");
        const fid = params.forward ?? "";
        if (!/^[0-9a-f]{32}$/.test(fid)) return fail(400, "bad_request", "Not a forward's id.");
        const place = placeFor?.(request, key.endsWith("/share") ? "share" : "link");
        try {
          if (key.endsWith("/link")) {
            const { url, local, via } = await forwards.link(fid, place);
            audit(`${whoOf(device)} made a link to forwarded port ${fid}`);
            return json(200, { ok: true, url, local, via });
          }
          if (key.endsWith("/share")) {
            const { url, via } = await forwards.share(fid, place);
            audit(`${whoOf(device)} shared forwarded port ${fid} with anyone who has its link`);
            return json(200, { ok: true, url, via });
          }
          const forward = key.endsWith("/close")
            ? await forwards.close(fid)
            : await forwards.unshare(fid);
          audit(
            `${whoOf(device)} ${key.endsWith("/close") ? "closed" : "took back the share of"} forwarded port ${fid}`,
          );
          return json(200, { ok: true, forward: redactAll(forward, redact) });
        } catch (error) {
          if (error instanceof ForwardRefusal) {
            return fail(error.why === "not_found" ? 404 : 409, error.why, error.message);
          }
          throw error;
        }
      }
      case "GET /v1/projects/{id}/workspaces": {
        const list = api.workspaces?.list;
        if (list === undefined) return fail(404, "not_found", "Workspaces are not listed here.");
        return json(200, { ok: true, workspaces: redactAll(await list(), redact) });
      }
      case "DELETE /v1/projects/{id}/workspaces/{ws}": {
        const remove = api.workspaces?.remove;
        if (remove === undefined) return fail(404, "not_found", "Workspaces are not removed here.");
        const ws = params.ws ?? "";
        const wid = /^ws:([0-9a-f-]{36})$/.exec(ws)?.[1];
        if (wid === undefined)
          return fail(400, "bad_request", "A workspace is named ws:<id> here.");
        const force = request.query.get("force") === "1";
        const deleteBranch = request.query.get("delete_branch") === "1";
        // Its folder before it goes: a shell a person left open there is closed with it (TASK-7GGE).
        const folder = await api.workspaces
          ?.place(ws)
          .then((p) => p.root)
          .catch(() => undefined);
        const result = await remove(wid, { force, deleteBranch });
        const what = `workspace ${wid}${force ? " (force)" : ""}${deleteBranch ? " with its branch" : ""}`;
        if (!result.ok) {
          audit(`${whoOf(device)} tried to remove ${what}: refused (${result.code})`);
          const status = result.code === "unknown" ? 404 : result.code === "in_use" ? 409 : 500;
          const code = result.code === "unknown" ? "unknown_workspace" : result.code;
          return fail(status, code, redact(result.message));
        }
        audit(`${whoOf(device)} removed ${what}`);
        if (folder !== undefined && api.workspaceTerminals !== undefined) {
          const shells = await api.workspaceTerminals
            .closeUnder(folder, doorOf(device))
            .catch(() => 0);
          if (shells > 0) audit(`closed ${shells} shell(s) of removed ${what}`);
        }
        return json(200, { ok: true, removed: true });
      }
      case "GET /v1/projects/{id}/workspaces/{ws}/screens": {
        const screens = api.workspaceScreens;
        if (screens === undefined) return json(200, { ok: true, screens: [] });
        return json(200, {
          ok: true,
          screens: redactAll(await screens.list(params.ws ?? ""), redact),
        });
      }
      case "POST /v1/projects/{id}/workspaces/{ws}/screens/{plugin}/start": {
        const screens = api.workspaceScreens;
        if (screens === undefined) return fail(404, "not_found", "No screen is started here.");
        const plugin = params.plugin ?? "";
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(plugin))
          return fail(404, "not_found", "No such plugin.");
        const started = await screens.start(params.ws ?? "", plugin);
        if (!started.ok) {
          return fail(
            started.code === "unknown" ? 404 : 502,
            started.code,
            redact(started.message),
          );
        }
        audit(`${whoOf(device)} started the ${plugin} of workspace ${params.ws ?? ""}`);
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/workspaces/{ws}/terminals": {
        const terminals = api.workspaceTerminals;
        if (terminals === undefined) return json(200, { ok: true, terminals: [] });
        return json(200, {
          ok: true,
          terminals: redactAll(await terminals.list(params.ws ?? ""), redact),
        });
      }
      case "POST /v1/projects/{id}/workspaces/{ws}/terminals": {
        const terminals = api.workspaceTerminals;
        if (terminals === undefined) return fail(404, "not_found", "No shell is opened here.");
        const body =
          request.body === undefined || request.body === ""
            ? {}
            : parse(openTerminalBody, request.body);
        if (body === undefined)
          return fail(400, "bad_request", "The size of the terminal is not understood.");
        const ws = params.ws ?? "";
        const size =
          body.cols !== undefined && body.rows !== undefined
            ? { cols: body.cols, rows: body.rows }
            : undefined;
        const opened = await terminals.open(ws, {
          by: { by: "person", via: doorOf(device) },
          ...(size === undefined ? {} : { size }),
        });
        if (!opened.ok) {
          audit(
            `${whoOf(device)} tried to open a shell in workspace ${ws}: refused (${opened.code})`,
          );
          const status =
            opened.code === "unknown_workspace" ? 404 : opened.code === "not_started" ? 502 : 409;
          return fail(status, opened.code, redact(opened.message));
        }
        audit(
          `${whoOf(device)} opened shell ${opened.terminal.name} (${opened.terminal.id}) in workspace ${ws}, sandbox ${opened.sandbox}`,
        );
        return json(200, { ok: true, terminal: opened.terminal, sandbox: opened.sandbox });
      }
      case "DELETE /v1/projects/{id}/workspaces/{ws}/terminals/{term}": {
        const terminals = api.workspaceTerminals;
        if (terminals === undefined) return fail(404, "not_found", "No shell is closed here.");
        const ws = params.ws ?? "";
        const term = params.term ?? "";
        const closed = await terminals.close(ws, term, doorOf(device));
        if (!closed.ok) return fail(404, closed.code, closed.message);
        audit(`${whoOf(device)} closed shell ${term} of workspace ${ws}`);
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/workspaces/{ws}":
      case "GET /v1/projects/{id}/workspaces/{ws}/tree":
      case "GET /v1/projects/{id}/workspaces/{ws}/view":
      case "GET /v1/projects/{id}/workspaces/{ws}/changes":
      case "GET /v1/projects/{id}/workspaces/{ws}/log":
      case "GET /v1/projects/{id}/workspaces/{ws}/commits/{sha}":
        return await workspaceRead(key, request, params);
      case "GET /v1/projects/{id}/workers": {
        if (!api.workers) return fail(403, "read_only", "Sessions cannot be listed here.");
        return json(200, { ok: true, workers: redactAll(await api.workers.list(), redact) });
      }
      case "POST /v1/projects/{id}/workers":
        return await startWorker(request, device);
      case "GET /v1/projects/{id}/workers/{wid}": {
        const found = api.workers ? await api.workers.get(wid) : undefined;
        return found
          ? json(200, { ok: true, worker: redactAll(found, redact) })
          : fail(404, "not_found", "There is no such session.");
      }
      case "POST /v1/projects/{id}/workers/{wid}/send": {
        if (!api.workers) return fail(403, "read_only", "Messages cannot be sent here.");
        const body = parse(workerSendBody, request.body);
        if (!body) {
          return fail(
            400,
            "bad_request",
            `The message is not understood (at most ${AGENT_TEXT_LIMIT} characters).`,
          );
        }
        const ids = body.attachments ?? [];
        // Files may be sent with no words; nothing at all is no message.
        if (body.text.trim() === "" && ids.length === 0) {
          return fail(400, "bad_request", "The message is empty.");
        }
        const done = await api.workers.send(
          wid,
          body.text,
          ids.length === 0 ? undefined : { project: id, ids },
        );
        if (!done.ok)
          return fail(done.code === "not_found" ? 404 : 409, done.code, redact(done.reason));
        audit(
          `device ${device.id} sent a message to the session ${wid} (${body.text.length} characters${ids.length === 0 ? "" : `, ${ids.length} files`})`,
        );
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/workers/{wid}/attachments": {
        if (!api.workers) return fail(403, "read_only", "Files cannot be attached here.");
        const done = await api.workers.attach(id).list(wid);
        return attachAnswer(done, redact);
      }
      case "GET /v1/projects/{id}/workers/{wid}/attachments/{att}/content": {
        if (!api.workers) return fail(403, "read_only", "Files cannot be attached here.");
        return contentAnswer(await api.workers.attach(id).content(wid, params.att ?? ""), redact);
      }
      case "DELETE /v1/projects/{id}/workers/{wid}/attachments/{att}": {
        if (!api.workers) return fail(403, "read_only", "Files cannot be attached here.");
        const done = await api.workers.attach(id).remove(wid, params.att ?? "");
        if (done.ok) audit(`device ${device.id} took back a file waiting for the session ${wid}`);
        return attachAnswer(done, redact);
      }
      case "POST /v1/projects/{id}/workers/{wid}/model": {
        if (!api.workers) return fail(403, "read_only", "The model cannot be changed here.");
        const body = parse(modelBody, request.body);
        if (!body) return fail(400, "bad_request", "That is not the name of a model.");
        const done = await api.workers.setModel(wid, body.model);
        if (!done.ok)
          return fail(done.code === "not_found" ? 404 : 409, done.code, redact(done.reason));
        audit(`device ${device.id} set the model of the session ${wid}`);
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/workers/{wid}/interrupt": {
        if (!api.workers) return fail(403, "read_only", "The session cannot be interrupted here.");
        const done = await api.workers.interrupt(wid);
        if (!done.ok)
          return fail(done.code === "not_found" ? 404 : 409, done.code, redact(done.reason));
        audit(`device ${device.id} interrupted the session ${wid}`);
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/workers/{wid}/stop": {
        if (!api.workers) return fail(403, "read_only", "The session cannot be stopped here.");
        const done = await api.workers.stop(wid);
        if (!done.ok)
          return fail(done.code === "not_found" ? 404 : 409, done.code, redact(done.reason));
        audit(`device ${device.id} stopped the session ${wid}`);
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/skills": {
        if (!api.skills) return json(200, { ok: true, skills: [], shadowed: [], problems: [] });
        const role = request.query.get("role");
        if (role !== null && role !== "worker" && role !== "manager") {
          return fail(400, "bad_request", "role is worker or manager.");
        }
        const listed = await api.skills.list(role ?? undefined);
        return json(200, { ok: true, ...redactDeep(listed, redact) });
      }
      case "POST /v1/projects/{id}/skills/accept": {
        if (!api.skills) return fail(404, "not_found", "This project gives no skills here.");
        const body = parse(skillAcceptBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        try {
          const done = await api.skills.accept(body.name, body.version);
          audit(
            `device ${device.id} accepted the committed skill ${done.ref} ${done.hash.slice(0, 12)}`,
          );
          return json(200, { ok: true, ...done });
        } catch (error) {
          if (error instanceof KodelError) return fail(409, "refused", redact(error.message));
          throw error;
        }
      }
      case "GET /v1/projects/{id}/skills/edit": {
        if (!api.skills?.editable) return fail(404, "not_found", "Skills are not written here.");
        const scope = request.query.get("scope");
        const name = request.query.get("name") ?? "";
        if (scope !== "project" && scope !== "node") {
          return fail(400, "bad_request", "scope is project or node.");
        }
        try {
          const skill = await api.skills.editable(scope, name);
          if (skill === undefined)
            return fail(404, "not_found", "There is no such skill to change.");
          return json(200, { ok: true, skill: redactDeep(skill, redact) });
        } catch (error) {
          if (error instanceof KodelError) return fail(400, "bad_request", redact(error.message));
          throw error;
        }
      }
      case "POST /v1/projects/{id}/skills/save": {
        if (!api.skills?.save) return fail(404, "not_found", "Skills are not written here.");
        const body = parse(skillSaveBody, request.body);
        if (!body) return fail(400, "bad_request", "The request is not understood.");
        try {
          const done = await api.skills.save(body);
          audit(
            `device ${device.id} ${body.version === undefined ? "wrote" : "changed"} the skill ${done.ref}`,
          );
          return json(200, { ok: true, ...done });
        } catch (error) {
          if (error instanceof KodelError) return fail(409, "refused", redact(error.message));
          throw error;
        }
      }
      case "GET /v1/projects/{id}/pipelines": {
        if (!api.pipelines) return noPipelines();
        const list = await api.pipelines.list();
        return json(200, {
          ok: true,
          ...list,
          problems: list.problems.map((p) => ({ file: p.file, message: redact(p.message) })),
          proposals: list.proposals.map((p) => ({ ...p, summary: redact(p.summary) })),
          pipelines: list.pipelines.map((p) =>
            p.description === undefined ? p : { ...p, description: redact(p.description) },
          ),
        });
      }
      case "GET /v1/projects/{id}/pipelines/{name}": {
        if (!api.pipelines) return noPipelines();
        const found = await api.pipelines.get(params.name ?? "");
        if (!found) return fail(404, "not_found", "There is no such pipeline.");
        const yaml = redact(found.yaml);
        return json(200, {
          ok: true,
          pipeline: redactDeep(
            { ...found, yaml, ...(yaml === found.yaml ? {} : { redacted: true }) },
            redact,
          ),
        });
      }
      case "GET /v1/projects/{id}/pipelines/{name}/versions/{n}": {
        if (!api.pipelines) return noPipelines();
        const text = await api.pipelines.version(params.name ?? "", Number(params.n));
        if (text === undefined) return fail(404, "not_found", "That version is not kept.");
        return json(200, { ok: true, yaml: redact(text) });
      }
      case "POST /v1/projects/{id}/pipelines/check": {
        if (!api.pipelines) return noPipelines();
        const body = parse(pipelineCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The pipeline is not understood.");
        return json(200, {
          ok: true,
          check: redactDeep(
            await api.pipelines.check(
              body.yaml,
              body.base,
              body.edits?.map((e) =>
                e.op === "set" && e.value === null ? { op: "set" as const, path: e.path } : e,
              ),
            ),
            redact,
          ),
        });
      }
      case "POST /v1/projects/{id}/pipelines": {
        if (!api.pipelines) return noPipelines();
        const body = parse(pipelineSaveBody, request.body);
        if (!body) return fail(400, "bad_request", "The pipeline is not understood.");
        // A secret is never written into a pipeline from here: the text shown redacted is not the text in the file.
        if (redact(body.yaml) !== body.yaml) {
          return fail(
            422,
            "invalid",
            "The pipeline has something that looks like a secret; keep secrets in the project's secrets, not in a pipeline.",
          );
        }
        const saved = await api.pipelines.save({
          yaml: body.yaml,
          ...(body.base_hash === undefined ? {} : { base_hash: body.base_hash }),
          ...(body.summary === undefined ? {} : { summary: cleanLine(body.summary) }),
        });
        if (!saved.ok) {
          return fail(
            saved.code === "conflict" || saved.code === "exists" ? 409 : 422,
            saved.code,
            redact(saved.message),
          );
        }
        audit(`${whoOf(device)} saved the pipeline ${saved.name}`);
        return json(200, { ok: true, saved });
      }
      case "GET /v1/projects/{id}/proposals/{name}": {
        if (!api.pipelines) return noPipelines();
        const found = await api.pipelines.proposal(params.name ?? "");
        if (!found) return fail(404, "not_found", "No proposal of that name waits.");
        const shown = redactDeep(found, redact);
        const changed = shown.yaml !== found.yaml || shown.base_yaml !== found.base_yaml;
        return json(200, { ok: true, proposal: changed ? { ...shown, redacted: true } : shown });
      }
      case "POST /v1/projects/{id}/proposals/{name}/accept": {
        if (!api.pipelines) return noPipelines();
        const body = parse(proposalAcceptBody, request.body);
        if (!body) return fail(400, "bad_request", "Say which version of the proposal you accept.");
        // A proposal shown redacted is not what would be written: it is accepted where its text is seen whole.
        const found = await api.pipelines.proposal(params.name ?? "");
        if (found !== undefined) {
          const shown = redactDeep(found, redact);
          if (shown.yaml !== found.yaml || shown.base_yaml !== found.base_yaml) {
            return fail(
              409,
              "redacted",
              `This proposal holds text that is shown redacted here: look at it and accept it at the node's machine with "kodel pipeline proposals apply ${params.name ?? ""}".`,
            );
          }
        }
        const done = await api.pipelines.accept(params.name ?? "", body.hash);
        if (!done.ok) return fail(409, "refused", redact(done.message));
        audit(`${whoOf(device)} accepted the proposed pipeline ${params.name ?? ""}`);
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/proposals/{name}/discard": {
        if (!api.pipelines) return noPipelines();
        if (!(await api.pipelines.discard(params.name ?? ""))) {
          return fail(404, "not_found", "No proposal of that name waits.");
        }
        audit(`${whoOf(device)} dropped the proposed pipeline ${params.name ?? ""}`);
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/engines": {
        if (!api.workers) return fail(403, "read_only", "Sessions cannot be started here.");
        const found = await api.workers.engines();
        if (!found.ok) return fail(409, "refused", redact(found.reason));
        // The models each engine listed to the node: the probe of the managers, the same program and account.
        // Only what is known by now: a model probe that runs is not waited for long, the list comes back without it.
        let timer: Parameters<typeof clearTimeout>[0];
        const listed = await Promise.race([
          managers?.()
            ?.engines()
            .catch(() => undefined),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(resolve, MODELS_WAIT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        return json(200, {
          ok: true,
          engines: found.engines.map((engine) => {
            const probed = listed?.find((one) => one.name === engine.name);
            return probed?.models === undefined || engine.ready === false
              ? engine
              : {
                  ...engine,
                  models: probed.models,
                  ...(probed.models_at === undefined ? {} : { models_at: probed.models_at }),
                };
          }),
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/ack/check": {
        if (!api.handEdit) return fail(403, "read_only", "Runs cannot be accepted here.");
        const found = await api.handEdit.look(runId);
        if (found.kind === "missing") return fail(404, "unknown_run", "There is no such run.");
        if (found.kind === "ended") {
          return fail(
            409,
            "run_finished",
            `This run has finished: its files are accepted with "kodel seal ${runId}" at the node's machine.`,
          );
        }
        if (found.kind !== "modified") {
          return fail(409, "not_modified", "The state of this run is as kodel wrote it.");
        }
        const now = clock();
        for (const [k, f] of ackFlows) if (now - f.at > CANCEL_FLOW_MS) ackFlows.delete(k);
        const flow = nextFlow++;
        ackFlows.set(flow, { device: device.id, runId, at: now, seen: found.seen });
        const { look } = found;
        return json(200, {
          ok: true,
          flow,
          look: {
            message: redact(look.message),
            status: look.status,
            at: look.at.map(redact),
            state: redact(look.state),
          },
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/ack": {
        if (!api.handEdit) return fail(403, "read_only", "Runs cannot be accepted here.");
        const body = parse(ackBody, request.body);
        if (!body) return fail(400, "bad_request", "The acceptance is not understood.");
        const looked = ackFlows.get(body.flow);
        ackFlows.delete(body.flow);
        if (
          !looked ||
          looked.device !== device.id ||
          looked.runId !== runId ||
          clock() - looked.at > CANCEL_FLOW_MS
        ) {
          return fail(409, "not_checked", "Nothing was shown for this acceptance; look again.");
        }
        const note = body.note === undefined || body.note === "" ? undefined : cleanText(body.note);
        const outcome = await api.handEdit.accept(runId, note, deciderOf(device), looked.seen);
        audit(
          `${whoOf(device, true)}: ack ${runId}${note === undefined ? "" : ` (note: ${cleanLine(redact(note))})`}: ${outcome.ok ? "written" : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        if (!outcome.ok) return fail(409, outcome.code, redact(outcome.message));
        return json(200, { ok: true });
      }
      case "GET /v1/projects/{id}/runs/{run}/pipeline-change": {
        if (!api.pipelineChange)
          return fail(403, "read_only", "Pipeline changes cannot be shown here.");
        const found = await api.pipelineChange.look(runId);
        if (found.kind === "missing") return fail(404, "unknown_run", "There is no such run.");
        if (found.kind === "none") {
          return fail(404, "not_found", "No change of this run's pipeline waits.");
        }
        // Part of the text hidden by redaction is not what would be written: such a change is read here and
        // accepted where its text is seen whole.
        const shown = redactDeep(found.change, redact);
        const hidden =
          shown.yaml !== found.change.yaml || shown.base_yaml !== found.change.base_yaml;
        return json(200, { ok: true, change: hidden ? { ...shown, redacted: true } : shown });
      }
      case "POST /v1/projects/{id}/runs/{run}/pipeline-change/accept": {
        if (!api.pipelineChange)
          return fail(403, "read_only", "Pipeline changes cannot be accepted here.");
        const body = parse(pipelineChangeAcceptBody, request.body);
        if (!body) return fail(400, "bad_request", "Say which change you accept.");
        const found = await api.pipelineChange.look(runId);
        if (found.kind === "found") {
          const shown = redactDeep(found.change, redact);
          if (shown.yaml !== found.change.yaml || shown.base_yaml !== found.change.base_yaml) {
            return fail(
              409,
              "redacted",
              `This change holds text that is shown redacted here: look at it and accept it at the node's machine with "kodel pipeline changes apply ${runId}".`,
            );
          }
        }
        const outcome = await api.pipelineChange.decide(runId, {
          action: "accept",
          source: body.source,
          hash: body.hash,
          standing: body.standing,
          ...(body.file_hash === undefined ? {} : { fileHash: body.file_hash }),
          decider: deciderOf(device),
        });
        audit(
          `${whoOf(device, true)}: accepted the change of the pipeline of ${runId} (${body.source}): ${outcome.ok ? "written" : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        if (!outcome.ok) {
          return fail(
            outcome.code === "not_found" ? 404 : 409,
            outcome.code,
            redact(outcome.message),
          );
        }
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/runs/{run}/pipeline-change/discard": {
        if (!api.pipelineChange)
          return fail(403, "read_only", "Pipeline changes cannot be dropped here.");
        const body = parse(pipelineChangeDiscardBody, request.body);
        if (!body) return fail(400, "bad_request", "Say which change you drop.");
        const outcome = await api.pipelineChange.decide(runId, {
          action: "discard",
          source: body.source,
          hash: body.hash,
          decider: deciderOf(device),
        });
        audit(
          `${whoOf(device, true)}: ${body.source === "file" ? "put back the pipeline file of" : "dropped the proposed change of the pipeline of"} ${runId}: ${outcome.ok ? "written" : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        if (!outcome.ok) {
          return fail(
            outcome.code === "not_found" ? 404 : 409,
            outcome.code,
            redact(outcome.message),
          );
        }
        return json(200, { ok: true });
      }
      case "POST /v1/projects/{id}/runs/{run}/cancel/check": {
        if (!api.cancel) return fail(403, "read_only", "Runs cannot be canceled here.");
        const body = parse(cancelCheckBody, request.body);
        if (!body) return fail(400, "bad_request", "The cancel is not understood.");
        const reason = cleanText(body.reason).trim();
        const bad = checkReason(reason);
        if (bad) {
          const text = bad.message;
          return fail(400, "bad_reason", `${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
        }
        const { sessions } = await api.sessions();
        const run = sessions.find((s) => s.id === runId);
        if (!run) return fail(404, "unknown_run", "There is no such run.");
        if (run.status !== "running" && run.status !== "waiting") {
          return fail(
            409,
            "run_finished",
            run.status === "unreadable"
              ? "This run cannot be read, so it cannot be canceled here."
              : `This run has already ${run.status === "done" ? "completed" : run.status}; only a running or paused run can be canceled.`,
          );
        }
        const now = clock();
        for (const [k, f] of cancelFlows) if (now - f.at > CANCEL_FLOW_MS) cancelFlows.delete(k);
        const flow = nextFlow++;
        cancelFlows.set(flow, { device: device.id, runId, reason, at: now });
        // The dialog says what becomes of the task as it stands in its tracker now: one closed there while the run
        // waited stays closed (F21 of the GitHub e2e). Unknown when the tracker cannot be asked.
        let taskClosed: boolean | undefined;
        if (run.taskKey !== undefined && api.task) {
          // A tracker slow to answer does not hold the dialog: past about two seconds it says nothing either way.
          const slot = await Promise.race([
            (api.taskNow ?? api.task)(run.taskKey).catch(() => undefined),
            new Promise<undefined>((done) => {
              setTimeout(done, CANCEL_TASK_READ_MS);
            }),
          ]);
          if (slot?.status === "ready") taskClosed = slot.card.state === "done";
        }
        return json(200, {
          ok: true,
          flow,
          task: run.taskKey ?? null,
          ...(taskClosed === undefined ? {} : { task_closed: taskClosed }),
        });
      }
      case "POST /v1/projects/{id}/runs/{run}/cancel/decide": {
        if (!api.cancel) return fail(403, "read_only", "Runs cannot be canceled here.");
        const body = parse(decideBody, request.body);
        if (!body) return fail(400, "bad_request", "The cancel is not understood.");
        const checked = cancelFlows.get(body.flow);
        cancelFlows.delete(body.flow);
        if (
          !checked ||
          checked.device !== device.id ||
          checked.runId !== runId ||
          clock() - checked.at > CANCEL_FLOW_MS
        ) {
          return fail(409, "not_checked", "Nothing was checked for this cancel; start again.");
        }
        const outcome = await api.cancel(runId, checked.reason, deciderOf(device));
        audit(
          `${whoOf(device, true)}: cancel ${runId} (reason: ${cleanLine(redact(checked.reason))}): ${outcome.ok ? (outcome.noop ? "already canceled" : "written") : `refused (${cleanLine(redact(outcome.message))})`}`,
        );
        if (!outcome.ok) return fail(409, outcome.code, redact(outcome.message));
        return json(200, {
          ok: true,
          answer: {
            ...outcome,
            agents_left: outcome.agents_left.map(redact),
            notes: outcome.notes.map(redact),
          },
        });
      }
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };
}

// ── the handler ─────────────────────────────────────────────────────────────

/**
 * The routes this handler answers itself; the streams, the MCP endpoints and the tunnels (an upgrade) are the
 * socket's (`server.ts`).
 */
export const HANDLED: ReadonlySet<RouteKey> = new Set(
  SCOPE.map(routeKey).filter(
    (k) =>
      !STREAM_ROUTES.has(k) &&
      !isMcpRoute(k) &&
      !TUNNEL_ROUTES.has(k) &&
      !UPGRADE_ROUTES.has(k) &&
      !UPLOAD_ROUTES.has(k),
  ),
);

/** One project as a request is answered for it. */
export interface ServedProject {
  id: string;
  api: WebApi;
  redact: (text: string) => string;
}

export type Gate =
  | {
      ok: true;
      key: RouteKey;
      params: Record<string, string>;
      device?: Device;
      project?: ServedProject;
    }
  | { ok: false; response: WebResponse };

export interface Handler {
  handle(request: WebRequest): Promise<WebResponse>;
  /**
   * Who may make a request and for which project, before anything is read: the route, the Origin and the
   * JSON of a write, the device, the project. The event streams pass through it too.
   */
  gate(request: WebRequest): Promise<Gate>;
  /**
   * A file uploaded for a message. The gate and the session's support are asked first, and `body` is read only after
   * (it is a stream, never held whole); `signal` ends the upload.
   */
  upload(
    request: WebRequest,
    body: AsyncIterable<Uint8Array>,
    opts: { declared?: number; signal?: AbortSignal },
  ): Promise<WebResponse>;
  /** The device a request comes from, or nothing: what the event stream checks too. */
  authenticate(headers: WebRequest["headers"], local?: boolean): Promise<Device | undefined>;
  /** Drops what a project's routes keep (checks asked for): its runtime was rebuilt or removed. */
  forget(projectId: string): void;
}

const LOCAL_NO_TOKEN =
  "A token is not taken on the local socket; it opens the MCP endpoint of the node's address.";
const NOT_PAIRED = "This device is not paired. Run `kodel web pair`.";
const TOKEN_IS_NO_DEVICE =
  "An MCP token opens only the MCP endpoint; this needs a paired device (`kodel web pair`).";
const NO_ADMIN = "This node does not change its projects.";
const NO_PROJECT = "No project is registered under this id.";

/** The headers a proxy adds: a call that carries one came through it, whatever its peer. */
const FORWARDING = new Set(["x-forwarded-for", "forwarded", "x-real-ip", "via"]);

/** A project id as an audit line may name it: only one that is an id, never what a caller made up. */
const auditId = (id: string | undefined) =>
  id !== undefined && PROJECT_ID_PATTERN.test(id) ? id : "<invalid>";

/** What a call of a person's command was about, for the line of its refusal. */
function whatOf(key: RouteKey, id: string | undefined): string {
  switch (key) {
    case "GET /v1/engines":
      return "list engines";
    case "GET /v1/node/settings":
      return "read the node's settings";
    case "GET /v1/node/github":
      return "read the node's GitHub sign-in";
    case "POST /v1/node/github/connect":
      return "connect GitHub";
    case "POST /v1/node/github/disconnect":
      return "disconnect GitHub";
    case "GET /v1/node/github/repos":
      return "list GitHub repositories";
    case "POST /v1/projects/check":
      return "check a folder";
    case "POST /v1/projects/clone":
      return "clone a repository";
    case "POST /v1/projects":
      return "add a project";
    case "DELETE /v1/projects/{id}":
      return `remove project ${auditId(id)}`;
    case "GET /v1/projects/{id}/settings":
      return `read the settings of ${auditId(id)}`;
    case "POST /v1/projects/{id}/task-sources":
      return `change the task sources of ${auditId(id)}`;
    case "POST /v1/projects/{id}/serve-start":
      return `change the serve.start rules of ${auditId(id)}`;
    default:
      return `change the settings of ${auditId(id)}`;
  }
}

/** The routes that write a task (its text, status, links or approval) through the node. */
const TASK_WRITES: ReadonlySet<string> = new Set([
  "POST /v1/projects/{id}/tasks",
  "POST /v1/projects/{id}/tasks/{key}/comments",
  "POST /v1/projects/{id}/tasks/{key}/publish",
  "POST /v1/projects/{id}/tasks/{key}/approve",
  "POST /v1/projects/{id}/tasks/{key}/start",
  "POST /v1/projects/{id}/runs/{run}/task",
  "POST /v1/projects/{id}/workers/{wid}/task",
]);

export function createHandler(options: HandlerOptions): Handler {
  const { source, devices, assets } = options;
  const clock = options.clock ?? Date.now;
  const failures = new Map<string, { count: number; until: number }>();
  let failuresAll = { count: 0, until: 0 };
  const routes = new Map<string, { api: WebApi; run: ProjectRoute }>();

  /**
   * The device: the socket's, the one of the cookie, or the one whose credential is the `Authorization: Bearer` of a
   * client the node does not serve. An MCP token is none of them.
   */
  const authenticate = (headers: WebRequest["headers"], local?: boolean) => {
    if (local === true) return Promise.resolve(LOCAL_DEVICE);
    if (cookieOf(headers.cookie) !== undefined) return deviceOfCookies(devices, headers.cookie);
    const bearer = bearerOf(headers.authorization);
    const credential =
      bearer !== undefined && !bearer.startsWith(TOKEN_PREFIX) ? bearer : undefined;
    return devices.verify(credential).catch(() => undefined);
  };

  /** D-2: the socket; or TCP from the loopback, forwarded by no proxy, to a node not opened from outside. */
  const isLocalCall = (request: WebRequest): boolean =>
    request.local === true ||
    (options.remoteUrl !== true &&
      LOOPBACK.has(request.peer ?? "") &&
      !Object.entries(request.headers).some(
        ([name, value]) => value !== undefined && FORWARDING.has(name.toLowerCase()),
      ));

  /** Who a line of a person's command names: the socket, or a device and whether it called from this machine. */
  const callerOf = (device: Device, request: WebRequest) =>
    isLocal(device)
      ? "local"
      : `device ${device.id} (${isLocalCall(request) ? "this machine" : "remote"})`;

  /**
   * Where the node stands with a project a person's command just added or removed: the node is waited for (it looks
   * at its registry at once); a source of fixed projects has what it has.
   */
  const settleOf = (id: string, want: "open" | "gone"): Promise<SettleStatus> => {
    const source = options.source;
    if (source.settle) return source.settle(id, want);
    if (want === "open") return Promise.resolve(source.project(id) ? "served" : "opening");
    return Promise.resolve(source.projects().some((p) => p.id === id) ? "removing" : "gone");
  };

  /**
   * A person's command, once the device is known: the project, by the registry and not by the runtimes, so a
   * project the node has not opened (or cannot) is still removed, served or set.
   */
  const personCommand = async (
    request: WebRequest,
    key: RouteKey,
    params: Record<string, string>,
    device: Device,
  ): Promise<Gate> => {
    const admin = options.admin;
    if (!admin) return { ok: false, response: fail(404, "not_found", NO_ADMIN) };
    const refused = (status: number, code: string, message: string): Gate => {
      options.audit(
        `${callerOf(device, request)} was refused: ${code} (${whatOf(key, params.id)})`,
      );
      return { ok: false, response: fail(status, code, redactText(message)) };
    };
    if (params.id !== undefined) {
      if (!PROJECT_ID_PATTERN.test(params.id)) return refused(404, "unknown_project", NO_PROJECT);
      const known = await admin.has(params.id);
      if (!known.ok) return refused(known.status, known.code, known.message);
      if (!known.known) return refused(404, "unknown_project", NO_PROJECT);
    }
    return { ok: true, key, params, device };
  };

  /** A write from a page of another site, or not as JSON, is refused before anything is read. */
  const sameOrigin = (request: WebRequest): boolean =>
    request.headers.origin !== undefined &&
    sameSite(request.headers.origin, request.headers.host, options.publicUrl);

  const limited = (ip: string): boolean => {
    const now = clock();
    const mine = failures.get(ip);
    const tooMany = (w: { count: number; until: number } | undefined, max: number) =>
      w !== undefined && w.until > now && w.count >= max;
    return tooMany(mine, PAIR_LIMIT_PER_IP) || tooMany(failuresAll, PAIR_LIMIT_ALL);
  };

  const failed = (ip: string) => {
    const now = clock();
    const bump = (w: { count: number; until: number } | undefined) =>
      w === undefined || w.until <= now
        ? { count: 1, until: now + PAIR_WINDOW_MS }
        : { count: w.count + 1, until: w.until };
    failures.set(ip, bump(failures.get(ip)));
    failuresAll = bump(failuresAll);
    if (failures.size > 1_000) {
      for (const [key, w] of failures) if (w.until <= now) failures.delete(key);
    }
  };

  // `Priority=High`: a program forwarded at a port of the node's host shares its cookie jar (cookies ignore the port)
  // and could set enough of its own to push the device's out; Chromium drops those of a lower priority first.
  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}; Priority=High${options.secureCookie ? "; Secure" : ""}`;

  const statics = (key: RouteKey): WebResponse | undefined => {
    const cache = { "cache-control": "no-cache" };
    switch (key) {
      case "GET /":
      case "GET /index.html":
        return respond(200, "text/html; charset=utf-8", assets.html, cache);
      case "GET /app.js":
        return respond(200, "text/javascript; charset=utf-8", assets.js, cache);
      case "GET /app.css":
        return respond(200, "text/css; charset=utf-8", assets.css, cache);
      case "GET /manifest.webmanifest":
        return respond(200, "application/manifest+json", MANIFEST, cache);
      case "GET /icon.svg":
        return respond(200, "image/svg+xml", ICON, cache);
      case "GET /healthz":
        return respond(200, "text/plain; charset=utf-8", "ok\n", { "cache-control": "no-store" });
      // The frame host of a plugin's page: its own policy, framed by this page only.
      case "GET /frame.html":
        return {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            ...API_VERSION,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": FRAME_CSP,
            "x-frame-options": "SAMEORIGIN",
            ...cache,
          },
          body: FRAME_HTML,
        };
      default:
        return undefined;
    }
  };

  const pair = async (request: WebRequest): Promise<WebResponse> => {
    if (limited(request.ip)) {
      return fail(429, "too_many", "Too many tries. Wait a minute and scan a new code.");
    }
    const body = parse(pairBody, request.body);
    if (!body) return fail(400, "bad_request", "The request is not understood.");
    const paired = await devices.redeemPairing(body.code, body.name);
    if (!paired) {
      failed(request.ip);
      return fail(
        403,
        "bad_code",
        "This code is wrong, used or older than five minutes. Run `kodel web pair` for a new one.",
      );
    }
    options.audit(`paired device ${paired.device.id} "${paired.device.name}" from ${request.ip}`);
    return json(
      200,
      { ok: true, device: paired.device },
      { "set-cookie": cookie(paired.credential, COOKIE_MAX_AGE_S) },
    );
  };

  const routesOf = (project: ServedProject): ProjectRoute => {
    const kept = routes.get(project.id);
    if (kept && kept.api === project.api) return kept.run;
    const run = projectRoutes(
      project.api,
      project.redact,
      (line) => options.audit(line, project.id),
      clock,
      project.id,
      async (note) => {
        const told = await source.managers?.()?.note(note);
        if (told === "told" || told === "kept") {
          options.audit(
            `told the manager that showed card ${note.card} of ${note.outcome} ${note.kind === "settings" ? note.proposal : `${note.run} ${note.node}`} (${told})`,
            project.id,
          );
        }
      },
      () => source.managers?.(),
      (request, purpose) => {
        // Who asks says where it opens: this machine's browser, the desktop's client (its tunnel), another browser.
        const caller: ForwardCaller = isLocalCall(request)
          ? "here"
          : request.headers.origin === undefined &&
              bearerOf(request.headers.authorization) !== undefined
            ? "client"
            : "browser";
        return options.forwardPlacer?.(caller, purpose);
      },
      (task) => options.automations?.service.creatorOf(project.id, task),
    );
    routes.set(project.id, { api: project.api, run });
    return run;
  };

  /**
   * The conversations with a manager of the node (stage 4). They belong to the node and read every project, so the
   * words go out through the node's redaction only; the audit line names who did what and how long, never the text.
   */
  const managers = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse | undefined> => {
    if (
      !key.includes(" /v1/managers") &&
      !key.includes(" /v1/drafts/") &&
      !key.endsWith(" /v1/node/manager")
    )
      return undefined;
    const service: ManagerService | undefined = source.managers?.();
    const id = params.manager ?? "";
    const clean = <T>(value: T): T => redactAll(value, redactText);
    if (service === undefined) {
      if (key.endsWith(" /v1/node/manager")) {
        return fail(503, "no_manager_engine", "This node has no manager conversations.");
      }
      return key === "GET /v1/managers/engines" || key === "GET /v1/managers"
        ? json(
            200,
            key === "GET /v1/managers" ? { ok: true, managers: [] } : { ok: true, engines: [] },
          )
        : fail(503, "no_manager_engine", "This node has no engine a manager can run on.");
    }
    try {
      switch (key) {
        case "GET /v1/managers/engines":
          return json(200, { ok: true, engines: await service.engines() });
        case "GET /v1/managers/skills": {
          const listed = (await service.skills?.()) ?? { skills: [], shadowed: [], problems: [] };
          return json(200, { ok: true, ...redactDeep(listed, (t) => redactText(t)) });
        }
        case "GET /v1/node/manager": {
          if (service.settings === undefined) return fail(404, "not_found", "No settings here.");
          return json(200, { ok: true, settings: await service.settings() });
        }
        case "GET /v1/managers":
          return json(200, { ok: true, managers: clean(await service.list()) });
        case "POST /v1/managers": {
          const body = parse(managerStartBody, request.body);
          if (!body) return fail(400, "bad_request", "The request is not understood.");
          const files = body.attachments ?? [];
          if (files.length > 0 && body.draft === undefined) {
            return fail(400, "bad_request", "Files of a first message come with their draft.");
          }
          const manager = await service.start({
            text: body.text,
            ...(body.refs === undefined ? {} : { refs: body.refs }),
            ...(body.engine === undefined ? {} : { engine: body.engine }),
            ...(body.model === undefined ? {} : { model: body.model }),
            ...(body.effort === undefined ? {} : { effort: body.effort }),
            ...(body.draft === undefined || files.length === 0
              ? {}
              : { draft: { id: body.draft, attachments: files } }),
          });
          options.audit(
            `device ${device.id} started a conversation with a manager (${body.text.length} characters${files.length === 0 ? "" : `, ${files.length} files`})`,
          );
          return json(200, { ok: true, manager: clean(manager) });
        }
        case "GET /v1/managers/{manager}":
          return json(200, { ok: true, manager: clean(await service.get(id)) });
        case "POST /v1/managers/{manager}/send": {
          const body = parse(managerSendBody, request.body);
          if (!body) return fail(400, "bad_request", "The request is not understood.");
          const ids = body.attachments ?? [];
          await service.send(id, {
            text: body.text,
            ...(body.refs === undefined ? {} : { refs: body.refs }),
            ...(ids.length === 0 ? {} : { attachments: ids }),
          });
          options.audit(
            `device ${device.id} sent a message to the manager ${id} (${body.text.length} characters${ids.length === 0 ? "" : `, ${ids.length} files`})`,
          );
          return json(200, { ok: true });
        }
        case "GET /v1/drafts/{draft}/attachments":
          return attachAnswer(await service.drafts.list(params.draft ?? ""), redactText);
        case "DELETE /v1/drafts/{draft}/attachments/{att}":
          return attachAnswer(
            await service.drafts.remove(params.draft ?? "", params.att ?? ""),
            redactText,
          );
        case "GET /v1/managers/{manager}/attachments":
          return attachAnswer(await service.attach.list(id), redactText);
        case "GET /v1/managers/{manager}/attachments/{att}/content":
          return contentAnswer(await service.attach.content(id, params.att ?? ""), redactText);
        case "DELETE /v1/managers/{manager}/attachments/{att}": {
          const done = await service.attach.remove(id, params.att ?? "");
          if (done.ok)
            options.audit(`device ${device.id} took back a file waiting for the manager ${id}`);
          return attachAnswer(done, redactText);
        }
        case "POST /v1/managers/{manager}/options": {
          const body = parse(managerOptionsBody, request.body);
          if (!body) return fail(400, "bad_request", "That is not a model or an effort.");
          await service.setOptions(id, {
            ...(body.model === undefined ? {} : { model: body.model }),
            ...(body.effort === undefined ? {} : { effort: body.effort }),
          });
          const what = [
            body.model === undefined ? "" : "model",
            body.effort === undefined ? "" : "effort",
          ]
            .filter((w) => w !== "")
            .join(" and ");
          options.audit(`device ${device.id} set the ${what} of the manager ${id}`);
          return json(200, { ok: true });
        }
        case "POST /v1/managers/{manager}/interrupt":
          await service.interrupt(id);
          options.audit(`device ${device.id} interrupted the manager ${id}`);
          return json(200, { ok: true });
        case "POST /v1/managers/{manager}/stop":
          await service.stop(id);
          options.audit(`device ${device.id} stopped the manager ${id}`);
          return json(200, { ok: true });
        default:
          return undefined;
      }
    } catch (error) {
      if (error instanceof ManagerError) {
        return fail(error.status, error.code, redactText(error.message));
      }
      throw error;
    }
  };

  const inbox = async (): Promise<WebResponse> => {
    // The projects are asked side by side (each may ask a remote tracker); the list keeps their order.
    const perProject = await Promise.all(
      source.projects().map(async (view) => {
        const entries: Record<string, unknown>[] = [];
        // AC-27: that the node starts and resumes agents in a project is in the list as long as it does.
        if (view.serving_since !== undefined) {
          entries.push({
            project: view.id,
            kind: "node_serving",
            since: view.serving_since,
            title: `the node starts tasks here on its own since ${new Date(view.serving_since).toISOString()}`,
          });
        }
        const project = source.project(view.id);
        if (!project) return entries;
        const found = await project.inbox().catch(() => []);
        for (const entry of found) {
          entries.push({ project: view.id, ...redactAll(entry, project.redact) });
        }
        return entries;
      }),
    );
    return json(200, { ok: true, entries: perProject.flat() });
  };

  const gate = async (request: WebRequest): Promise<Gate> => {
    const match = matchRoute(request.method, request.path);
    if (!match.found) {
      if (/^\/v\d+(\/|$)/.test(request.path) && !/^\/v1(\/|$)/.test(request.path)) {
        return {
          ok: false,
          response: fail(
            404,
            "unknown_api_version",
            `This node serves API version ${NODE_API_VERSION} (/v${NODE_API_VERSION}/...).`,
          ),
        };
      }
      if (request.path.startsWith("/v1/")) {
        return {
          ok: false,
          response:
            match.status === 405
              ? fail(405, "method_not_allowed", "This path does not take that method.")
              : fail(404, "not_found", "No such thing."),
        };
      }
      return { ok: false, response: respond(404, "text/plain; charset=utf-8", "not found\n") };
    }
    const { route, key, params } = match;
    const local = request.local === true;
    if (route.auth === "token") {
      // The socket takes no token: whoever is there is the person, and a person has no use for the manager's endpoint.
      return local
        ? { ok: false, response: fail(401, "not_paired", LOCAL_NO_TOKEN) }
        : { ok: true, key, params };
    }
    // Pairing is for a device that comes from outside: nothing on the socket needs it, and its counter is the network's.
    if (local && key === "POST /v1/pair") {
      return { ok: false, response: fail(404, "not_found", "No such thing.") };
    }
    const isStatic = route.auth === "none" && key !== "POST /v1/pair";
    if (isStatic) return { ok: true, key, params };
    // An MCP token is for the MCP endpoint only: carried anywhere else it opens nothing.
    const bearer = local ? undefined : bearerOf(request.headers.authorization);
    if (bearer?.startsWith(TOKEN_PREFIX)) {
      return { ok: false, response: fail(401, "not_paired", TOKEN_IS_NO_DEVICE) };
    }
    // A device in `Authorization` with no `Origin` is a client, not a page: no other site can make a browser send it.
    const client = bearer !== undefined && request.headers.origin === undefined;
    // A browser sends the cookie with a WebSocket from any site and no CORS stops it: an upgrade is checked as a write.
    if (UPGRADE_ROUTES.has(key) && !local && !client && !sameOrigin(request)) {
      return {
        ok: false,
        response: fail(403, "foreign_origin", "Requests from other sites are refused."),
      };
    }
    if (route.method !== "GET") {
      if (!local && !client && !sameOrigin(request)) {
        return {
          ok: false,
          response: fail(403, "foreign_origin", "Requests from other sites are refused."),
        };
      }
      // A DELETE may say what goes by its address alone (a project, a plugin): with no body there is nothing to be
      // JSON, and no form of another site can send one.
      const bodyless = route.method === "DELETE" && (request.body ?? "") === "";
      if (UPLOAD_ROUTES.has(key)) {
        // The one exception: a file's bytes. A form of another site cannot send this type with a header of its own,
        // and the Origin was checked above, so the exception is no wider than JSON's.
        if (!(request.headers["content-type"] ?? "").startsWith("application/octet-stream")) {
          return {
            ok: false,
            response: fail(415, "not_binary", "A file is sent as application/octet-stream."),
          };
        }
        if ((request.headers["x-kodel-filename"] ?? "") === "") {
          return {
            ok: false,
            response: fail(400, "bad_name", "A file is sent with its name in X-Kodel-Filename."),
          };
        }
      } else if (
        !bodyless &&
        !(request.headers["content-type"] ?? "").startsWith("application/json")
      ) {
        return { ok: false, response: fail(415, "not_json", "Requests are sent as JSON.") };
      }
    }
    if (route.auth === "none") return { ok: true, key, params };
    const device = await authenticate(request.headers, local);
    if (!device) return { ok: false, response: fail(401, "not_paired", NOT_PAIRED) };
    if (ADMIN_ROUTES.has(key)) return await personCommand(request, key, params, device);
    if (params.id === undefined) return { ok: true, key, params, device };
    // A project's plugins, secrets and connector grants are answered by the node's ports from its registry, not by the
    // project's runtime: they are what a person fixes when the project does not open, so they are served all the same.
    if (PLUGIN_ROUTES.has(key) || CONNECTOR_ROUTES.has(key) || SANDBOX_ROUTES.has(key))
      return { ok: true, key, params, device };
    const found = source.project(params.id);
    if (!found) {
      return {
        ok: false,
        response: fail(404, "unknown_project", "No project is served under this id."),
      };
    }
    return {
      ok: true,
      key,
      params,
      device,
      project: { id: params.id, api: found.api, redact: found.redact },
    };
  };

  /**
   * The node's update of its own kodel: a person's, like the node's settings; the install is audited. The version comes
   * from the request only to be compared with what the channel names, never to choose what is taken.
   */
  const selfUpdateAnswer = async (
    key: "GET /v1/node/update" | "POST /v1/node/update",
    request: WebRequest,
    device: Device,
  ): Promise<WebResponse> => {
    const self = options.selfUpdate;
    if (!self) {
      return fail(
        404,
        "self_update_off",
        "This node does not update itself: its person starts it with --self-update <channel>.",
      );
    }
    if (key === "GET /v1/node/update") {
      const r = await self.check();
      return r.ok ? json(200, { ok: true, update: r.update }) : fail(r.status, r.code, r.message);
    }
    const body = parseStrict(selfUpdateBody, request.body);
    if (!body) return fail(400, "bad_request", "give the version to install as version");
    const who = callerOf(device, request);
    const r = await self.install(body.version);
    if (!r.ok) {
      const asked = /^[0-9A-Za-z.+-]+$/.test(body.version) ? body.version : "<invalid>";
      options.audit(`${who} was refused: ${r.code} (update the node to ${asked})`);
      return fail(r.status, r.code, r.message);
    }
    options.audit(
      `${who} updated the node's kodel to ${r.version} (${self.channel}); the node restarts`,
    );
    return json(200, { ok: true, version: r.version, restarting: true });
  };

  /** A person's command, past `personCommand`: the admin does it, the answer and its line say what was done. */
  const command = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const admin = options.admin;
    if (!admin) return fail(404, "not_found", NO_ADMIN);
    const who = callerOf(device, request);
    const id = params.id ?? "";
    const what = whatOf(key, params.id);
    const done = (line: string, value: Record<string, unknown>) => {
      options.audit(`${who} ${line}`);
      return json(200, { ok: true, ...redactAll(value, (t) => redactText(t)) });
    };
    const refused = (failure: AdminFailure) => {
      options.audit(`${who} was refused: ${failure.code} (${what})`);
      return fail(failure.status, failure.code, redactText(failure.message));
    };
    const bad = () =>
      refused({
        ok: false,
        status: 400,
        code: "bad_request",
        message: "The request is not understood.",
      });
    try {
      switch (key) {
        case "GET /v1/engines": {
          const r = await admin.engines();
          return r.ok ? done("listed engines", { engines: r.engines }) : refused(r);
        }
        case "POST /v1/projects/check": {
          const body = parseStrict(folderBody, request.body);
          if (!body) return bad();
          const r = await admin.check(body.path);
          return r.ok ? done("checked a folder", { check: r.check }) : refused(r);
        }
        case "POST /v1/projects/clone": {
          const body = parseStrict(cloneBody, request.body);
          if (!body) return bad();
          const r = await admin.clone({
            url: body.url,
            path: body.path,
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.token === undefined ? {} : { token: body.token }),
            ...(body.token_env === undefined ? {} : { token_env: body.token_env }),
            ...(body.github === undefined ? {} : { github: body.github }),
          });
          // The line names neither the address nor the folder: an address may carry a secret.
          if (!r.ok) return refused(r);
          return done(
            body.github === true ? "cloned a repository from GitHub" : "cloned a repository",
            {
              path: r.path,
              url: r.url,
              ...(r.secret === undefined ? {} : { secret: r.secret }),
            },
          );
        }
        case "GET /v1/node/settings": {
          const r = await admin.nodeSettings();
          return r.ok ? json(200, { ok: true, settings: r.settings }) : refused(r);
        }
        case "GET /v1/node/github": {
          const r = await admin.github();
          return r.ok ? json(200, { ok: true, github: r.github }) : refused(r);
        }
        case "POST /v1/node/github/connect": {
          if (!parseStrict(emptyBody, request.body ?? "{}")) return bad();
          const r = await admin.connectGitHub(isLocal(device) ? "local" : `device ${device.id}`);
          return r.ok ? done("started a GitHub sign-in", { flow: r.flow }) : refused(r);
        }
        case "POST /v1/node/github/disconnect": {
          if (!parseStrict(emptyBody, request.body ?? "{}")) return bad();
          const r = await admin.disconnectGitHub();
          return r.ok ? done("disconnected GitHub", { github: r.github }) : refused(r);
        }
        case "GET /v1/node/github/repos": {
          const r = await admin.githubRepos();
          return r.ok
            ? json(200, { ok: true, repos: redactAll(r.repos, (t) => redactText(t)) })
            : refused(r);
        }
        case "POST /v1/projects": {
          const body = parseStrict(addBody, request.body);
          if (!body) return bad();
          const r = await admin.add({
            path: body.path,
            ...(body.id === undefined ? {} : { id: body.id }),
          });
          if (!r.ok) return refused(r);
          const prepared = [r.init.git ? "git" : "", r.init.kodel ? "config" : ""].filter(
            (p) => p !== "",
          );
          // The answer waits for the node to open the project, so a call about it that follows finds it.
          const status = await settleOf(r.project.id, "open");
          const seen = projectViews(options.source).find((p) => p.id === r.project.id);
          return done(
            `added project ${auditId(r.project.id)}${prepared.length === 0 ? "" : ` (prepared: ${prepared.join(", ")})`}`,
            { project: seen ?? r.project, init: r.init, status },
          );
        }
        case "DELETE /v1/projects/{id}": {
          // `?files=1`: the folder and the worktrees of its runs go too, once the node let the project go.
          const files = request.query.get("files");
          if (files !== null && files !== "1") return bad();
          let plan: FilesPlan | undefined;
          if (files === "1") {
            const planned = await admin.planDelete(id);
            if (!planned.ok) return refused(planned);
            plan = planned.plan;
          }
          const r = await admin.remove(id);
          if (!r.ok) return refused(r);
          const status = await settleOf(id, "gone");
          if (plan === undefined) return done(`removed project ${auditId(id)}`, { status });
          const removedBut = "the project is removed from the node, but its files were not deleted";
          // The remove is done whatever comes of the delete: its line is written before the delete is tried.
          options.audit(`${who} removed project ${auditId(id)}`);
          if (status !== "gone") {
            return refused({
              ok: false,
              status: 409,
              code: "files_not_deleted",
              message: `${removedBut}: the node was not done with it in time; delete ${plan.root} by hand`,
            });
          }
          const d = await admin.deleteFiles(plan);
          if (!d.ok) return refused({ ...d, message: `${removedBut}: ${d.message}` });
          const worktrees = d.deleted.length - 1;
          return done(
            `deleted the files of removed project ${auditId(id)} from the node's disk: its folder${worktrees > 0 ? ` and ${worktrees} worktree${worktrees === 1 ? "" : "s"}` : ""}`,
            { status, deleted: d.deleted },
          );
        }
        case "GET /v1/projects/{id}/settings": {
          const r = await admin.settings(id);
          if (!r.ok) return refused(r);
          const { ok: _ok, ...view } = r;
          return json(200, { ok: true, ...view });
        }
        case "POST /v1/projects/{id}/task-sources": {
          const body = parseStrict(taskSourcesBody, request.body);
          if (!body) return bad();
          const r = await admin.setTaskSources(id, body);
          if (!r.ok) return refused(r);
          const { ok: _ok, ...view } = r;
          return done(`changed the task sources of ${auditId(id)}`, view);
        }
        case "POST /v1/projects/{id}/serve-start": {
          // The rules are checked by the admin, as the parser of the config reads them.
          const body = parseStrict(serveStartBody, request.body);
          if (!body) return bad();
          const r = await admin.setServeStart(id, body);
          if (!r.ok) return refused(r);
          const { ok: _ok, ...view } = r;
          return done(`changed the serve.start rules of ${auditId(id)}`, view);
        }
        default:
          return fail(404, "not_found", "No such thing.");
      }
    } catch (error) {
      // Answered as any failure is (500, redacted); the line names no message, which may hold a path.
      options.audit(`${who} was refused: failed (${what})`);
      throw error;
    }
  };

  /**
   * The plugins of a project (TASK-PC62). Every step but trust changes data only; trust records whether the call
   * came from this machine or which device made it. A secret's value is never echoed and never in the audit.
   */
  const pluginRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const plugins = options.plugins;
    if (!plugins) return fail(404, "not_found", "This node does not manage plugins.");
    const id = params.id ?? "";
    const plugin = params.plugin ?? "";
    if (!PROJECT_ID_PATTERN.test(id)) return fail(404, "unknown_project", NO_PROJECT);
    if (params.plugin !== undefined && !PLUGIN_ID_PATTERN.test(plugin)) {
      return fail(404, "plugin_not_found", "No such plugin.");
    }
    const who = callerOf(device, request);
    const caller = () => ({
      local: isLocalCall(request),
      device: isLocal(device) ? "local" : device.id,
    });
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) {
        options.audit(
          `${who} was refused: ${r.code} (${plugin ? `plugin ${plugin}` : "the secrets"} of ${auditId(id)})`,
        );
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`, id);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/projects/{id}/plugins":
        return answer(await plugins.list(id));
      case "POST /v1/projects/{id}/plugins": {
        const body = parseStrict(addPluginBody, request.body);
        if (!body || (body.git === undefined) === (body.folder === undefined)) return bad();
        const r = await plugins.add(id, body as AddPluginBody);
        return answer(
          r,
          r.ok
            ? `added plugin ${r.plugin.id} (${r.plugin.from}) as a task source; not trusted`
            : undefined,
        );
      }
      case "DELETE /v1/projects/{id}/plugins/{plugin}":
        return answer(await plugins.remove(id, plugin, caller()), `removed plugin ${plugin}`);
      case "POST /v1/projects/{id}/plugins/{plugin}/update": {
        // With a version: the person updates to what the node offers (part 4); without: look for something newer.
        const to = parseStrict(updateToBody, request.body ?? "{}");
        if (to) {
          const r = await plugins.updateTo(id, plugin, to, caller());
          return answer(
            r,
            r.ok
              ? `updated plugin ${plugin} to ${to.version} (${r.plugin.from}); allowed ${to.allow.length === 0 ? "no added permission" : to.allow.join(", ")}`
              : undefined,
          );
        }
        const body = parseStrict(updatePluginBody, request.body ?? "{}");
        if (!body) return bad();
        const r = await plugins.update(id, plugin, body.ref);
        return answer(
          r,
          r.ok
            ? r.plugin.update !== undefined
              ? `found ${r.plugin.update.version} of plugin ${plugin}; not updated`
              : r.plugin.api === 2 && r.plugin.state === "trusted"
                ? `looked for an update of plugin ${plugin}: none`
                : `updated plugin ${plugin} to ${r.plugin.from}`
            : undefined,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/permissions": {
        const body = parseStrict(permissionsBody, request.body);
        if (!body) return bad();
        return answer(
          await plugins.permissions(id, plugin, body.off, caller()),
          `set the permissions of plugin ${plugin}: ${body.off.length === 0 ? "all granted" : `off ${body.off.join(", ")}`}`,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/options": {
        const body = parseStrict(optionsBody, request.body);
        if (!body) return bad();
        return answer(
          await plugins.options(id, plugin, body.options),
          `changed the options of plugin ${plugin}`,
        );
      }
      case "GET /v1/projects/{id}/secrets":
        return answer(await plugins.secrets(id));
      case "POST /v1/projects/{id}/secrets": {
        const body = parseStrict(secretBody, request.body);
        if (!body || (body.value !== undefined && body.from !== undefined)) return bad();
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        return answer(
          await plugins.setSecret(
            id,
            {
              name: body.name,
              ...(body.value === undefined ? {} : { value: body.value }),
              ...(body.from === undefined ? {} : { from: body.from }),
              ...(body.expires_at === undefined ? {} : { expires_at: body.expires_at }),
              ...(body.agents === undefined ? {} : { agents: body.agents }),
            },
            by,
          ),
          body.from === "github"
            ? `set the secret ${body.name} from the node's GitHub sign-in`
            : `${body.value === undefined ? "changed" : "set"} the secret ${body.name}`,
        );
      }
      case "DELETE /v1/projects/{id}/secrets/{name}": {
        const name = params.name ?? "";
        if (!SECRET_NAME.test(name)) return fail(404, "not_found", "No such secret.");
        return answer(await plugins.removeSecret(id, name), `removed the secret ${name}`);
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/trust": {
        const body = parseStrict(trustBody, request.body);
        if (!body) return bad();
        const r = await plugins.trust(id, plugin, body.hashes, caller(), body.off);
        return answer(
          r,
          `trusted plugin ${plugin} (code ${body.hashes.tree.slice(0, 12)})${body.off?.length ? `; off ${body.off.join(", ")}` : ""}`,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/untrust":
        return answer(await plugins.untrust(id, plugin, caller()), `untrusted plugin ${plugin}`);
      case "GET /v1/projects/{id}/plugins/doctor":
        return answer(await plugins.doctor(id));
      case "GET /v1/projects/{id}/plugins/{plugin}/auth":
        return answer(await plugins.auth.view(plugin, id));
      case "POST /v1/projects/{id}/plugins/{plugin}/secrets": {
        const body = parseStrict(pluginSecretBody, request.body);
        if (!body) return bad();
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        return answer(
          await plugins.auth.setSecret(plugin, id, body.field, body.value, by),
          `set the secret ${body.field} of plugin ${plugin}`,
        );
      }
      case "DELETE /v1/projects/{id}/plugins/{plugin}/secrets/{field}": {
        const field = params.field ?? "";
        if (!AUTH_NAME.test(field)) return fail(404, "not_found", "No such secret.");
        const r = await plugins.auth.removeSecret(plugin, id, field);
        return answer(
          r,
          r.ok && r.removed ? `removed the secret ${field} of plugin ${plugin}` : undefined,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/start": {
        const name = params.name ?? "";
        if (!AUTH_NAME.test(name)) return fail(404, "not_found", "No such sign-in.");
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        return answer(
          await plugins.auth.signIn(plugin, id, name, by),
          `started the sign-in ${name} of plugin ${plugin}`,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/sign-out": {
        const name = params.name ?? "";
        if (!AUTH_NAME.test(name)) return fail(404, "not_found", "No such sign-in.");
        const r = await plugins.auth.signOut(plugin, id, name);
        return answer(
          r,
          r.ok && r.removed ? `signed out of ${name} of plugin ${plugin}` : undefined,
        );
      }
      case "POST /v1/projects/{id}/plugins/{plugin}/sign-ins/{name}/client": {
        const name = params.name ?? "";
        if (!AUTH_NAME.test(name)) return fail(404, "not_found", "No such sign-in.");
        const body = parseStrict(signInClientBody, request.body);
        if (!body) return bad();
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        return answer(
          await plugins.auth.setClient(plugin, id, name, body, by),
          `changed the OAuth app of the sign-in ${name} of plugin ${plugin}`,
        );
      }
      case "POST /v1/projects/{id}/sources/{source}/policies": {
        const source = params.source ?? "";
        if (!SOURCE_NAME_PATTERN.test(source))
          return fail(404, "not_found", "No such task source.");
        const body = parseStrict(policyBody, request.body);
        if (!body) return bad();
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        const r = await plugins.policies(id, source, body as PolicyBody, by);
        return answer(
          r,
          r.ok
            ? `changed the policies of the task source ${source}: ${Object.keys(body)
                .filter((k) => (body as Record<string, unknown>)[k] !== undefined)
                .join(", ")}`
            : undefined,
        );
      }
      case "POST /v1/projects/{id}/source-query/fields": {
        const body = parseStrict(queryFieldsBody, request.body);
        if (!body) return bad();
        return answer(await plugins.queryFields(id, body as SourceQueryTarget));
      }
      case "POST /v1/projects/{id}/source-query/values": {
        const body = parseStrict(queryValuesBody, request.body);
        if (!body) return bad();
        const { field, q, ...rest } = body;
        return answer(await plugins.queryValues(id, rest as SourceQueryTarget, field, q ?? ""));
      }
      case "POST /v1/projects/{id}/source-query/count": {
        const body = parseStrict(queryCountBody, request.body);
        if (!body) return bad();
        const { where, ...rest } = body;
        return answer(await plugins.count(id, rest as SourceQueryTarget, where));
      }
      case "POST /v1/projects/{id}/sources/{source}/selection": {
        const source = params.source ?? "";
        if (!SOURCE_NAME_PATTERN.test(source))
          return fail(404, "not_found", "No such task source.");
        const body = parseStrict(selectionBody, request.body);
        if (!body) return bad();
        const empty = (body.where?.length ?? 0) + (body.order?.length ?? 0) === 0;
        const r = await plugins.selection(
          id,
          source,
          empty ? undefined : (body as unknown as StoredSelection),
        );
        return answer(
          r,
          r.ok
            ? empty
              ? `took away the selection of the task source ${source}`
              : `changed the selection of the task source ${source}: ${body.where?.length ?? 0} conditions, ${body.order?.length ?? 0} sort keys`
            : undefined,
        );
      }
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  /**
   * The node's MCP connectors (TASK-YX58): its catalog, the person's approvals, its secrets and a project's grants.
   * Listing a stdio connector's tools starts its program; the approval records the device and only what was shown.
   * A secret's value is never echoed and never in the audit.
   */
  /** The plugin catalog (TASK-Y5R7): the node's copy, read only; a picture only by a hash the copy names. */
  const catalogRoute = async (
    key: RouteKey,
    request: WebRequest,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const api = source.catalog?.();
    if (!api) return fail(404, "not_found", "This node has no plugin catalog.");
    const plugin = params.plugin ?? "";
    if (params.plugin !== undefined && !PLUGIN_ID_PATTERN.test(plugin)) {
      return fail(404, "not_found", "No such plugin in the plugin catalog.");
    }
    const answer = <T extends object>(r: AdminResult<T>) => {
      if (!r.ok) return fail(r.status, r.code, redactText(r.message));
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/catalog":
        return answer(await api.list());
      case "GET /v1/node/catalog/{plugin}":
        return answer(await api.plugin(plugin));
      case "GET /v1/node/catalog/{plugin}/text":
        return answer(
          await api.text(plugin, request.query.get("file"), request.query.get("version")),
        );
      case "GET /v1/node/catalog-assets/{sha256}":
        return answer(await api.image(params.sha256 ?? ""));
    }
    return fail(404, "not_found", "No such route.");
  };

  /** The plugins installed on the node (TASK-Y5R7): what `kodel plugin install|trust|enable|disable` do. */
  const installedRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const installed = options.installed;
    if (!installed) return fail(404, "not_found", "This node does not manage plugins.");
    const plugin = params.plugin ?? "";
    const project = params.project ?? "";
    if (params.plugin !== undefined && !PLUGIN_ID_PATTERN.test(plugin)) {
      return fail(404, "plugin_not_found", "No such plugin.");
    }
    if (params.project !== undefined && !PROJECT_ID_PATTERN.test(project)) {
      return fail(404, "unknown_project", NO_PROJECT);
    }
    const who = callerOf(device, request);
    const caller = { local: isLocalCall(request), device: isLocal(device) ? "local" : device.id };
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string, at?: string) => {
      if (!r.ok) {
        options.audit(
          `${who} was refused: ${r.code} (${plugin ? `plugin ${plugin}` : "the installed plugins"})`,
        );
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`, at);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/plugins/installed":
        return answer(await installed.list());
      case "GET /v1/node/plugins/installed/{plugin}":
        return answer(await installed.one(plugin));
      case "POST /v1/node/plugins/installed": {
        const body = parseStrict(installBody, request.body);
        if (!body) return bad();
        const r = await installed.install(body, caller);
        return answer(
          r,
          r.ok ? `installed plugin ${r.plugin.plugin} (${r.plugin.from}); not trusted` : undefined,
        );
      }
      case "POST /v1/node/catalog/{plugin}/install": {
        const body = parseStrict(catalogInstallBody, request.body);
        if (!body) return bad();
        const r = await installed.fromCatalog(plugin, body, caller);
        return answer(
          r,
          r.ok
            ? `installed plugin ${plugin} ${r.plugin.version ?? ""} from the plugin catalog, trusted (code ${r.plugin.shown?.tree.slice(0, 12) ?? "?"})${body.projects.length === 0 ? "" : `; on in ${body.projects.map((p) => p.project).join(", ")}`}`
            : undefined,
        );
      }
      case "DELETE /v1/node/plugins/installed/{plugin}":
        return answer(
          await installed.remove(plugin, caller),
          `removed plugin ${plugin} from the node`,
        );
      case "POST /v1/node/plugins/installed/{plugin}/trust": {
        const body = parseStrict(installedTrustBody, request.body);
        if (!body) return bad();
        return answer(
          await installed.trust(plugin, body, caller),
          `trusted plugin ${plugin} on the node (code ${body.shown.tree.slice(0, 12)})${body.off?.length ? `; off ${body.off.join(", ")}` : ""}`,
        );
      }
      case "POST /v1/node/plugins/installed/{plugin}/untrust":
        return answer(await installed.untrust(plugin, caller), `untrusted plugin ${plugin}`);
      case "POST /v1/node/plugins/installed/{plugin}/permissions": {
        const body = parseStrict(installedOffBody, request.body);
        if (!body) return bad();
        return answer(
          await installed.permissions(plugin, body.off, caller),
          `set the permissions of plugin ${plugin}: ${body.off.length === 0 ? "all granted" : `off ${body.off.join(", ")}`}`,
        );
      }
      case "POST /v1/node/plugins/installed/{plugin}/options": {
        const body = parseStrict(installedOptionsBody, request.body);
        if (!body) return bad();
        return answer(
          await installed.options(plugin, body.options, caller),
          `changed the node's options of plugin ${plugin}`,
        );
      }
      case "POST /v1/node/plugins/installed/{plugin}/update": {
        const body = parseStrict(installedUpdateBody, request.body);
        if (!body) return bad();
        return answer(
          await installed.update(plugin, body, caller),
          `updated plugin ${plugin} (code ${body.shown.tree.slice(0, 12)})`,
        );
      }
      case "GET /v1/node/plugins/installed/{plugin}/sidecar":
        return answer(await installed.sidecar(plugin));
      case "POST /v1/node/plugins/installed/{plugin}/sidecar": {
        const body = parseStrict(sidecarStartBody, request.body);
        if (!body) return bad();
        // the install says itself in the journal as it starts and ends, with who started it
        return answer(await installed.sidecarStart(plugin, body, caller));
      }
      case "POST /v1/node/plugins/installed/{plugin}/sidecar/cancel":
        // the install says in the journal that it was cancelled, once it has stopped
        return answer(await installed.sidecarCancel(plugin));
      case "POST /v1/node/plugins/installed/{plugin}/projects/{project}": {
        const body = parseStrict(installedEnableBody, request.body);
        if (!body) return bad();
        return answer(
          await installed.enable(plugin, project, body, caller),
          `turned on ${body.parts.join(", ")} of plugin ${plugin}`,
          project,
        );
      }
      case "DELETE /v1/node/plugins/installed/{plugin}/projects/{project}": {
        const named = request.query.get("parts");
        const parts = named === null ? undefined : named.split(",").filter((p) => p !== "");
        if (parts?.some((p) => !(PART_NAMES as readonly string[]).includes(p))) return bad();
        return answer(
          await installed.disable(
            plugin,
            project,
            parts as (typeof PART_NAMES)[number][] | undefined,
            caller,
          ),
          `turned off ${parts?.join(", ") ?? "every part"} of plugin ${plugin}`,
          project,
        );
      }
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  /** The feedback to the kodel developers (`docs/feedback.md`): the person's; the audit says which, never what. */
  const feedbackRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const feedback = source.feedback?.();
    if (!feedback) return fail(404, "not_found", "This node sends no feedback.");
    const id = params.request ?? "";
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) return fail(r.status, r.code, r.message);
      if (line) options.audit(`${callerOf(device, request)} ${line}`);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...redactAll(view, redactText) });
    };
    const bad = () => fail(400, "bad_request", "The request does not say what to send.");
    switch (key) {
      case "GET /v1/node/feedback":
        return answer(await feedback.list(request.query.get("look") === "1"));
      case "POST /v1/node/feedback": {
        const body = parseStrict(feedbackBody, request.body);
        if (!body) return bad();
        const { draft, ...rest } = body;
        const sent = await feedback.send({ ...rest, ...(draft === undefined ? {} : { draft }) });
        return answer(
          sent,
          sent.ok ? `sent feedback ${sent.request.id} to the kodel developers` : undefined,
        );
      }
      case "DELETE /v1/node/feedback/drafts/{draft}":
        return answer(await feedback.discard(params.draft ?? ""), "discarded a draft of feedback");
      case "GET /v1/node/feedback/{request}":
        return answer(await feedback.open(id));
      case "DELETE /v1/node/feedback/{request}":
        return answer(await feedback.remove(id), `deleted feedback ${id}`);
      case "POST /v1/node/feedback/{request}/messages": {
        const body = parseStrict(feedbackReplyBody, request.body);
        if (!body) return bad();
        return answer(await feedback.reply(id, body.text), `replied in feedback ${id}`);
      }
    }
    return fail(404, "not_found", "No such thing.");
  };

  /**
   * The plugins developed on the node (TASK-YX58): what `kodel plugin dev|diff|accept|versions` do, and the
   * conversations with the agent that develops one. The person's: an acceptance names the device.
   */
  const pluginDevRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const dev = source.pluginDev?.();
    if (!dev) return fail(404, "not_found", "This node develops no plugin.");
    const plugin = params.plugin ?? "";
    const session = params.session ?? "";
    if (params.plugin !== undefined && !PLUGIN_ID_PATTERN.test(plugin)) {
      return fail(404, "plugin_not_found", "No such plugin.");
    }
    const who = callerOf(device, request);
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) {
        options.audit(
          `${who} was refused: ${r.code} (${plugin ? `plugin ${plugin}` : "the plugins"})`,
        );
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...redactAll(view, redactText) });
    };
    const clean = <T>(value: T): T => redactAll(value, redactText);
    try {
      switch (key) {
        case "GET /v1/node/plugins/proposals":
          return answer(await dev.proposals());
        case "DELETE /v1/node/plugins/proposals/{proposal}": {
          const proposal = params.proposal ?? "";
          if (!/^pp_[0-9a-f]{12}$/.test(proposal))
            return fail(404, "not_found", "No such proposal.");
          return answer(
            await dev.dismissProposal(proposal),
            `was done with the proposal ${proposal} of a plugin`,
          );
        }
        case "GET /v1/node/plugins/dev":
          return answer(await dev.list());
        case "POST /v1/node/plugins/dev": {
          const body = parseStrict(devPluginCreateBody, request.body);
          if (!body) return bad();
          return answer(await dev.create(body), `started plugin ${body.id} on the node`);
        }
        case "GET /v1/node/plugins/dev/{plugin}":
          return answer(await dev.check(plugin));
        case "POST /v1/node/plugins/dev/{plugin}/accept": {
          const body = parseStrict(devPluginAcceptBody, request.body);
          if (!body) return bad();
          const via = isLocal(device)
            ? ({ kind: "local" } as const)
            : ({ kind: "device", device: device.id } as const);
          const r = await dev.accept(plugin, body, via);
          return answer(
            r,
            r.ok
              ? `accepted plugin ${plugin} v${r.version.version} (${r.version.commit.slice(0, 12)})`
              : undefined,
          );
        }
        case "GET /v1/node/plugins/dev/{plugin}/versions":
          return answer(await dev.versions(plugin));
        case "POST /v1/node/plugins/dev/{plugin}/restore": {
          const body = parseStrict(devPluginRestoreBody, request.body);
          if (!body) return bad();
          return answer(
            await dev.restore(plugin, body.version),
            `put v${body.version} of plugin ${plugin} back into its working folder`,
          );
        }
        case "GET /v1/node/plugins/dev/{plugin}/sessions":
          return json(200, {
            ok: true,
            sessions: clean(await (await dev.sessions(plugin)).list()),
          });
        case "POST /v1/node/plugins/dev/{plugin}/sessions": {
          const body = parseStrict(devSessionStartBody, request.body);
          if (!body) return bad();
          const started = await (await dev.sessions(plugin)).start({ text: body.text });
          options.audit(
            `${who} started a session on plugin ${plugin} (${body.text.length} characters)`,
          );
          return json(200, { ok: true, session: clean(started) });
        }
        case "GET /v1/node/plugins/dev/{plugin}/sessions/{session}":
          return json(200, {
            ok: true,
            session: clean(await (await dev.sessions(plugin)).get(session)),
          });
        case "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/send": {
          const body = parseStrict(devSessionStartBody, request.body);
          if (!body) return bad();
          await (await dev.sessions(plugin)).send(session, { text: body.text });
          options.audit(
            `${who} sent a message to the session ${session} of plugin ${plugin} (${body.text.length} characters)`,
          );
          return json(200, { ok: true });
        }
        case "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt":
          await (await dev.sessions(plugin)).interrupt(session);
          options.audit(`${who} interrupted the session ${session} of plugin ${plugin}`);
          return json(200, { ok: true });
        case "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/stop":
          await (await dev.sessions(plugin)).stop(session);
          options.audit(`${who} stopped the session ${session} of plugin ${plugin}`);
          return json(200, { ok: true });
        default:
          return fail(404, "not_found", "No such thing.");
      }
    } catch (error) {
      if (error instanceof ManagerError) {
        return fail(error.status, error.code, redactText(error.message));
      }
      throw error;
    }
  };

  const voiceRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const who = callerOf(device, request);
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    if (key === "GET /v1/managers/{manager}/voice/talks") {
      const talks = options.talks;
      const manager = params.manager ?? "";
      const list = options.source.managers?.();
      if (talks === undefined || list === undefined) return json(200, { ok: true, lines: [] });
      try {
        await list.get(manager);
      } catch {
        return fail(404, "not_found", "There is no such conversation.");
      }
      const lines = await talks.read(manager);
      return json(200, { ok: true, lines: lines.slice(-TALK_LINES_SHOWN) });
    }
    const voice = options.voice;
    if (!voice) return fail(404, "not_found", "This node has no voice.");
    const provider = params.provider ?? "";
    if (params.provider !== undefined && !VOICE_PROVIDER.test(provider)) {
      return fail(404, "voice_provider_not_found", "No such voice provider.");
    }
    const answer = <T extends object>(
      r: ({ ok: true } & T) | { ok: false; status: number; code: string; message: string },
      line?: string,
    ) => {
      if (!r.ok) {
        options.audit(`${who} was refused: ${r.code} (voice${provider ? ` ${provider}` : ""})`);
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/voice":
        return answer(await voice.settings());
      case "DELETE /v1/node/voice/{provider}":
        return answer(await voice.remove(provider), `removed the voice provider ${provider}`);
      case "POST /v1/node/voice/{provider}/sample": {
        const body = parseStrict(voiceSampleBody, request.body);
        if (!body) return bad();
        return answer(await voice.sample(provider, body.voice, body.key));
      }
      case "POST /v1/node/voice/{provider}/models": {
        const body = parseStrict(voiceModelsBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(await voice.models(provider, body.key));
      }
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  const dictationRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const dictation = options.dictation;
    if (!dictation) return fail(404, "not_found", "This node has no dictation.");
    const who = callerOf(device, request);
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const id = params.recording ?? "";
    if (params.recording !== undefined && !DICTATION_ID.test(id))
      return fail(404, "dictation_session_not_found", "No such recording.");
    const answer = <T extends object>(
      r: ({ ok: true } & T) | { ok: false; status: number; code: string; message: string },
      line?: string,
    ) => {
      if (!r.ok) {
        options.audit(`${who} was refused: ${r.code} (dictation)`);
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/dictation":
        return answer(await dictation.settings());
      case "POST /v1/node/dictation": {
        const body = parseStrict(dictationBody, request.body);
        if (!body) return bad();
        return answer(
          await dictation.save({
            ...(body.engine === undefined ? {} : { engine: body.engine }),
            ...(body.language === undefined ? {} : { language: body.language }),
            ...(body.model === undefined ? {} : { model: body.model }),
            ...(body.max_seconds === undefined ? {} : { max_seconds: body.max_seconds }),
            ...(body.local === undefined ? {} : { local: body.local }),
          }),
          "changed the dictation settings",
        );
      }
      case "POST /v1/node/dictation/check": {
        const body = parseStrict(dictationCheckBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(await dictation.check(body.engine));
      }
      case "POST /v1/dictation": {
        const body = parseStrict(dictationStartBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(await dictation.start(body.language));
      }
      case "POST /v1/dictation/{recording}/audio": {
        const body = parseStrict(dictationAudioBody, request.body);
        if (!body) return bad();
        return answer(dictation.audio(id, new Uint8Array(Buffer.from(body.pcm, "base64"))));
      }
      case "POST /v1/dictation/{recording}/finish": {
        // Only that a recording was turned into text goes to the audit: never what it said.
        const r = await dictation.finish(id);
        return answer(r, r.ok ? "dictated a message" : undefined);
      }
      case "DELETE /v1/dictation/{recording}":
        return answer(dictation.cancel(id));
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  const mcpAccessRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const access = options.mcpAccess;
    if (!access) return fail(404, "not_found", "This node serves no MCP access.");
    const who = callerOf(device, request);
    const id = params.token ?? "";
    if (params.token !== undefined && !/^[0-9a-f]{12}$/.test(id))
      return fail(404, "token_not_found", "No such token.");
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) {
        options.audit(`${who} was refused: ${r.code} (MCP access)`);
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/mcp-access":
        return answer(await access.view());
      case "POST /v1/node/mcp-tokens": {
        const body = parseStrict(mcpTokenBody, request.body);
        if (!body) return bad();
        const made = await access.add({
          name: body.name,
          rights: body.rights,
          projects: body.projects,
        });
        return answer(
          made,
          made.ok ? `made MCP token ${made.info.id} "${plain(made.info.name)}"` : undefined,
        );
      }
      case "POST /v1/node/mcp-tokens/{token}": {
        const body = parseStrict(mcpTokenChange, request.body);
        if (!body) return bad();
        return answer(
          await access.update(id, {
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.rights === undefined ? {} : { rights: body.rights }),
            ...(body.projects === undefined ? {} : { projects: body.projects }),
          }),
          `changed MCP token ${id}`,
        );
      }
      case "DELETE /v1/node/mcp-tokens/{token}":
        return answer(await access.revoke(id), `revoked MCP token ${id}`);
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  /**
   * The settings of the node and its projects (TASK-9W9E): read, changed from a settings screen, and a manager's
   * proposal accepted (with the person's edits) or discarded from its card. A credential's value comes in a body and
   * goes to its store; no audit line, answer or note carries it.
   */
  /** The skills agents proposed (`docs/skills.md`, "Proposals"): only a person accepts or drops one, here. */
  const skillProposalRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const proposals = options.skillProposals;
    if (!proposals) return fail(404, "not_found", "This node keeps no proposals of skills.");
    const who = callerOf(device, request);
    try {
      switch (key) {
        case "GET /v1/skills/proposals":
          // `current` is read from the folders as they are (a repository's working copy): redacted like every read.
          return json(200, {
            ok: true,
            proposals: redactDeep(await proposals.list(), (t) => redactText(t)),
          });
        case "POST /v1/skills/proposals/{proposal}/accept": {
          const done = await proposals.accept(params.proposal ?? "");
          options.audit(`${who} accepted the skill proposal ${params.proposal ?? ""}: ${done.ref}`);
          return json(200, { ok: true, ...done });
        }
        case "POST /v1/skills/proposals/{proposal}/discard": {
          if (!(await proposals.discard(params.proposal ?? ""))) {
            return fail(404, "not_found", "There is no such skill proposal.");
          }
          options.audit(`${who} dropped the skill proposal ${params.proposal ?? ""}`);
          return json(200, { ok: true });
        }
        default:
          return fail(404, "not_found", "No such thing.");
      }
    } catch (error) {
      if (error instanceof KodelError) return fail(409, "refused", redactText(error.message));
      throw error;
    }
  };

  /** Usage data: no body is logged or kept, and the answer says only whether to go on, try later or stop. */
  const telemetryRoute = async (key: RouteKey, request: WebRequest): Promise<WebResponse> => {
    const { telemetry } = options;
    if (!telemetry) return fail(404, "not_found", "This node collects no usage data.");
    if (key === "GET /v1/telemetry") {
      return json(200, { ok: true, usage: await telemetry.status() });
    }
    let body: unknown;
    try {
      body = JSON.parse(request.body ?? "");
    } catch {
      return fail(400, "bad_request", "The request is not JSON.");
    }
    if (key === "POST /v1/telemetry/events") {
      return json(200, { ok: true, result: await telemetry.relay(body) });
    }
    const id = (body as { install_id?: unknown } | null)?.install_id;
    return (await telemetry.forget(id))
      ? json(200, { ok: true })
      : fail(400, "bad_request", "Name the ID to delete as install_id.");
  };

  const settingsRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const settings = options.settings;
    if (!settings) return fail(404, "not_found", "This node serves no settings.");
    const who = callerOf(device, request);
    const bad = (why = "The request does not say what to change, or not as this node reads it.") =>
      fail(400, "bad_request", why);
    const refusal = (error: unknown): WebResponse => {
      if (!(error instanceof KodelError)) throw error;
      const status =
        error.code === "SETTINGS_CHANGED"
          ? 409
          : error.code === "SETTINGS_INVALID"
            ? 422
            : error.code === "SETTINGS_NOT_ON_NODE"
              ? 404
              : error.code === "SETTINGS_WRITE_FAILED"
                ? 500
                : 400;
      options.audit(`${who} was refused: ${error.code} (settings)`);
      return json(status, {
        ok: false,
        code: error.code.toLowerCase(),
        message: redactText(error.message),
        ...(error.code === "SETTINGS_CHANGED" ? { changed: error.details?.changed ?? [] } : {}),
        ...(typeof error.details?.reason === "string" ? { reason: error.details.reason } : {}),
      });
    };
    const names = (list: readonly { setting: string }[]) => list.map((c) => c.setting).join(", ");
    /** The card's note: ids, whether each line was changed or left out, and a value only of a switch, a choice or a number. */
    const noteOf = (
      via: string | undefined,
      proposal: import("@kodel-ai/pipeline-core/settings").SettingsProposal,
    ) => {
      const card = cardOfVia(via);
      if (card === undefined) return;
      const decision = proposal.decision;
      if (decision === undefined || decision.outcome === "replaced") return;
      const applied = new Map(decision.applied.map((a) => [a.setting, a]));
      const rows = proposal.lines
        .filter((line) => line.kind !== "plate")
        .map((line) => {
          const def = resolveSetting(line.setting)?.def;
          const value = applied.get(line.setting)?.to;
          const plainValue =
            def !== undefined &&
            ["switch", "choice", "number"].includes(def.control.kind) &&
            (typeof value === "boolean" || typeof value === "number" || typeof value === "string")
              ? { to: typeof value === "string" ? value.slice(0, 100) : value }
              : {};
          return {
            setting: line.setting,
            edited: decision.edited.includes(line.setting),
            dropped: decision.dropped.includes(line.setting),
            ...plainValue,
          };
        });
      const note = checkCardNote({
        card,
        kind: "settings",
        outcome: decision.outcome,
        proposal: proposal.id,
        ...(proposal.project === undefined ? {} : { project: proposal.project }),
        rows,
        at: decision.at,
      });
      if (!note.ok) return;
      void (async () => {
        const told = await source.managers?.()?.note(note.value);
        if (told === "told" || told === "kept") {
          options.audit(
            `told the manager that showed card ${card} of ${decision.outcome} ${proposal.id} (${told})`,
          );
        }
      })().catch(() => undefined);
    };
    try {
      switch (key) {
        case "GET /v1/settings": {
          const scope = request.query.get("scope");
          if (scope !== "node" && scope !== "project")
            return bad("Say the scope: node or project.");
          const project = request.query.get("project") ?? undefined;
          const section = request.query.get("section") ?? undefined;
          const views = await settings.view({
            scope,
            ...(project === undefined ? {} : { project }),
            ...(section === undefined ? {} : { section }),
          });
          const interrupted = await settings.interrupted({
            scope,
            ...(project === undefined ? {} : { project }),
          });
          return json(200, {
            ok: true,
            settings: views,
            ...(interrupted === undefined ? {} : { interrupted }),
          });
        }
        case "POST /v1/settings": {
          const body = parseStrict(settingsChangeBody, request.body);
          if (!body) return bad();
          const applied = await settings.change({
            scope: body.scope,
            ...(body.project === undefined ? {} : { project: body.project }),
            ...(body.values === undefined ? {} : { values: body.values }),
            ...(body.credentials === undefined ? {} : { credentials: body.credentials }),
            ...(body.follow?.bring_pipelines === undefined
              ? {}
              : { follow: { bring_pipelines: body.follow.bring_pipelines } }),
            by: who,
            via: "settings",
          });
          options.audit(`${who} changed settings in Settings: ${names(applied)}`, body.project);
          return json(200, { ok: true, applied });
        }
        case "GET /v1/settings/proposals":
          return json(200, { ok: true, proposals: await settings.proposals() });
        case "GET /v1/settings/proposals/{proposal}": {
          const view = await settings.proposal(params.proposal ?? "");
          if (view === undefined)
            return fail(404, "not_found", "There is no such settings proposal.");
          return json(200, { ok: true, proposal: view });
        }
        case "POST /v1/settings/proposals/{proposal}/accept": {
          const body = parseStrict(settingsAcceptBody, request.body);
          if (!body) return bad();
          const { proposal, applied } = await settings.accept(params.proposal ?? "", {
            ...(body.overrides === undefined ? {} : { overrides: body.overrides }),
            ...(body.dropped === undefined ? {} : { dropped: body.dropped }),
            ...(body.credentials === undefined ? {} : { credentials: body.credentials }),
            ...(body.seen === undefined ? {} : { seen: body.seen }),
            by: who,
            ...(cardOfVia(body.via) === undefined
              ? { via: "settings" }
              : { via: body.via as string }),
          });
          options.audit(
            `${who} accepted settings ${proposal.id}${cardOfVia(body.via) === undefined ? " in Settings" : " from a card"}: ${names(applied) || "nothing applied"}`,
            proposal.project,
          );
          noteOf(body.via, proposal);
          return json(200, { ok: true, applied, proposal: await settings.proposal(proposal.id) });
        }
        case "POST /v1/settings/proposals/{proposal}/discard": {
          const body = parseStrict(settingsDiscardBody, request.body ?? "{}");
          if (!body) return bad();
          const proposal = await settings.discard(params.proposal ?? "", who);
          options.audit(
            `${who} discarded settings ${proposal.id}${cardOfVia(body.via) === undefined ? "" : " from a card"}`,
            proposal.project,
          );
          noteOf(body.via, proposal);
          return json(200, { ok: true, proposal: await settings.proposal(proposal.id) });
        }
        default:
          return fail(404, "not_found", "No such thing.");
      }
    } catch (error) {
      return refusal(error);
    }
  };

  /**
   * The node's sandbox, its registry sign-ins and the workspace setups (TASK-8K3T). The audit names what changed and
   * never a password: the body of a sign-in is not written anywhere but the node's secrets.
   */
  const sandboxRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const sandbox = options.sandbox;
    if (!sandbox) return fail(404, "not_found", "This node does not manage its sandbox here.");
    const id = params.id;
    if (id !== undefined && !PROJECT_ID_PATTERN.test(id))
      return fail(404, "unknown_project", NO_PROJECT);
    const who = callerOf(device, request);
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) {
        options.audit(
          `${who} was refused: ${r.code} (the sandbox${id ? ` of ${auditId(id)}` : ""})`,
        );
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`, id);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    const setupSlug = params.setup ?? "";
    const engine = params.engine ?? "";
    if (
      key.startsWith("GET /v1/node/engines/") ||
      key.startsWith("POST /v1/node/engines/") ||
      key.startsWith("DELETE /v1/node/engines/")
    ) {
      const signIn = options.engineSignIn;
      if (!signIn)
        return fail(404, "not_found", "This node does not sign engines in from the window.");
      if (key === "GET /v1/node/engines/{engine}/login") return answer(await signIn.view(engine));
      if (key === "DELETE /v1/node/engines/{engine}/login") {
        return answer(
          await signIn.cancel(engine),
          `stopped the sign-in of ${engine} for the sandbox`,
        );
      }
      const body = parseStrict(engineSignInBody, request.body);
      if (!body) return bad();
      // The line says how, never what was pasted.
      return answer(
        await signIn.start(engine, body),
        `signed ${engine} in for the sandbox (${body.method === "key" ? `a key of ${body.provider}` : body.method})`,
      );
    }
    switch (key) {
      case "GET /v1/node/sandbox":
        return answer(await sandbox.view());
      case "GET /v1/node/registries":
        return answer(await sandbox.registries());
      case "POST /v1/node/registries": {
        const body = parseStrict(registrySignInBody, request.body);
        if (!body) return bad();
        return answer(
          await sandbox.signIn(body.host, body.username, body.password, who),
          `signed the node in to the registry ${body.host} as ${body.username}`,
        );
      }
      case "DELETE /v1/node/registries/{host}":
        return answer(
          await sandbox.signOut(params.host ?? ""),
          `removed the node's sign-in to the registry ${params.host ?? ""}`,
        );
      case "GET /v1/projects/{id}/workspace-setups":
        return answer(await sandbox.setups(id ?? ""));
      case "POST /v1/projects/{id}/workspace-setups": {
        const body = parseStrict(setupBody, request.body);
        if (!body) return bad();
        return answer(
          await sandbox.putSetup(id ?? "", body.setup, { create: true }),
          `added a workspace setup ${String(body.setup.slug ?? "")}`,
        );
      }
      case "POST /v1/projects/{id}/workspace-setups/{setup}": {
        const body = parseStrict(setupBody, request.body);
        if (!body) return bad();
        return answer(
          await sandbox.putSetup(id ?? "", body.setup, { slug: setupSlug }),
          `changed the workspace setup ${setupSlug}`,
        );
      }
      case "POST /v1/projects/{id}/workspace-setups/try": {
        const body = parseStrict(setupBody, request.body);
        if (!body) return bad();
        return answer(
          await sandbox.startTry(id ?? "", body.setup),
          `started a check of the workspace setup ${String(body.setup.slug ?? "")}`,
        );
      }
      case "GET /v1/projects/{id}/workspace-setups/try/{try}":
        return answer(await sandbox.tryView(id ?? "", params.try ?? ""));
      case "DELETE /v1/projects/{id}/workspace-setups/try/{try}":
        return answer(
          await sandbox.stopTry(id ?? "", params.try ?? ""),
          "stopped a check of a workspace setup",
        );
      case "DELETE /v1/projects/{id}/workspace-setups/{setup}":
        return answer(
          await sandbox.removeSetup(id ?? "", setupSlug),
          `removed the workspace setup ${setupSlug}`,
        );
      case "GET /v1/projects/{id}/workspaces/{ws}/setup-log": {
        const tail = Number(request.query.get("tail") ?? "");
        return answer(
          await sandbox.setupLog(
            id ?? "",
            params.ws ?? "",
            Number.isInteger(tail) && tail > 0 ? Math.min(tail, 10_000) : undefined,
          ),
        );
      }
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  const connectorRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const connectors = options.connectors;
    if (!connectors) return fail(404, "not_found", "This node does not manage connectors.");
    const id = params.id;
    const connector = params.connector ?? "";
    if (id !== undefined && !PROJECT_ID_PATTERN.test(id))
      return fail(404, "unknown_project", NO_PROJECT);
    if (params.connector !== undefined && !PLUGIN_ID_PATTERN.test(connector)) {
      return fail(404, "connector_not_found", "No such connector.");
    }
    const who = callerOf(device, request);
    const bad = () =>
      fail(
        400,
        "bad_request",
        "The request does not say what to do, or not as this node reads it.",
      );
    const answer = <T extends object>(r: AdminResult<T>, line?: string) => {
      if (!r.ok) {
        options.audit(
          `${who} was refused: ${r.code} (${connector ? `connector ${connector}` : "the connectors"}${id ? ` of ${auditId(id)}` : ""})`,
        );
        return fail(r.status, r.code, redactText(r.message));
      }
      if (line) options.audit(`${who} ${line}`, id);
      const { ok: _ok, ...view } = r;
      return json(200, { ok: true, ...view });
    };
    switch (key) {
      case "GET /v1/node/connectors":
        return answer(await connectors.list());
      case "POST /v1/node/connectors": {
        const body = parseStrict(connectorPutBody, request.body);
        if (!body) return bad();
        return answer(
          await connectors.put(body.id, entryOfPutBody(body) as never),
          `put connector ${body.id} in the node's catalog; not approved`,
        );
      }
      case "DELETE /v1/node/connectors/{connector}":
        return answer(await connectors.remove(connector), `removed connector ${connector}`);
      case "POST /v1/node/connectors/{connector}/probe": {
        const body = parseStrict(connectorProbeBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(
          await connectors.probe(connector, body.project),
          `listed the tools of connector ${connector}`,
        );
      }
      case "POST /v1/node/connectors/{connector}/approve": {
        const body = parseStrict(connectorApproveBody, request.body);
        if (!body) return bad();
        return answer(
          await connectors.approve(
            connector,
            { config: body.config, tools_hash: body.tools_hash },
            { local: isLocalCall(request), device: isLocal(device) ? "local" : device.id },
            body.project,
          ),
          `approved connector ${connector} (tools ${body.tools_hash.slice(0, 12)})`,
        );
      }
      case "POST /v1/node/connectors/{connector}/unapprove":
        return answer(
          await connectors.unapprove(connector),
          `withdrew the approval of connector ${connector}`,
        );
      case "POST /v1/node/connectors/{connector}/manager": {
        const body = parseStrict(connectorGrantBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(
          await connectors.setManager(connector, body.tools),
          `granted connector ${connector} to the node's manager${body.tools?.length ? ` (${body.tools.join(", ")})` : ""}`,
        );
      }
      case "DELETE /v1/node/connectors/{connector}/manager":
        return answer(
          await connectors.setManager(connector, null),
          `took connector ${connector} from the node's manager`,
        );
      case "GET /v1/node/secrets":
        return answer(await connectors.secrets());
      case "POST /v1/node/secrets": {
        const body = parseStrict(nodeSecretBody, request.body);
        if (!body) return bad();
        const by = isLocal(device) ? "local" : `device ${device.id}`;
        return answer(
          await connectors.setSecret(
            {
              name: body.name,
              value: body.value,
              ...(body.expires_at === undefined ? {} : { expires_at: body.expires_at }),
            },
            by,
          ),
          `set the node's secret ${body.name}`,
        );
      }
      case "DELETE /v1/node/secrets/{name}": {
        const name = params.name ?? "";
        if (!SECRET_NAME.test(name)) return fail(404, "not_found", "No such secret.");
        return answer(await connectors.removeSecret(name), `removed the node's secret ${name}`);
      }
      case "GET /v1/projects/{id}/connectors":
        return answer(await connectors.ofProject(id ?? ""));
      case "POST /v1/projects/{id}/connectors/{connector}/grant": {
        const body = parseStrict(connectorGrantBody, request.body ?? "{}");
        if (!body) return bad();
        return answer(
          await connectors.grant(
            id ?? "",
            connector,
            body.tools,
            isLocalCall(request) || isLocal(device) ? "local" : `device ${device.id}`,
          ),
          `granted connector ${connector}${body.tools?.length ? ` (${body.tools.join(", ")})` : ""}`,
        );
      }
      case "DELETE /v1/projects/{id}/connectors/{connector}/grant":
        return answer(
          await connectors.revoke(
            id ?? "",
            connector,
            isLocalCall(request) || isLocal(device) ? "local" : `device ${device.id}`,
          ),
          `revoked connector ${connector}`,
        );
      default:
        return fail(404, "not_found", "No such thing.");
    }
  };

  /**
   * Stop or go on with the autostart of the node (no `project`) or of one project: what a paired device asks, from this
   * machine or from afar. Only new starts stop; runs go on and resume after a decision. The node reads the registry
   * at its next look (5 s).
   */
  const pauseQueue = async (
    request: WebRequest,
    device: Device,
    project: string | undefined,
  ): Promise<WebResponse> => {
    const autostart = options.autostart;
    if (!autostart) return fail(404, "not_found", "This node keeps no queue to pause.");
    const body = parseStrict(autostartBody, request.body);
    if (!body) return fail(400, "bad_request", "Send {paused: true} or {paused: false}.");
    if (project !== undefined && !source.projects().some((p) => p.id === project)) {
      return fail(404, "unknown_project", "No project is served under this id.");
    }
    const by = isLocal(device) ? "local" : device.name;
    const pause = await autostart({
      ...(project === undefined ? {} : { project }),
      paused: body.paused,
      by,
      at: clock(),
    });
    const what = project === undefined ? "the node's queue" : `the queue of ${auditId(project)}`;
    options.audit(`${whoOf(device, true)} ${body.paused ? "paused" : "resumed"} ${what}`, project);
    return json(200, { ok: true, ...(pause === undefined ? {} : { paused: pause }) });
  };

  /** A project's analyzer (TASK-JVAR): it only annotates, so a paired device reads it and asks for it. */
  const analysisRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
    redact: (text: string) => string,
  ): Promise<WebResponse> => {
    const analysis = options.analysis;
    if (!analysis) return fail(404, "not_found", "This node has no analyzer.");
    const id = params.id ?? "";
    const who = callerOf(device, request);
    try {
      return await analysisAnswer(analysis, key, request, id, params, who, redact);
    } catch (error) {
      if (error instanceof NoSuchProject) {
        return fail(404, "unknown_project", "The node does not serve this project now.");
      }
      throw error;
    }
  };

  const queueRoute = async (
    key: RouteKey,
    request: WebRequest,
    device: Device,
    params: Record<string, string>,
  ): Promise<WebResponse> => {
    const queue = options.queue;
    if (!queue) return fail(404, "not_found", "This node keeps no Queue.");
    const id = params.id ?? "";
    const who = callerOf(device, request);
    try {
      if (key === "GET /v1/projects/{id}/queue") {
        return json(200, { ok: true, queue: await queue.view(id) });
      }
      const body = parseStrict(queueBody, request.body);
      if (!body)
        return fail(400, "bad_request", "The request does not say what to change in the queue.");
      const answer = await queue.change(id, body, { by: "person", who });
      options.audit(
        "op" in body
          ? `${who} changed the queue: ${body.op} ${body.keys.join(", ")}`
          : "autostart" in body
            ? `${who} changed Autostart (${Object.keys(body.autostart).sort().join(", ") || "nothing"})`
            : "dispatcher" in body
              ? `${who} changed the dispatcher (${Object.keys(body.dispatcher).sort().join(", ") || "nothing"})`
              : "retry" in body
                ? `${who} lifted the dispatcher's stop`
                : "pass_limit" in body
                  ? `${who} said to start past the engine's limit`
                  : `${who} turned hold new tasks ${body.hold_new ? "on" : "off"}`,
        id,
      );
      return json(200, { ok: true, queue: answer });
    } catch (error) {
      if (error instanceof NoSuchQueueProject) {
        return fail(404, "unknown_project", "The node does not serve this project now.");
      }
      if (error instanceof QueueChanged)
        return fail(409, "queue_changed", "The queue changed; look again.");
      if (error instanceof KodelError) return fail(409, "refused", redactText(error.message));
      throw error;
    }
  };

  const analysisAnswer = async (
    analysis: AnalyzerService,
    key: RouteKey,
    request: WebRequest,
    id: string,
    params: Record<string, string>,
    who: string,
    redact: (text: string) => string,
  ): Promise<WebResponse> => {
    switch (key) {
      case "GET /v1/projects/{id}/analysis":
        return json(200, { ok: true, analysis: redactAll(await analysis.view(id), redact) });
      case "GET /v1/projects/{id}/analysis/{key}": {
        const taskKey = params.key ?? "";
        if (!TASK_KEY.test(taskKey)) return fail(400, "bad_request", "Which task?");
        return json(200, { ok: true, ...redactAll(await analysis.task(id, taskKey), redact) });
      }
      case "POST /v1/projects/{id}/analysis/stop":
        await analysis.stop(id);
        options.audit(`${who} stopped the analyzer`, id);
        return json(200, { ok: true });
      case "POST /v1/projects/{id}/analysis": {
        const body = parseStrict(analysisBody, request.body);
        if (!body)
          return fail(
            400,
            "bad_request",
            "The request does not say what to analyze or which settings.",
          );
        try {
          const view = await analysis.request(id, body, who);
          options.audit(
            "settings" in body
              ? `${who} changed the analyzer's settings (${Object.keys(body.settings).sort().join(", ") || "nothing"})`
              : `${who} asked the analyzer for ${body.analyze === "all" ? "the whole Backlog" : `${body.analyze.length} task(s)`}`,
            id,
          );
          return json(200, { ok: true, analysis: redactAll(view, redact) });
        } catch (error) {
          if (error instanceof NoSuchProject) throw error;
          return fail(409, "refused", redactText(messageOf(error)));
        }
      }
    }
    return fail(404, "not_found", "No such route.");
  };

  const handle = async (request: WebRequest): Promise<WebResponse> => {
    const wrote: { project?: string } = {};
    const response = await answer(request, wrote);
    // A task written here is seen by the next inbox at once, not after the tracker's short keep.
    if (wrote.project !== undefined && response.status < 300) {
      source.project(wrote.project)?.tasksChanged?.();
    }
    return response;
  };

  const answer = async (request: WebRequest, wrote: { project?: string }): Promise<WebResponse> => {
    // The project the request is for, once known: an error of its routes is redacted by its own rules too.
    let own: ((text: string) => string) | undefined;
    try {
      const passed = await gate(request);
      if (!passed.ok) return passed.response;
      const { key, params, device, project } = passed;
      if (TASK_WRITES.has(key) && params.id !== undefined) wrote.project = params.id;
      const found = statics(key);
      if (found) return found;
      if (key === "POST /v1/pair") return await pair(request);
      if (!HANDLED.has(key)) {
        return fail(400, "stream_only", "This path is served as a stream by the node.");
      }
      if (!device) return fail(401, "not_paired", NOT_PAIRED);
      switch (key) {
        case "GET /v1/node":
          return json(200, { ok: true, node: source.node() });
        case "GET /v1/node/readiness":
          return await readinessAnswer(options.readiness, request.query);
        case "GET /v1/node/update":
        case "POST /v1/node/update":
          return await selfUpdateAnswer(key, request, device);
        case "GET /v1/projects":
          return json(200, { ok: true, projects: projectViews(source) });
        case "GET /v1/inbox":
          return await inbox();
        case "POST /v1/node/autostart":
        case "POST /v1/projects/{id}/autostart":
          return await pauseQueue(request, device, params.id);
        case "POST /v1/pair/code": {
          // A device brings another one in (TASK-PSBC): the code is shown once, and the line names who asked.
          const issued = await devices.createPairing();
          options.audit(`${callerOf(device, request)} issued a pairing code`);
          return json(200, { ok: true, code: issued.code, expires_at: issued.expiresAt });
        }
      }
      if (VOICE_ROUTES.has(key)) return await voiceRoute(key, request, device, params);
      if (DICTATION_ROUTES.has(key)) return await dictationRoute(key, request, device, params);
      const ofManager = await managers(key, request, device, params);
      if (ofManager) return ofManager;
      if (ADMIN_ROUTES.has(key)) return await command(key, request, device, params);
      if (PLUGIN_ROUTES.has(key)) return await pluginRoute(key, request, device, params);
      if (CONNECTOR_ROUTES.has(key)) return await connectorRoute(key, request, device, params);
      if (SANDBOX_ROUTES.has(key)) return await sandboxRoute(key, request, device, params);
      if (MCP_ACCESS_ROUTES.has(key)) return await mcpAccessRoute(key, request, device, params);
      if (TELEMETRY_ROUTES.has(key)) return await telemetryRoute(key, request);
      if (SETTINGS_ROUTES.has(key)) return await settingsRoute(key, request, device, params);
      if (key.startsWith("GET /v1/skills/") || key.startsWith("POST /v1/skills/")) {
        return await skillProposalRoute(key, request, device, params);
      }
      if (INSTALLED_ROUTES.has(key)) return await installedRoute(key, request, device, params);
      if (FEEDBACK_ROUTES.has(key)) return await feedbackRoute(key, request, device, params);
      if (PLUGIN_DEV_ROUTES.has(key)) return await pluginDevRoute(key, request, device, params);
      if (CATALOG_ROUTES.has(key)) return await catalogRoute(key, request, params);
      if (isAutomationRoute(key)) {
        const automations = options.automations;
        if (automations === undefined) {
          return fail(404, "not_found", "This node has no automations.");
        }
        return await automationRoute({
          ...automations,
          key,
          params,
          query: request.query,
          who: callerOf(device, request),
          body: (schema) => parseStrict(schema, request.body),
          why: (schema) => schemaWords(schema, request.body),
          audit: (line) => options.audit(line),
          json,
          fail,
        });
      }
      if (!project) return fail(404, "unknown_project", "No project is served under this id.");
      own = project.redact;
      if (ANALYSIS_ROUTES.has(key)) {
        return await analysisRoute(key, request, device, params, project.redact);
      }
      if (QUEUE_ROUTES.has(key)) return await queueRoute(key, request, device, params);
      return await routesOf(project)(key, request, device, params);
    } catch (error) {
      const text = messageOf(error);
      return fail(500, "failed", redactText(own === undefined ? text : own(text)));
    }
  };

  const upload = async (
    request: WebRequest,
    body: AsyncIterable<Uint8Array>,
    opts: { declared?: number; signal?: AbortSignal },
  ): Promise<WebResponse> => {
    let own: ((text: string) => string) | undefined;
    try {
      const passed = await gate(request);
      if (!passed.ok) return passed.response;
      const { key, params, device, project } = passed;
      if (!UPLOAD_ROUTES.has(key) || !device) return fail(404, "not_found", "No such thing.");
      const name = request.headers["x-kodel-filename"] ?? "";
      const shown = (text: string) => redactText(text).slice(0, 100);
      if (key === "POST /v1/drafts/{draft}/attachments") {
        const service: ManagerService | undefined = source.managers?.();
        if (service === undefined) return fail(404, "not_found", "No such thing.");
        const done = await service.drafts.upload(params.draft ?? "", name, body, opts);
        if (done.ok) {
          options.audit(
            `device ${device.id} attached a file to a new session's first message (${shown(done.attachment.name)}, ${done.attachment.size} bytes)`,
          );
        }
        return attachAnswer(done, redactText);
      }
      if (key === "POST /v1/node/feedback/{request}/files") {
        const feedback = source.feedback?.();
        if (!feedback) return fail(404, "not_found", "This node sends no feedback.");
        const message = request.query.get("message");
        const done = await feedback.attach(params.request ?? "", name, body, {
          ...(message === null ? {} : { message }),
          ...(opts.declared === undefined ? {} : { declared: opts.declared }),
        });
        if (!done.ok) return fail(done.status, done.code, done.message);
        options.audit(`device ${device.id} sent a file with feedback ${params.request}`);
        return json(200, { ok: true, attachment: done.attachment });
      }
      if (key === "POST /v1/managers/{manager}/attachments") {
        const service: ManagerService | undefined = source.managers?.();
        if (service === undefined) return fail(404, "not_found", "No such thing.");
        const done = await service.attach.upload(params.manager ?? "", name, body, opts);
        if (done.ok) {
          options.audit(
            `device ${device.id} attached a file to the manager ${params.manager} (${shown(done.attachment.name)}, ${done.attachment.size} bytes)`,
          );
        }
        return attachAnswer(done, redactText);
      }
      if (!project) return fail(404, "unknown_project", "No project is served under this id.");
      own = project.redact;
      const workers = project.api.workers;
      if (!workers) return fail(403, "read_only", "Files cannot be attached here.");
      const done = await workers.attach(project.id).upload(params.wid ?? "", name, body, opts);
      if (done.ok) {
        options.audit(
          `device ${device.id} attached a file to the session ${params.wid} (${shown(done.attachment.name)}, ${done.attachment.size} bytes)`,
          project.id,
        );
      }
      return attachAnswer(done, own);
    } catch (error) {
      const text = messageOf(error);
      return fail(500, "failed", redactText(own === undefined ? text : own(text)));
    }
  };

  return {
    handle,
    gate,
    upload,
    authenticate,
    forget: (projectId) => {
      routes.delete(projectId);
    },
  };
}

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1d2433"/><path d="M20 16v32M20 32l16-16M26 27l14 21" stroke="#7dd3a8" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`;

const MANIFEST = JSON.stringify({
  name: "Kodel",
  short_name: "Kodel",
  start_url: "/",
  display: "standalone",
  background_color: "#11151c",
  theme_color: "#11151c",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
});
