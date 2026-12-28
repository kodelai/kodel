/**
 * The calls of a screen to one node: JSON in and out, and the node's event streams. A client is made with the
 * node's address and the way in: the cookie of a paired device that the page's own origin carries (the web UI a
 * node serves), a device token sent as `Authorization: Bearer`, or a transport that is the way in itself (the
 * desktop app, whose `fetch` reaches the node's unix socket). The client keeps no state of its own besides the open streams it was asked for and the
 * project the screen has open (`setProject`): a node serves every registered project (TASK-JEGN), and every call
 * but the node's own is about that one.
 */

import type { Effort, WorkspaceSetup } from "@kodel-ai/pipeline-core";
import type { RunFeedAnswer, RunFeedCursor } from "@kodel-ai/run-feed";
import type {
  ActionAnswer,
  AddPluginInput,
  AgentView,
  AnalysisTaskView,
  AnalysisView,
  AnalyzerSettingsPatch,
  AnswerCheck,
  AskRef,
  AskThread,
  AutomationDetail,
  AutomationSpec,
  AutomationStartDetail,
  AutomationStartView,
  AutomationsView,
  AutomationView,
  AutostartPause,
  BuiltinConnectorBody,
  CallBodyView,
  CancelAnswer,
  CardSlot,
  CatalogInstallBody,
  CatalogListView,
  CatalogPluginView,
  ChangesData,
  ChatFileView,
  CheckOutputView,
  CheckResult,
  CloneResult,
  Comment,
  CommentsChoice,
  CommitDetail,
  ConnectorEntryView,
  ConnectorProbeView,
  DecisionOutcome,
  DecisionRef,
  DevPluginCheckView,
  DevPluginVersionView,
  DevPluginView,
  DictationPatch,
  DictationSettingsView,
  EngineSignInView,
  EngineView,
  FeedbackDialogView,
  FeedbackListView,
  FeedbackRequestView,
  ForwardItemView,
  ForwardVia,
  GateDetail,
  GitHubFlowView,
  GitHubRepo,
  GitHubView,
  HandEditLook,
  InboxView,
  InstalledPluginView,
  LogPage,
  MachineReadinessView,
  ManagerEngine,
  ManagerRef,
  ManagerSettingsChange,
  ManagerSettingsView,
  ManagerView,
  McpAccessView,
  McpTokenRights,
  McpTokenView,
  Me,
  NewTaskInput,
  NodeConnectorView,
  NodeReadiness,
  NodeSandboxView,
  NodeSecretView,
  NodeSelfUpdateView,
  NodeSettingsView,
  NodeView,
  PipelineChangeView,
  PipelineCheckView,
  PipelineEdit,
  PipelineListView,
  PipelineProposalView,
  PipelineSaveAnswer,
  PipelineView,
  PlaceCallBody,
  PlacePage,
  PluginAuthView,
  PluginDoctorView,
  PluginPartName,
  PluginProposalView,
  PluginSecretFieldView,
  PluginSessionView,
  PluginSignInFlowView,
  PluginSignInView,
  PluginSummaryView,
  PluginsView,
  PluginUpdateInput,
  PluginView,
  ProjectAdded,
  ProjectCheck,
  ProjectConnectorView,
  ProjectRemoved,
  ProjectSecretInput,
  ProjectSecretView,
  ProjectSettingsPatch,
  ProjectSettingsView,
  ProjectView,
  ProposalView,
  PublishedTask,
  QuestionAnswerInput,
  QueueChangeInput,
  QueueView,
  ReadinessGroup,
  RegistryView,
  RepositoryView,
  RerunCheckView,
  RerunView,
  RestartResultView,
  RunInterveneView,
  RunLinkView,
  RunOverrideCheckView,
  RunOverrideView,
  RunPlaceView,
  RunPluginView,
  RunSkipCheckView,
  RunSkipMarkCheckView,
  RunSkipView,
  RunStopView,
  SelectConditionView,
  ServeStartRule,
  Session,
  SettingsAcceptBody,
  SettingsAnswer,
  SettingsApplied,
  SettingsChangeBody,
  SetupTryView,
  SidecarJobView,
  SidecarPlanView,
  SidecarSetupView,
  SkillEditView,
  SkillProposalView,
  SkillSaveBody,
  SkillsAnswer,
  SourceCountView,
  SourcePoliciesInput,
  SourcePolicyView,
  SourceQueryFieldsView,
  SourceQueryTargetInput,
  SourceSelectionView,
  StartResultView,
  StartWorkerAnswer,
  StartWorkerBody,
  StopResultView,
  TaskDraftView,
  TaskLinkInput,
  TasksLoad,
  TreeData,
  ViewCallAnswer,
  ViewData,
  VoiceProviderPatch,
  VoiceSettingsView,
  VoiceTalkLine,
  WebDiff,
  WorkerEngine,
  WorkerView,
  WorkspaceItemView,
  WorkspacePlace,
  WorkspaceSetupLogView,
  WorkspaceSetupView,
  WorkspaceTerminalView,
} from "./contract";
import { DEFAULT_RETRY_MS, type EventHandlers, type EventStream, fetchEvents } from "./events";
import type { UsageBatch } from "./telemetry/schema";
import type { SendResult } from "./telemetry/tracker";
import type { UsageView } from "./telemetry/view";

/** How a client proves the device to the node. */
export type NodeAuth =
  /**
   * The browser sends the sign-in cookie itself: a page served by the host of `/v1`, on its own origin, or with
   * `crossOrigin` a page of another origin of the same site whose host lets it send credentials (CORS with
   * `Access-Control-Allow-Credentials`): a web app embedding the screens beside its own API (`docs/packages.md`).
   */
  | { kind: "cookie"; crossOrigin?: boolean }
  /**
   * A paired device's credential (the cookie value a pairing of `kodel web pair` sets), sent as `Authorization:
   * Bearer` with every call and every stream: a client the node does not serve. An MCP token is no device.
   */
  | { kind: "bearer"; token: string }
  /**
   * The `fetch` given is the way in: it reaches the node by a path only the person has (the desktop app's IPC to
   * the node's unix socket, TASK-E63M). Nothing is added to a call, and the streams are read over that `fetch`.
   */
  | { kind: "transport" };

/** The browser's `EventSource`, or a stand-in with the same surface (tests). */
export type EventSourceLike = new (
  url: string,
  init?: { withCredentials?: boolean },
) => {
  addEventListener(type: string, listener: (e: Event) => void): void;
  close(): void;
  /** 2 once the browser gave the stream up; a stand-in without it is never reopened. */
  readonly readyState?: number;
};

/** `EventSource.CLOSED`: the browser does not try this stream again. */
const SOURCE_CLOSED = 2;
/** The longest wait before a stream the browser gave up is opened again. */
export const MAX_REOPEN_MS = 30_000;

/** The part of `fetch` the client uses: a stand-in only needs this much. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface NodeClientOptions {
  /** The node's origin, e.g. `http://127.0.0.1:4317`; a trailing slash is dropped. */
  baseUrl: string;
  auth: NodeAuth;
  /** Defaults to the global `fetch`. */
  fetch?: Fetch;
  /** Defaults to the global `EventSource`; used only with the cookie. */
  EventSource?: EventSourceLike;
  /** Defaults to the global `XMLHttpRequest`; the upload of a file uses it with the cookie, for its progress. */
  XMLHttpRequest?: XhrLike;
  /** Hears of every call this client makes (`CallObserver`). */
  observe?: CallObserver;
}

/** The part of a browser's `XMLHttpRequest` an upload uses. */
export interface XhrLike {
  new (): {
    open(method: string, url: string): void;
    setRequestHeader(name: string, value: string): void;
    send(body: Blob): void;
    abort(): void;
    withCredentials: boolean;
    status: number;
    responseText: string;
    upload: { onprogress: ((event: { loaded: number; total: number }) => void) | null };
    onload: (() => void) | null;
    onerror: (() => void) | null;
    onabort: (() => void) | null;
  };
}

/** What an upload tells while it runs, and how it is stopped. */
export interface UploadOptions {
  /** Called with the share sent, 0 to 1, where the transport can tell (a browser's; the desktop's cannot). */
  onProgress?: (share: number) => void;
  signal?: AbortSignal;
}

/**
 * A request header a transport with a limit of its own (the desktop app's IPC) reads as how long to wait for the
 * answer, in milliseconds, and does not send on; a browser sends it and the node ignores it.
 */
export const WAIT_HEADER = "x-kodel-wait-ms";
/** A clone is given two minutes, a little more than the node lets git take. */
const CLONE_WAIT_MS = 120_000;
/** An add or a remove waits about 15 seconds for the node to open the project or let it go. */
const SETTLE_WAIT_MS = 30_000;
/** A remove that deletes the files waits as long, and then for the deleting of a large checkout. */
const REMOVE_FILES_WAIT_MS = 120_000;
/** The node reads up to ten pages of repositories from GitHub. */
const GITHUB_WAIT_MS = 60_000;
/** An update of the node asks npm and downloads its package; the desktop app waits two minutes at most. */
const NODE_UPDATE_WAIT_MS = 120_000;
/** A file of 20 MB to a chat, over a slow link to a remote node: the desktop app waits five minutes at most. */
const UPLOAD_WAIT_MS = 300_000;
/** The readiness check runs the engines and git on the node; it gives up on each well within this. */
const READINESS_WAIT_MS = 60_000;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** What else the refusal carries (`changed` of `settings_changed`). */
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type { EventHandlers, EventStream };

/** A call that ended, as `observe` is told of it. `body` and `answer` are for reading a choice from, never to be sent on. */
export interface CallEnded {
  method: string;
  path: string;
  ms: number;
  ok: boolean;
  code?: string;
  /** How many identical writes were folded into this one while it was on its way. */
  repeats?: number;
  body?: unknown;
  answer?: unknown;
}

/** Hears of every call of a client (the usage data of a window, `telemetry/calls.ts`); it changes nothing of them. */
export interface CallObserver {
  started(method: string): void;
  ended(call: CallEnded): void;
}

/** The address without its trailing slashes; a loop, not a regular expression, so a long run of them is cheap. */
function trimSlashes(address: string): string {
  let end = address.length;
  while (end > 0 && address[end - 1] === "/") end--;
  return address.slice(0, end);
}

/** `address` with its `from` cursor set to `from`, the way every stream of the node takes `Last-Event-ID`. */
function withFrom(address: string, from: string): string {
  const at = address.indexOf("?");
  const params = new URLSearchParams(at === -1 ? "" : address.slice(at + 1));
  params.set("from", from);
  return `${at === -1 ? address : address.slice(0, at)}?${params.toString()}`;
}

export function createNodeClient(options: NodeClientOptions) {
  const base = trimSlashes(options.baseUrl);
  const { auth } = options;
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const url = (path: string) => `${base}${path}`;
  /** The project the screen has open; set before the first call about one. */
  let current = "";
  /** The API of the open project, of one of its runs and of its tasks: URLs, not places on disk. */
  const projectApi = (project = current) => `/v1/projects/${encodeURIComponent(project)}`;
  const run = (id: string, project?: string) =>
    `${projectApi(project)}/runs/${encodeURIComponent(id)}`;
  const workersApi = (project?: string) => `${projectApi(project)}/workers`;
  const worker = (wid: string, project?: string) =>
    `${workersApi(project)}/${encodeURIComponent(wid)}`;
  const tasksApi = (project?: string) => `${projectApi(project)}/tasks`;
  const task = (key: string, project?: string) => `${tasksApi(project)}/${encodeURIComponent(key)}`;
  const managerApi = (id: string) => `/v1/managers/${encodeURIComponent(id)}`;
  const devPluginApi = (id: string) => `/v1/node/plugins/dev/${encodeURIComponent(id)}`;
  const installedApi = (id: string) => `/v1/node/plugins/installed/${encodeURIComponent(id)}`;
  const pluginSessionApi = (id: string, session: string) =>
    `${devPluginApi(id)}/sessions/${encodeURIComponent(session)}`;
  const credentials = (): RequestCredentials =>
    auth.kind !== "cookie" ? "omit" : auth.crossOrigin === true ? "include" : "same-origin";
  const authHeaders = (): Record<string, string> =>
    auth.kind === "bearer" ? { authorization: `Bearer ${auth.token}` } : {};

  /**
   * The writes on their way, by what they send. Two clicks in one frame both pass a button's `disabled`, which comes
   * with the next render: the second identical write gets the first one's answer instead of reaching the node again
   * (F31 of the GitHub e2e: a start, a stop, a task made twice).
   */
  const writing = new Map<string, { sent: Promise<unknown>; repeats: number }>();

  /** Tells the observer of a call, whose own failure is never the call's. */
  async function observed<T>(
    method: string,
    path: string,
    body: unknown,
    sending: () => Promise<T>,
    repeats: () => number = () => 0,
  ): Promise<T> {
    const { observe } = options;
    if (observe === undefined) return sending();
    const tell = (fn: () => void) => {
      try {
        fn();
      } catch {
        // Nothing of the person's work depends on it.
      }
    };
    const since = Date.now();
    tell(() => observe.started(method));
    const ended = (end: { ok: boolean; code?: string; answer?: unknown }) =>
      tell(() =>
        observe.ended({
          method,
          path,
          ms: Math.max(0, Date.now() - since),
          repeats: repeats(),
          ...(body === undefined ? {} : { body }),
          ...end,
        }),
      );
    try {
      const answer = await sending();
      ended({ ok: true, answer });
      return answer;
    } catch (error) {
      ended({ ok: false, code: error instanceof ApiError ? error.code : "network" });
      throw error;
    }
  }

  /** `waitMs`: how long a transport that has a limit of its own waits for the answer (`WAIT_HEADER`). */
  function call<T>(method: string, path: string, body?: unknown, waitMs?: number): Promise<T> {
    if (method === "GET") {
      return observed(method, path, undefined, () => send<T>(method, path, body, waitMs));
    }
    let key: string;
    try {
      key = JSON.stringify([method, path, body ?? null, waitMs ?? null]);
    } catch (error) {
      // Thrown as the call's rejection, as before: a caller's catch sees it.
      return Promise.reject(error);
    }
    const going = writing.get(key);
    if (going !== undefined) {
      going.repeats++;
      return going.sent as Promise<T>;
    }
    const entry = { sent: undefined as unknown as Promise<T>, repeats: 0 };
    writing.set(key, entry);
    entry.sent = observed(
      method,
      path,
      body,
      () => send<T>(method, path, body, waitMs),
      () => entry.repeats,
    ).finally(() => writing.delete(key));
    return entry.sent;
  }

  async function send<T>(
    method: string,
    path: string,
    body?: unknown,
    waitMs?: number,
    keepalive = false,
  ): Promise<T> {
    const res = await doFetch(url(path), {
      method,
      ...(keepalive ? { keepalive } : {}),
      // The cookie goes along only to the page's own origin, or to the host it names; a token needs no cookie at all.
      credentials: credentials(),
      headers: {
        ...authHeaders(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(waitMs === undefined ? {} : { [WAIT_HEADER]: String(waitMs) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data: { ok?: boolean; code?: string; message?: string } & Record<string, unknown>;
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new ApiError(res.status, "bad_answer", `The server answered ${res.status}.`);
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new ApiError(res.status, "bad_answer", `The server answered ${res.status}.`);
    }
    if (!res.ok || data.ok === false) {
      const { ok: _ok, code, message, ...rest } = data;
      throw new ApiError(res.status, code ?? "failed", message ?? `Error ${res.status}`, rest);
    }
    return data as T;
  }

  const automationApi = (id: string): string => `/v1/automations/${encodeURIComponent(id)}`;

  /**
   * A file of a chat the node serves at `path`: its bytes (a picture as its own type, any other file as
   * `application/octet-stream`), or the node's refusal.
   */
  async function chatFile(path: string): Promise<Blob> {
    const res = await doFetch(url(path), {
      method: "GET",
      credentials: credentials(),
      headers: authHeaders(),
    });
    const type = res.headers.get("content-type") ?? "";
    if (
      res.ok &&
      ["image/", "video/", "text/plain", "application/octet-stream"].some((t) => type.startsWith(t))
    ) {
      return await res.blob();
    }
    let data: { code?: string; message?: string } = {};
    try {
      data = (await res.json()) as typeof data;
    } catch {
      // not the node's JSON: said by its status
    }
    throw new ApiError(res.status, data.code ?? "failed", data.message ?? `Error ${res.status}`);
  }

  /**
   * The bytes of a file to `path` (a route of attached files). The name goes in a header, percent-encoded. A browser
   * with the cookie sends it through `XMLHttpRequest`, which can tell the progress; every other way is `fetch`.
   */
  const upload = (
    path: string,
    file: Blob,
    name: string,
    opts: UploadOptions,
  ): Promise<ChatFileView> =>
    observed("POST", path, undefined, () => sendFile(path, file, name, opts));

  async function sendFile(
    path: string,
    file: Blob,
    name: string,
    opts: UploadOptions,
  ): Promise<ChatFileView> {
    const headers = {
      ...authHeaders(),
      "content-type": "application/octet-stream",
      "x-kodel-filename": encodeURIComponent(name),
      [WAIT_HEADER]: String(UPLOAD_WAIT_MS),
    };
    const Xhr: XhrLike | undefined =
      options.XMLHttpRequest ?? (globalThis as { XMLHttpRequest?: XhrLike }).XMLHttpRequest;
    let status: number;
    let text: string;
    if (auth.kind === "cookie" && Xhr !== undefined && options.fetch === undefined) {
      ({ status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const xhr = new Xhr();
        xhr.open("POST", url(path));
        xhr.withCredentials = true;
        for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
        xhr.upload.onprogress = (event) => {
          if (event.total > 0) opts.onProgress?.(event.loaded / event.total);
        };
        xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
        xhr.onerror = () =>
          reject(new ApiError(0, "network", "The upload did not reach the node."));
        xhr.onabort = () => reject(new ApiError(0, "aborted", "The upload was cancelled."));
        if (opts.signal?.aborted) {
          reject(new ApiError(0, "aborted", "The upload was cancelled."));
          return;
        }
        opts.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
        xhr.send(file);
      }));
    } else {
      let res: Awaited<ReturnType<Fetch>>;
      try {
        res = await doFetch(url(path), {
          method: "POST",
          credentials: auth.kind === "cookie" ? "same-origin" : "omit",
          headers,
          body: file,
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        });
      } catch (error) {
        if (opts.signal?.aborted) throw new ApiError(0, "aborted", "The upload was cancelled.");
        throw error;
      }
      status = res.status;
      text = await res.text();
    }
    let data: { ok?: boolean; code?: string; message?: string; attachment?: ChatFileView };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      // A proxy's own answer (a 413 page) is not the node's JSON: said as what it is.
      throw new ApiError(
        status,
        status === 413 ? "too_large" : "bad_answer",
        status === 413 ? "The file is too large for the node." : `The server answered ${status}.`,
      );
    }
    if (status < 200 || status >= 300 || data.ok === false || data.attachment === undefined) {
      throw new ApiError(status, data.code ?? "failed", data.message ?? `Error ${status}`);
    }
    opts.onProgress?.(1);
    return data.attachment;
  }

  /**
   * A stream of server-sent events. With the cookie it is the browser's own `EventSource`, which cannot send a
   * header; with a token it is read over `fetch`, and reconnects the way an `EventSource` does.
   */
  function events(path: string, handlers: EventHandlers): EventStream {
    if (auth.kind !== "cookie") {
      return fetchEvents(doFetch, url(path), authHeaders(), handlers);
    }
    const Source: EventSourceLike = options.EventSource ?? globalThis.EventSource;
    let closed = false;
    let delay = DEFAULT_RETRY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let source: InstanceType<EventSourceLike>;
    /** The id of the last event read: a stream opened again goes on from it, not from the cursor it first had. */
    let lastId: string | undefined;
    const open = () => {
      const at = lastId === undefined ? url(path) : withFrom(url(path), lastId);
      const current =
        auth.crossOrigin === true ? new Source(at, { withCredentials: true }) : new Source(at);
      source = current;
      current.addEventListener("open", () => {
        delay = DEFAULT_RETRY_MS;
        handlers.open?.();
      });
      current.addEventListener("error", () => {
        handlers.error?.();
        // The browser tries a dropped stream again by itself, but an answer that is not a stream closes it for good:
        // a proxy's 502 while the node restarts would leave the page offline. Such a stream is opened again, slower
        // each time; a revoked device is let go by its screen, which closes the stream.
        if (closed || current.readyState !== SOURCE_CLOSED) return;
        timer = setTimeout(() => {
          if (!closed) open();
        }, delay);
        delay = Math.min(delay * 2, MAX_REOPEN_MS);
      });
      for (const [name, listener] of Object.entries(handlers.events)) {
        current.addEventListener(name, (e) => {
          const id = (e as MessageEvent<string>).lastEventId;
          if (typeof id === "string" && id !== "") lastId = id;
          listener((e as MessageEvent<string>).data);
        });
      }
    };
    open();
    return {
      close: () => {
        closed = true;
        if (timer !== undefined) clearTimeout(timer);
        source.close();
      },
    };
  }

  return {
    baseUrl: base,
    auth: auth.kind,
    /** Whether this client can open a stream here at all (a cookie client needs the browser's `EventSource`). */
    canStream:
      auth.kind !== "cookie" || (options.EventSource ?? globalThis.EventSource) !== undefined,
    events,
    /** Opens a project: the calls below but the node's own are about it from now on. */
    setProject: (id: string) => {
      current = id;
    },
    project: () => current,
    /** The node itself: which kodel serves it (`build`), since when, and how it was started. */
    node: () => call<{ node: NodeView }>("GET", "/v1/node").then((r) => r.node),
    /**
     * Whether the node can work on its own: its engines installed and signed in, git's access to the repositories
     * of its projects, the folders the agents work in trusted. Open to every paired device, a remote one too.
     */
    readiness: () =>
      call<{ readiness: NodeReadiness }>(
        "GET",
        "/v1/node/readiness",
        undefined,
        READINESS_WAIT_MS,
      ).then((r) => r.readiness),
    /** The machine's part of the readiness, and the ids of the projects to ask for next (`?part=machine`). */
    readinessMachine: () =>
      call<{ machine?: MachineReadinessView; readiness?: NodeReadiness }>(
        "GET",
        "/v1/node/readiness?part=machine",
        undefined,
        READINESS_WAIT_MS,
      ).then(
        (r): MachineReadinessView =>
          // A node that serves the check only whole answers all of it here: no project is left to ask for.
          r.machine ?? {
            checked_at: r.readiness?.checked_at ?? 0,
            groups: r.readiness?.groups ?? [],
            projects: [],
          },
      ),
    /** One project's group of the readiness (`?project=<id>`). */
    readinessProject: (project: string) =>
      call<{ group: ReadinessGroup }>(
        "GET",
        `/v1/node/readiness?project=${encodeURIComponent(project)}`,
        undefined,
        READINESS_WAIT_MS,
      ).then((r) => r.group),
    /**
     * The node's kodel against its channel on npm, when the node updates itself (`self_update` in `node()`); it asks
     * npm, so it may take a while.
     */
    nodeUpdate: () =>
      call<{ update: NodeSelfUpdateView }>(
        "GET",
        "/v1/node/update",
        undefined,
        NODE_UPDATE_WAIT_MS,
      ).then((r) => r.update),
    /**
     * Puts the channel's `version` in place of the node's kodel: the node then restarts once the calls in hand are
     * done, and its event stream comes back with the new kodel. Refused (`update_moved`) when the channel has moved on.
     */
    updateNode: (version: string) =>
      call<{ version: string; restarting: boolean }>(
        "POST",
        "/v1/node/update",
        { version },
        NODE_UPDATE_WAIT_MS,
      ),
    /** The node's registered projects, with what each is doing. */
    projects: () =>
      call<{ projects: ProjectView[] }>("GET", "/v1/projects").then((r) => r.projects),
    /**
     * The person's commands about the projects of the node's machine (`kodel agent doctor`, `kodel project
     * add|rm|serve`, the project's settings): open to every paired device, as to the node's socket (TASK-PSBC).
     */
    engines: () => call<{ engines: EngineView[] }>("GET", "/v1/engines").then((r) => r.engines),
    /** What the folder is and what adding it would do; writes nothing. */
    checkProject: (path: string) =>
      call<{ check: ProjectCheck }>("POST", "/v1/projects/check", { path }).then((r) => r.check),
    /**
     * `git clone` of `url` into a new folder `name` in `path` (`name`, or the repository's own name), on the node's
     * machine; `~` is the node's home folder. Answers the folder, which is not registered yet: add it with
     * `addProject`. With a token, or `github` (the node's own GitHub sign-in), an ssh address is cloned over https,
     * and `secret` names the variable the checkout signs in with. It may take up to two minutes.
     */
    cloneProject: (input: {
      url: string;
      path: string;
      name?: string;
      token?: string;
      github?: boolean;
    }) =>
      call<CloneResult>(
        "POST",
        "/v1/projects/clone",
        {
          url: input.url,
          path: input.path,
          ...(input.name === undefined ? {} : { name: input.name }),
          // Given to git for this clone only.
          ...(input.token === undefined ? {} : { token: input.token }),
          ...(input.github === true ? { github: true } : {}),
        },
        CLONE_WAIT_MS,
      ).then((r) => ({
        path: r.path,
        url: r.url,
        ...(r.secret === undefined ? {} : { secret: r.secret }),
      })),
    /** The node's sandbox: its mode, the modes it allows, its default image, shared folders, backends, engines. */
    sandbox: () =>
      call<{ sandbox: NodeSandboxView }>("GET", "/v1/node/sandbox").then((r) => r.sandbox),
    /** Where an engine's sign-in for the sandbox stands, a device code under way included. */
    engineSignIn: (engine: string) =>
      call<{ flow: EngineSignInView }>(
        "GET",
        `/v1/node/engines/${encodeURIComponent(engine)}/login`,
      ).then((r) => r.flow),
    /** Sign an engine in for the sandbox: a device code (codex, opencode), a pasted token (claude), a key (opencode). */
    startEngineSignIn: (
      engine: string,
      input:
        | { method: "device" }
        | { method: "token"; token: string }
        | { method: "key"; provider: string; key: string },
    ) =>
      call<{ flow: EngineSignInView }>(
        "POST",
        `/v1/node/engines/${encodeURIComponent(engine)}/login`,
        input,
        30_000,
      ).then((r) => r.flow),
    cancelEngineSignIn: (engine: string) =>
      call<{ flow: EngineSignInView }>(
        "DELETE",
        `/v1/node/engines/${encodeURIComponent(engine)}/login`,
      ).then((r) => r.flow),
    /** The node's sign-ins to image registries, never a password. */
    registries: () =>
      call<{ registries: RegistryView[] }>("GET", "/v1/node/registries").then((r) => r.registries),
    /** Sign the node in to a registry: docker tries it first, and only a sign-in that works is kept. */
    signInRegistry: (host: string, username: string, password: string) =>
      call<{ registry: RegistryView }>("POST", "/v1/node/registries", {
        host,
        username,
        password,
      }).then((r) => r.registry),
    signOutRegistry: (host: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/registries/${encodeURIComponent(host)}`).then(
        (r) => r.removed,
      ),
    /** The workspace setups of a project. */
    workspaceSetups: (project: string) =>
      call<{ setups: WorkspaceSetupView[] }>(
        "GET",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups`,
      ).then((r) => r.setups),
    /** Add a setup (`slug` absent) or replace the setup of `slug`. */
    putWorkspaceSetup: (project: string, setup: WorkspaceSetup, slug?: string) =>
      call<{ setup: WorkspaceSetupView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups${slug === undefined ? "" : `/${encodeURIComponent(slug)}`}`,
        { setup },
      ).then((r) => r.setup),
    removeWorkspaceSetup: (project: string, slug: string) =>
      call<{ removed: boolean }>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups/${encodeURIComponent(slug)}`,
      ).then((r) => r.removed),
    /** Try it: a real workspace made with the setup as given; follow it with `setupTry`, end it with `stopSetupTry`. */
    trySetup: (project: string, setup: WorkspaceSetup) =>
      call<{ try: SetupTryView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups/try`,
        { setup },
      ).then((r) => r.try),
    setupTry: (project: string, id: string) =>
      call<{ try: SetupTryView }>(
        "GET",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups/try/${encodeURIComponent(id)}`,
      ).then((r) => r.try),
    stopSetupTry: (project: string, id: string) =>
      call<{ try: SetupTryView }>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(project)}/workspace-setups/try/${encodeURIComponent(id)}`,
      ).then((r) => r.try),
    /** The output of a workspace's preparation, redacted: whole, or its last `tail` lines. */
    workspaceSetupLog: (project: string, workspace: string, tail?: number) =>
      call<WorkspaceSetupLogView>(
        "GET",
        `/v1/projects/${encodeURIComponent(project)}/workspaces/${encodeURIComponent(workspace)}/setup-log${tail === undefined ? "" : `?tail=${tail}`}`,
      ).then((r) => r.log),
    /** The node's own settings: where clones go, and its GitHub sign-in (never the token). */
    nodeSettings: () =>
      call<{ settings: NodeSettingsView }>("GET", "/v1/node/settings").then((r) => r.settings),
    /** Where the node's sign-in to GitHub stands, a device sign-in under way included. */
    github: () => call<{ github: GitHubView }>("GET", "/v1/node/github").then((r) => r.github),
    /** Start a GitHub device sign-in: the person types the code at GitHub; the node waits for it. */
    connectGitHub: () =>
      call<{ flow: GitHubFlowView }>("POST", "/v1/node/github/connect", {}).then((r) => r.flow),
    /** Forget the node's GitHub token (and stop a sign-in under way). */
    disconnectGitHub: () =>
      call<{ github: GitHubView }>("POST", "/v1/node/github/disconnect", {}).then((r) => r.github),
    /** The repositories the node's GitHub account can read, the latest first. */
    githubRepos: () =>
      call<{ repos: GitHubRepo[] }>("GET", "/v1/node/github/repos", undefined, GITHUB_WAIT_MS).then(
        (r) => r.repos,
      ),
    /**
     * The node answers once it has opened the project (`status: "served"`: its pages answer), could not open it
     * (`error`), or after about 15 seconds while it still opens it (`opening`).
     */
    addProject: (path: string, id?: string) =>
      call<ProjectAdded>(
        "POST",
        "/v1/projects",
        { path, ...(id === undefined ? {} : { id }) },
        SETTLE_WAIT_MS,
      ).then((r) => ({ project: r.project, init: r.init, status: r.status })),
    /**
     * The node answers once it no longer serves the project (`gone`), or after about 15 seconds (`removing`). With
     * `files`, it also deletes the project's folder and the worktrees of its runs from its disk, once it let the
     * project go, and says what it deleted; it refuses, and removes nothing, when a guard does not pass.
     */
    removeProject: (id: string, options: { files?: boolean } = {}) =>
      call<ProjectRemoved>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(id)}${options.files === true ? "?files=1" : ""}`,
        undefined,
        options.files === true ? REMOVE_FILES_WAIT_MS : SETTLE_WAIT_MS,
      ).then((r): ProjectRemoved => {
        // A node that does not know `files` removes the project and leaves its files: that must not read as deleted.
        if (options.files === true && !Array.isArray(r.deleted)) {
          throw new ApiError(
            200,
            "files_not_deleted",
            "The project is removed from the node, but the node did not delete its files (it may run an older kodel): delete them by hand.",
          );
        }
        return { status: r.status, ...(r.deleted === undefined ? {} : { deleted: r.deleted }) };
      }),
    /**
     * Pause or resume the autostart of one project, or of the whole node (no `project`): a paired device's call, from
     * this machine or from afar. Only new starts stop; the node reads it at its next look.
     */
    pauseQueue: (paused: boolean, project?: string) =>
      call<{ paused?: AutostartPause }>(
        "POST",
        project === undefined
          ? "/v1/node/autostart"
          : `/v1/projects/${encodeURIComponent(project)}/autostart`,
        { paused },
      ).then((r) => r.paused),
    /** The person's settings of the project (where its tasks are kept, the adapter), as the node keeps them. */
    projectSettings: (id: string) =>
      call<ProjectSettingsView & { ok: true }>(
        "GET",
        `/v1/projects/${encodeURIComponent(id)}/settings`,
      ).then(({ ok: _ok, ...view }) => view as ProjectSettingsView),
    /** The `serve.start` rules of a project (`docs/serve.md`), or none (`null`); a person's call. */
    setServeStart: (id: string, start: readonly ServeStartRule[] | null, base?: string) =>
      call<ProjectSettingsView & { ok: true }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/serve-start`,
        base === undefined ? { start } : { start, base },
      ).then(({ ok: _ok, ...view }) => view as ProjectSettingsView),
    /**
     * The task sources of the project, a list (the rest of its settings changes through `changeSettings`). The node
     * rebuilds the project at its next look and says nothing of it: read the tasks again until they answer.
     */
    setTaskSources: (id: string, sources: readonly unknown[]) =>
      call<ProjectSettingsView & { ok: true }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/task-sources`,
        { sources },
      ).then(({ ok: _ok, ...view }) => view as ProjectSettingsView),
    /** The pipelines of the open project, where they are kept, and the agent's proposals that wait. */
    pipelines: (project?: string) =>
      call<PipelineListView & { ok: true }>("GET", `${projectApi(project)}/pipelines`).then(
        ({ ok: _ok, ...view }) => view as PipelineListView,
      ),
    /** One pipeline: its text, its steps, its versions and how its steps fared. */
    pipeline: (name: string, project?: string) =>
      call<{ pipeline: PipelineView }>(
        "GET",
        `${projectApi(project)}/pipelines/${encodeURIComponent(name)}`,
      ).then((r) => r.pipeline),
    /** The text of a version the node keeps. */
    pipelineVersion: (name: string, n: number, project?: string) =>
      call<{ yaml: string }>(
        "GET",
        `${projectApi(project)}/pipelines/${encodeURIComponent(name)}/versions/${n}`,
      ).then((r) => r.yaml),
    /** The engine's own reading of a text: what is wrong with it, or its steps and what differs from `base`. */
    checkPipeline: (yaml: string, base?: string, edits?: PipelineEdit[], project?: string) =>
      call<{ check: PipelineCheckView }>("POST", `${projectApi(project)}/pipelines/check`, {
        yaml,
        ...(base === undefined ? {} : { base }),
        ...(edits === undefined || edits.length === 0 ? {} : { edits }),
      }).then((r) => r.check),
    /**
     * The person saves a pipeline: `base_hash` the hash of the text they edited (none for a new one). A refusal of the
     * node (invalid, changed since, a name taken) is an `ApiError` with its code.
     */
    savePipeline: (
      input: { yaml: string; base_hash?: string; summary?: string },
      project?: string,
    ) =>
      call<{ saved: PipelineSaveAnswer }>("POST", `${projectApi(project)}/pipelines`, input).then(
        (r) => r.saved,
      ),
    /** A pipeline the agent proposed, as the person reads it before accepting. */
    pipelineProposal: (name: string, project?: string) =>
      call<{ proposal: PipelineProposalView }>(
        "GET",
        `${projectApi(project)}/proposals/${encodeURIComponent(name)}`,
      ).then((r) => r.proposal),
    /** The person accepts what they were shown (`hash`), and the pipeline is written. */
    acceptProposal: (name: string, hash: string, project?: string) =>
      call<{ ok: true }>(
        "POST",
        `${projectApi(project)}/proposals/${encodeURIComponent(name)}/accept`,
        { hash },
      ),
    discardProposal: (name: string, project?: string) =>
      call<{ ok: true }>(
        "POST",
        `${projectApi(project)}/proposals/${encodeURIComponent(name)}/discard`,
        {},
      ),
    /** The change of a run's pipeline that waits for the person, or `undefined` when none does (`404`). */
    pipelineChange: (runId: string, project?: string) =>
      call<{ change: PipelineChangeView }>(
        "GET",
        `${projectApi(project)}/runs/${encodeURIComponent(runId)}/pipeline-change`,
      ).then(
        (r) => r.change,
        (e: unknown) => {
          if (e instanceof ApiError && e.status === 404) return undefined;
          throw e;
        },
      ),
    /**
     * The person accepts what they were shown: the change's `hash` and `standing` and, for a proposal, the `file_hash`.
     * A refusal of the node (`modified`: look again, `refused`) is an `ApiError` with its code.
     */
    acceptPipelineChange: (
      runId: string,
      input: {
        source: "proposal" | "file";
        hash: string;
        standing: string;
        file_hash?: string;
      },
      project?: string,
    ) =>
      call<{ ok: true }>(
        "POST",
        `${projectApi(project)}/runs/${encodeURIComponent(runId)}/pipeline-change/accept`,
        input,
      ),
    /** The person drops what they were shown: the proposal, or (for an edit of the file) puts the file back. */
    discardPipelineChange: (
      runId: string,
      input: { source: "proposal" | "file"; hash: string },
      project?: string,
    ) =>
      call<{ ok: true }>(
        "POST",
        `${projectApi(project)}/runs/${encodeURIComponent(runId)}/pipeline-change/discard`,
        input,
      ),
    /** The settings of the node or a project, as the catalog names them (TASK-9W9E). */
    settings: (query: { scope: "node" | "project"; project?: string; section?: string }) => {
      const params = new URLSearchParams({ scope: query.scope });
      if (query.project !== undefined) params.set("project", query.project);
      if (query.section !== undefined) params.set("section", query.section);
      return call<SettingsAnswer>("GET", `/v1/settings?${params.toString()}`);
    },
    /** A change made on a settings screen; a key changed since `from` is an `ApiError` `settings_changed` with `changed`. */
    changeSettings: (body: SettingsChangeBody) =>
      call<{ applied: SettingsApplied[] }>("POST", "/v1/settings", body),
    /**
     * The usage data of the node (`docs/telemetry.md`). These three are no actions of the person: the observer does not
     * hear of them.
     */
    usage: () => send<{ usage: UsageView }>("GET", "/v1/telemetry").then((r) => r.usage),
    /** `leaving`: the page closes, and the call outlives it. */
    sendUsage: (batch: UsageBatch, leaving = false) =>
      send<{ result: SendResult }>("POST", "/v1/telemetry/events", batch, undefined, leaving).then(
        (r) => r.result,
      ),
    forgetUsage: (installId: string) =>
      send<{ ok: true }>("POST", "/v1/telemetry/delete", { install_id: installId }),
    settingsProposals: () =>
      call<{ proposals: ProposalView[] }>("GET", "/v1/settings/proposals").then((r) => r.proposals),
    settingsProposal: (id: string) =>
      call<{ proposal: ProposalView }>(
        "GET",
        `/v1/settings/proposals/${encodeURIComponent(id)}`,
      ).then((r) => r.proposal),
    acceptSettingsProposal: (id: string, body: SettingsAcceptBody) =>
      call<{ applied: SettingsApplied[]; proposal?: ProposalView }>(
        "POST",
        `/v1/settings/proposals/${encodeURIComponent(id)}/accept`,
        body,
      ),
    discardSettingsProposal: (id: string, via?: string) =>
      call<{ proposal?: ProposalView }>(
        "POST",
        `/v1/settings/proposals/${encodeURIComponent(id)}/discard`,
        via === undefined ? {} : { via },
      ),
    /** The plugin sources of a project (TASK-PC62): trusted or not, what changed, which secrets are set. */
    plugins: (id: string) =>
      call<PluginsView & { ok: true }>(
        "GET",
        `/v1/projects/${encodeURIComponent(id)}/plugins`,
      ).then(({ ok: _ok, ...view }) => view as PluginsView),
    /** Fetch and add a plugin as a task source; it does not run until it is trusted. */
    addPlugin: (id: string, input: AddPluginInput) =>
      call<{ plugin: PluginView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/plugins`,
        input,
      ).then((r) => r.plugin),
    updatePlugin: (id: string, plugin: string, ref?: string) =>
      call<{ plugin: PluginView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}/update`,
        ref === undefined ? {} : { ref },
      ).then((r) => r.plugin),
    removePlugin: (id: string, plugin: string) =>
      call<{ ok: true }>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}`,
      ),
    /** Set the options of a plugin source; the node checks them against the plugin's manifest. */
    setPluginOptions: (id: string, plugin: string, options: Record<string, unknown>) =>
      call<{ plugin: PluginView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}/options`,
        { options },
      ).then((r) => r.plugin),
    /** The secrets of a project, set or needed by a plugin; never a value (TASK-PSBC). */
    secrets: (id: string) =>
      call<{ secrets: ProjectSecretView[] }>(
        "GET",
        `/v1/projects/${encodeURIComponent(id)}/secrets`,
      ).then((r) => r.secrets),
    /** Set a secret of a project, or change what is known about it; the value is never sent back. */
    setSecret: (id: string, input: ProjectSecretInput) =>
      call<{ secret: ProjectSecretView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/secrets`,
        input,
      ).then((r) => r.secret),
    removeSecret: (id: string, name: string) =>
      call<{ removed: boolean }>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`,
        {},
      ).then((r) => r.removed),
    /** Trust exactly what was shown: the node refuses when the plugin changed since. */
    trustPlugin: (id: string, plugin: string, hashes: PluginSummaryView["hashes"]) =>
      call<{ plugin: PluginView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}/trust`,
        { hashes },
      ).then((r) => r.plugin),
    /** The fields a selection of a source may filter and sort by (TASK-NXKZ). */
    sourceQueryFields: (id: string, target: SourceQueryTargetInput) =>
      call<{ fields: SourceQueryFieldsView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/source-query/fields`,
        target,
      ).then((r) => r.fields),
    /** The values of a field with a long list whose name has `q`. */
    sourceQueryValues: (id: string, target: SourceQueryTargetInput, field: string, q: string) =>
      call<{ values: { id: string; name: string; description?: string }[] }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/source-query/values`,
        { ...target, field, q },
      ).then((r) => r.values),
    /** How many open tasks meet the conditions, of how many open ones. */
    sourceQueryCount: (id: string, target: SourceQueryTargetInput, where: SelectConditionView[]) =>
      call<{ count: SourceCountView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/source-query/count`,
        { ...target, where: where.map((c) => ({ field: c.field, op: c.op, values: c.values })) },
      ).then((r) => r.count),
    /** Save the selection of a source; an empty one takes it away. */
    setSourceSelection: (id: string, source: string, selection: SourceSelectionView) =>
      call<{ source: SourcePolicyView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/sources/${encodeURIComponent(source)}/selection`,
        selection,
      ).then((r) => r.source),
    untrustPlugin: (id: string, plugin: string) =>
      call<{ ok: true }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}/untrust`,
        {},
      ),
    /**
     * The secrets and sign-ins of a plugin: whether each secret is set (never its value), whether the person
     * signed in, the sign-in under way, and what keeps the plugin from starting.
     */
    pluginAuth: (id: string, plugin: string) =>
      call<{ auth: PluginAuthView }>("GET", `${pluginPath(id, plugin)}/auth`).then((r) => r.auth),
    /** Keep a secret of a plugin in the node's store; the answer says it is set, never what it is. */
    setPluginSecret: (id: string, plugin: string, field: string, value: string) =>
      call<{ secret: PluginSecretFieldView }>("POST", `${pluginPath(id, plugin)}/secrets`, {
        field,
        value,
      }).then((r) => r.secret),
    removePluginSecret: (id: string, plugin: string, field: string) =>
      call<{ removed: boolean }>(
        "DELETE",
        `${pluginPath(id, plugin)}/secrets/${encodeURIComponent(field)}`,
        {},
      ).then((r) => r.removed),
    /** Start a sign-in of a plugin: the code the person enters at the service's page. */
    startPluginSignIn: (id: string, plugin: string, name: string) =>
      call<{ flow: PluginSignInFlowView }>(
        "POST",
        `${pluginPath(id, plugin)}/sign-ins/${encodeURIComponent(name)}/start`,
        {},
      ).then((r) => r.flow),
    signOutOfPlugin: (id: string, plugin: string, name: string) =>
      call<{ removed: boolean }>(
        "POST",
        `${pluginPath(id, plugin)}/sign-ins/${encodeURIComponent(name)}/sign-out`,
        {},
      ).then((r) => r.removed),
    /** The person's own OAuth app for a sign-in; `null` takes a key away. The secret is never sent back. */
    setPluginSignInClient: (
      id: string,
      plugin: string,
      name: string,
      client: { client_id?: string | null; client_secret?: string | null },
    ) =>
      call<{ sign_in: PluginSignInView }>(
        "POST",
        `${pluginPath(id, plugin)}/sign-ins/${encodeURIComponent(name)}/client`,
        client,
      ).then((r) => r.sign_in),
    /**
     * Update a plugin to a version the node offers (`PluginView.update`), allowing the added permissions named in
     * `allow`: the person's trust in that version (part 4 of the plugin api).
     */
    updatePluginTo: (id: string, plugin: string, input: PluginUpdateInput) =>
      call<{ plugin: PluginView }>("POST", `${pluginPath(id, plugin)}/update`, input).then(
        (r) => r.plugin,
      ),
    /** Turn permissions of a plugin off (or on again); `off` names every key that is off now (part 4). */
    setPluginPermissions: (id: string, plugin: string, off: string[]) =>
      call<{ plugin: PluginView }>("POST", `${pluginPath(id, plugin)}/permissions`, { off }).then(
        (r) => r.plugin,
      ),
    /** The node's MCP access: whether `/v1/node/mcp` is served, its address, the groups a token may allow, the tokens. */
    mcpAccess: () =>
      call<{ access: McpAccessView }>("GET", "/v1/node/mcp-access").then((r) => r.access),
    /** A token for one MCP client; its secret comes back here once and never again. */
    addMcpToken: (input: { name: string; rights: McpTokenRights; projects: "all" | string[] }) =>
      call<{ token: string; info: McpTokenView }>("POST", "/v1/node/mcp-tokens", input),
    updateMcpToken: (
      id: string,
      change: { name?: string; rights?: McpTokenRights; projects?: "all" | string[] },
    ) =>
      call<{ info: McpTokenView }>(
        "POST",
        `/v1/node/mcp-tokens/${encodeURIComponent(id)}`,
        change,
      ).then((r) => r.info),
    revokeMcpToken: (id: string) =>
      call<{ revoked: string }>("DELETE", `/v1/node/mcp-tokens/${encodeURIComponent(id)}`, {}),
    /** The node's catalog of MCP connectors (TASK-YX58): entries, secrets by name, approvals. */
    connectors: () =>
      call<{ connectors: NodeConnectorView[] }>("GET", "/v1/node/connectors").then(
        (r) => r.connectors,
      ),
    /** Add or change a connector of the catalog; it serves nothing until approved as it stands. */
    putConnector: (id: string, entry: ConnectorEntryView) =>
      call<{ connector: NodeConnectorView }>("POST", "/v1/node/connectors", { id, entry }).then(
        (r) => r.connector,
      ),
    /** Put a plugin kodel ships in the catalog by its name (`builtin:github`); approving it is a step of its own. */
    addBuiltinConnector: (body: BuiltinConnectorBody) =>
      call<{ connector: NodeConnectorView }>("POST", "/v1/node/connectors", body).then(
        (r) => r.connector,
      ),
    removeConnector: (id: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/connectors/${encodeURIComponent(id)}`).then(
        (r) => r.removed,
      ),
    /** Reach a connector and list its tools as they are now; a stdio one's program is started. */
    probeConnector: (id: string, project?: string) =>
      call<{ probe: ConnectorProbeView }>(
        "POST",
        `/v1/node/connectors/${encodeURIComponent(id)}/probe`,
        project === undefined ? {} : { project },
      ).then((r) => r.probe),
    /** Approve exactly what a probe showed: the node refuses when the connector or its tools changed since. */
    approveConnector: (
      id: string,
      shown: { config: string; tools_hash: string },
      project?: string,
    ) =>
      call<{ connector: NodeConnectorView }>(
        "POST",
        `/v1/node/connectors/${encodeURIComponent(id)}/approve`,
        { ...shown, ...(project === undefined ? {} : { project }) },
      ).then((r) => r.connector),
    unapproveConnector: (id: string) =>
      call<{ removed: boolean }>(
        "POST",
        `/v1/node/connectors/${encodeURIComponent(id)}/unapprove`,
        {},
      ).then((r) => r.removed),
    /** Grant a connector to the node's manager sessions (every approved tool, or the masks), or take it away. */
    grantManagerConnector: (id: string, tools?: string[]) =>
      call<{ connector: NodeConnectorView }>(
        "POST",
        `/v1/node/connectors/${encodeURIComponent(id)}/manager`,
        tools === undefined ? {} : { tools },
      ).then((r) => r.connector),
    revokeManagerConnector: (id: string) =>
      call<{ connector: NodeConnectorView }>(
        "DELETE",
        `/v1/node/connectors/${encodeURIComponent(id)}/manager`,
      ).then((r) => r.connector),
    /** The node's copy of the plugin catalog (TASK-Y5R7): every plugin, the window filters. */
    catalog: () => call<CatalogListView>("GET", "/v1/node/catalog"),
    /** One plugin of the catalog with all its versions. */
    catalogPlugin: (id: string) =>
      call<CatalogPluginView>("GET", `/v1/node/catalog/${encodeURIComponent(id)}`),
    /** The README of a plugin, or the CHANGELOG of one of its versions, as markdown. */
    catalogText: (id: string, file: "readme" | "changelog", version?: string) => {
      const params = new URLSearchParams({ file });
      if (version !== undefined) params.set("version", version);
      return call<{ markdown: string }>(
        "GET",
        `/v1/node/catalog/${encodeURIComponent(id)}/text?${params.toString()}`,
      ).then((r) => r.markdown);
    },
    /** A picture of the catalog (`a/<sha256>.png`) as a `data:` address the window can show. */
    catalogImage: (name: string) => {
      const hash = /^a\/([0-9a-f]{64})\.png$/.exec(name)?.[1] ?? "";
      return call<{ png_base64: string }>("GET", `/v1/node/catalog-assets/${hash}`).then(
        (r) => `data:image/png;base64,${r.png_base64}`,
      );
    },
    /** The plugins installed on the node, one record each, with their parts in every project (TASK-Y5R7). */
    installedPlugins: () =>
      call<{ plugins: InstalledPluginView[] }>("GET", "/v1/node/plugins/installed").then(
        (r) => r.plugins,
      ),
    installedPlugin: (id: string) =>
      call<{ plugin: InstalledPluginView }>("GET", installedApi(id)).then((r) => r.plugin),
    /** Install from git or a folder of the node; it runs nowhere until trusted and turned on. */
    installPlugin: (body: {
      git?: { url: string; ref?: string; path?: string };
      folder?: string;
    }) =>
      call<{ plugin: InstalledPluginView }>("POST", "/v1/node/plugins/installed", body).then(
        (r) => r.plugin,
      ),
    /**
     * Install a plugin of the catalog, trusted and turned on in the projects ticked (TASK-Y5R7, task 4): one decision.
     * The node refuses it when the code is not the catalog's, or asks for more than `shown` says the person saw.
     */
    installFromCatalog: (id: string, body: CatalogInstallBody) =>
      call<{ plugin: InstalledPluginView }>(
        "POST",
        `/v1/node/catalog/${encodeURIComponent(id)}/install`,
        body,
      ).then((r) => r.plugin),
    /** Trust the code as shown (`shown` of the view); the node refuses when it changed since. */
    trustInstalled: (
      id: string,
      shown: { tree: string; manifest: string; config: string },
      off?: string[],
    ) =>
      call<{ plugin: InstalledPluginView }>("POST", `${installedApi(id)}/trust`, {
        shown,
        ...(off === undefined ? {} : { off }),
      }).then((r) => r.plugin),
    /** The node's options of the plugin; a project keeps only its values that differ. A changed host asks trust again. */
    setInstalledOptions: (id: string, options: Record<string, unknown>) =>
      call<{ plugin: InstalledPluginView }>("POST", `${installedApi(id)}/options`, {
        options,
      }).then((r) => r.plugin),
    /** What the install of the plugin's sidecar does here (a browser), whether the node has it, and its Download. */
    sidecarSetup: (id: string) =>
      call<{ sidecar: SidecarSetupView; job?: SidecarJobView }>(
        "GET",
        `${installedApi(id)}/sidecar`,
      ),
    /** Download: the plan as it was shown, confirmed by the person; it runs in the background on the node. */
    startSidecarSetup: (id: string, plan: SidecarPlanView) =>
      call<{ job: SidecarJobView }>("POST", `${installedApi(id)}/sidecar`, {
        plan,
        confirmed: true,
      }).then((r) => r.job),
    cancelSidecarSetup: (id: string) =>
      call<{ cancelled: boolean }>("POST", `${installedApi(id)}/sidecar/cancel`, {}).then(
        (r) => r.cancelled,
      ),
    untrustInstalled: (id: string) =>
      call<{ plugin: InstalledPluginView }>("POST", `${installedApi(id)}/untrust`, {}).then(
        (r) => r.plugin,
      ),
    /** Turn parts on in a project as its settings were shown (`config` of its row). */
    enableInstalled: (
      id: string,
      project: string,
      body: { parts: PluginPartName[]; shown_config: string; allow?: string[] },
    ) =>
      call<{ plugin: InstalledPluginView }>(
        "POST",
        `${installedApi(id)}/projects/${encodeURIComponent(project)}`,
        body,
      ).then((r) => r.plugin),
    disableInstalled: (id: string, project: string, parts?: PluginPartName[]) =>
      call<{ plugin: InstalledPluginView }>(
        "DELETE",
        `${installedApi(id)}/projects/${encodeURIComponent(project)}${parts === undefined ? "" : `?parts=${parts.join(",")}`}`,
      ).then((r) => r.plugin),
    removeInstalled: (id: string) =>
      call<{ removed: true }>("DELETE", installedApi(id)).then((r) => r.removed),
    /**
     * Update to the version the node found (`offer` of the view), trusting it as shown (`offer.shown`). A permission it
     * adds stays off unless named in `allow`; a plugin of the catalog is checked against the catalog again.
     */
    updateInstalled: (
      id: string,
      shown: { tree: string; manifest: string; config: string },
      allow?: string[],
    ) =>
      call<{ plugin: InstalledPluginView }>("POST", `${installedApi(id)}/update`, {
        shown,
        ...(allow === undefined ? {} : { allow }),
      }).then((r) => r.plugin),
    /** The plugins agents proposed to develop, the oldest first. */
    pluginProposals: () =>
      call<{ proposals: PluginProposalView[] }>("GET", "/v1/node/plugins/proposals").then(
        (r) => r.proposals,
      ),
    /** Done with a proposal: developing it started, or the person dismissed it. */
    dismissPluginProposal: (id: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/plugins/proposals/${encodeURIComponent(id)}`),
    /** The person's requests to the kodel developers and the agents' drafts; `look` asks kodel.ai for news first. */
    feedback: (look = false) =>
      call<FeedbackListView>("GET", `/v1/node/feedback${look ? "?look=1" : ""}`),
    sendFeedback: (body: {
      type: "bug" | "feature" | "feedback";
      message: string;
      draft?: string;
    }) =>
      call<{ request: FeedbackRequestView }>("POST", "/v1/node/feedback", body).then(
        (r) => r.request,
      ),
    discardFeedbackDraft: (id: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/feedback/drafts/${encodeURIComponent(id)}`),
    feedbackDialog: (id: string) =>
      call<{ dialog: FeedbackDialogView }>(
        "GET",
        `/v1/node/feedback/${encodeURIComponent(id)}`,
      ).then((r) => r.dialog),
    /** The id of the new message: its files name it. */
    replyFeedback: (id: string, text: string) =>
      call<{ message: string }>("POST", `/v1/node/feedback/${encodeURIComponent(id)}/messages`, {
        text,
      }).then((r) => r.message),
    /** A file of the first message, or of the reply `message`. */
    attachFeedback: (id: string, file: Blob, name: string, message?: string) =>
      upload(
        `/v1/node/feedback/${encodeURIComponent(id)}/files${message === undefined ? "" : `?message=${encodeURIComponent(message)}`}`,
        file,
        name,
        {},
      ),
    deleteFeedback: (id: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/feedback/${encodeURIComponent(id)}`),
    /** The plugins developed on the node: each with its last version and what changed since. */
    devPlugins: () =>
      call<{ plugins: DevPluginView[] }>("GET", "/v1/node/plugins/dev").then((r) => r.plugins),
    /** Start one: its working folder and repository, from the files of a plugin of tools. */
    createDevPlugin: (input: { id: string; description?: string }) =>
      call<{ plugin: DevPluginView }>("POST", "/v1/node/plugins/dev", input).then((r) => r.plugin),
    /** What accepting the folder now would make: the next version, its changes, what it reads and where it goes. */
    checkDevPlugin: (id: string) =>
      call<{ check: DevPluginCheckView }>("GET", devPluginApi(id)).then((r) => r.check),
    /** Accept the folder as it was shown (`shown` is the check's `tree`): a `changed_since_shown` refusal if not. */
    acceptDevPlugin: (id: string, input: { shown: string; note?: string }) =>
      call<{ version: DevPluginVersionView }>("POST", `${devPluginApi(id)}/accept`, input).then(
        (r) => r.version,
      ),
    devPluginVersions: (id: string) =>
      call<{ versions: DevPluginVersionView[] }>("GET", `${devPluginApi(id)}/versions`).then(
        (r) => r.versions,
      ),
    /** Put the files of an accepted version back into the working folder; the versions stay as they are. */
    restoreDevPlugin: (id: string, version: number) =>
      call<{ ok: true }>("POST", `${devPluginApi(id)}/restore`, { version }),
    /** The conversations with the agent that develops a plugin, the most recent first. */
    pluginSessions: (id: string) =>
      call<{ sessions: PluginSessionView[] }>("GET", `${devPluginApi(id)}/sessions`).then(
        (r) => r.sessions,
      ),
    startPluginSession: (id: string, text: string) =>
      call<{ session: PluginSessionView }>("POST", `${devPluginApi(id)}/sessions`, { text }).then(
        (r) => r.session,
      ),
    pluginSession: (id: string, session: string) =>
      call<{ session: PluginSessionView }>("GET", pluginSessionApi(id, session)).then(
        (r) => r.session,
      ),
    /** As `managerEvents`: `agent` (the view), unnamed `SessionEvent`s and `end`. */
    pluginSessionEvents: (id: string, session: string, handlers: EventHandlers) =>
      events(`${pluginSessionApi(id, session)}/events`, handlers),
    pluginSessionSend: (id: string, session: string, text: string) =>
      call<{ ok: true }>("POST", `${pluginSessionApi(id, session)}/send`, { text }),
    pluginSessionInterrupt: (id: string, session: string) =>
      call<{ ok: true }>("POST", `${pluginSessionApi(id, session)}/interrupt`, {}),
    /** The node's voice providers and the default one (`docs/voice.md`); never a key. */
    voiceSettings: () =>
      call<{ settings: VoiceSettingsView }>("GET", "/v1/node/voice").then((r) => r.settings),
    removeVoiceProvider: (id: string) =>
      call<{ settings: VoiceSettingsView }>(
        "DELETE",
        `/v1/node/voice/${encodeURIComponent(id)}`,
      ).then((r) => r.settings),
    /** A short sample of a voice: base64 audio and its type. */
    voiceSample: (id: string, voice: string, key?: string) =>
      call<{ audio: string; type: string }>(
        "POST",
        `/v1/node/voice/${encodeURIComponent(id)}/sample`,
        key === undefined ? { voice } : { voice, key },
      ).then((r) => ({ audio: r.audio, type: r.type })),
    /** The speech models the provider lists for a key: the one given (before it is kept) or the one kept. */
    voiceModels: (id: string, key?: string) =>
      call<{ models: { id: string; note?: string }[] }>(
        "POST",
        `/v1/node/voice/${encodeURIComponent(id)}/models`,
        key === undefined ? {} : { key },
      ).then((r) => r.models),
    /** The settings of dictation (`docs/voice.md`, "Dictation"). */
    dictationSettings: () =>
      call<{ settings: DictationSettingsView }>("GET", "/v1/node/dictation").then(
        (r) => r.settings,
      ),
    /** Changes them; a program of its own cannot be named here (`kodel dictation command set`). */
    saveDictation: (patch: DictationPatch) =>
      call<{ settings: DictationSettingsView }>("POST", "/v1/node/dictation", patch).then(
        (r) => r.settings,
      ),
    /** Runs an engine (the chosen one, or `engine`) on a second of silence. */
    checkDictation: (engine?: string) =>
      call<{ text: string }>(
        "POST",
        "/v1/node/dictation/check",
        engine === undefined ? {} : { engine },
      ),
    /** Opens a recording; its audio goes in chunks of PCM16 mono at 16 kHz, base64, 32 KiB at most. */
    dictationStart: (language?: string) =>
      call<{ id: string }>("POST", "/v1/dictation", language === undefined ? {} : { language }),
    dictationAudio: (id: string, pcm: string) =>
      call<{ ok: true }>("POST", `/v1/dictation/${encodeURIComponent(id)}/audio`, { pcm }),
    /** Ends it and gives the text. */
    dictationFinish: (id: string) =>
      call<{ text: string }>("POST", `/v1/dictation/${encodeURIComponent(id)}/finish`, {}),
    dictationCancel: (id: string) =>
      call<{ ok: true }>("DELETE", `/v1/dictation/${encodeURIComponent(id)}`),
    /** What was said with the voice of a manager conversation, oldest first. */
    voiceTalks: (manager: string) =>
      call<{ lines: VoiceTalkLine[] }>(
        "GET",
        `/v1/managers/${encodeURIComponent(manager)}/voice/talks`,
      ).then((r) => r.lines),
    /** The node's own secrets (for connectors of every project); never a value. */
    nodeSecrets: () =>
      call<{ secrets: NodeSecretView[] }>("GET", "/v1/node/secrets").then((r) => r.secrets),
    setNodeSecret: (input: { name: string; value: string; expires_at?: number | null }) =>
      call<{ secret: NodeSecretView }>("POST", "/v1/node/secrets", input).then((r) => r.secret),
    removeNodeSecret: (name: string) =>
      call<{ removed: boolean }>("DELETE", `/v1/node/secrets/${encodeURIComponent(name)}`).then(
        (r) => r.removed,
      ),
    /** The connectors as a project sees them, with its grants. */
    projectConnectors: (id: string) =>
      call<{ connectors: ProjectConnectorView[] }>(
        "GET",
        `/v1/projects/${encodeURIComponent(id)}/connectors`,
      ).then((r) => r.connectors),
    /** Grant a connector to a project: every approved tool, or those the masks match. */
    grantConnector: (id: string, connector: string, tools?: string[]) =>
      call<{ connectors: ProjectConnectorView[] }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/connectors/${encodeURIComponent(connector)}/grant`,
        tools === undefined ? {} : { tools },
      ).then((r) => r.connectors),
    revokeConnector: (id: string, connector: string) =>
      call<{ connectors: ProjectConnectorView[] }>(
        "DELETE",
        `/v1/projects/${encodeURIComponent(id)}/connectors/${encodeURIComponent(connector)}/grant`,
      ).then((r) => r.connectors),
    /**
     * What `kodel plugin doctor` says of the project's plugin sources: trust, options, secrets, the node's sign-in and
     * each tracker's own check. A trusted source is started to be asked.
     */
    pluginDoctor: (id: string) =>
      call<{ doctor: PluginDoctorView }>(
        "GET",
        `/v1/projects/${encodeURIComponent(id)}/plugins/doctor`,
      ).then((r) => r.doctor),
    /** A person's change of the policies of a task source (the local one too); it never resets a plugin's trust. */
    setSourcePolicies: (id: string, source: string, input: SourcePoliciesInput) =>
      call<{ source: SourcePolicyView }>(
        "POST",
        `/v1/projects/${encodeURIComponent(id)}/sources/${encodeURIComponent(source)}/policies`,
        input,
      ).then((r) => r.source),
    /** What waits for the person across every project. */
    inbox: () => call<{ entries: InboxView[] }>("GET", "/v1/inbox").then((r) => r.entries),
    /** The node's event stream: `runs` of every project, and `node` when the projects change. */
    nodeEvents: (handlers: EventHandlers) => events("/v1/events", handlers),
    /** What this device may do in the open project, or in `project` (a card of another project's run or task). */
    me: (project?: string) => call<Me & { ok: true }>("GET", `${projectApi(project)}/me`),
    pair: (code: string, name: string) => call<{ ok: true }>("POST", "/v1/pair", { code, name }),
    /** A one-time code that pairs another device with this node, for five minutes (TASK-PSBC). */
    pairingCode: () =>
      call<{ code: string; expires_at: number }>("POST", "/v1/pair/code", {}).then((r) => ({
        code: r.code,
        expiresAt: r.expires_at,
      })),
    sessions: () => call<{ sessions: Session[]; proposals: number }>("GET", `${projectApi()}/runs`),
    /** `project`: the run's, when it is not the open one (a card in a manager's conversation). */
    detail: (id: string, pick?: DecisionRef, project?: string) => {
      const q = pick ? `?kind=${pick.kind}&node=${encodeURIComponent(pick.node)}` : "";
      return call<{ detail: GateDetail }>("GET", `${run(id, project)}${q}`).then((r) => r.detail);
    },
    /**
     * A file's diff from the run's start, or from where the run reached the gate `since` (what changed after the
     * person last looked there); `full`: every line of the file as context, so its whole new text is in the rows.
     */
    diff: (
      id: string,
      path: string,
      options: { since?: { node: string; attempt: number }; full?: boolean; project?: string } = {},
    ) => {
      const q = new URLSearchParams({ path });
      if (options.since) q.set("since", `${options.since.node}:${options.since.attempt}`);
      if (options.full) q.set("full", "1");
      return call<{ diff: WebDiff }>(
        "GET",
        `${run(id, options.project)}/diff?${q.toString()}`,
      ).then((r) => r.diff);
    },
    /**
     * The views plugins add to the run's card (`ui.views`, plugin api part 10): today a section drawn by a block of the
     * window, the pull requests of the run with their state and CI.
     */
    runViews: (id: string, project?: string) =>
      call<{ views: RunPluginView[] }>("GET", `${run(id, project)}/views`).then((r) => r.views),
    /** The places of plugins a run shows (TASK-RDET part 3): step cards and sections, pages or components. */
    runPlaces: (id: string, project?: string) =>
      call<{ places: RunPlaceView[] }>("GET", `${run(id, project)}/places`).then((r) => r.places),
    /** A page of a place, for the frame host (never loaded by address). */
    placePage: (id: string, plugin: string, place: string, name: string, project?: string) =>
      call<{ page: PlacePage }>(
        "GET",
        `${run(id, project)}/places/${encodeURIComponent(plugin)}/${encodeURIComponent(place)}/${encodeURIComponent(name)}`,
      ).then((r) => r.page),
    /** What a page gets (`onData`). */
    placeData: (
      id: string,
      plugin: string,
      place: string,
      name: string,
      step?: string,
      project?: string,
    ) =>
      call<{ data: ViewData }>(
        "GET",
        `${run(id, project)}/places/${encodeURIComponent(plugin)}/${encodeURIComponent(place)}/${encodeURIComponent(name)}/data${step === undefined ? "" : `?step=${encodeURIComponent(step)}`}`,
      ).then((r) => r.data),
    /** A page's call of its plugin's read-only tool. */
    placeCall: (id: string, plugin: string, body: PlaceCallBody, project?: string) =>
      call<{ answer: ViewCallAnswer }>(
        "POST",
        `${run(id, project)}/places/${encodeURIComponent(plugin)}/call`,
        body,
      ).then((r) => r.answer),
    addComment: (id: string, node: string, attempt: number, c: Comment, project?: string) =>
      call<{ ok: true }>("POST", `${run(id, project)}/comments`, { node, attempt, ...c }),
    deleteComment: (id: string, node: string, attempt: number, index: number, project?: string) =>
      call<{ ok: true }>("DELETE", `${run(id, project)}/comments`, { node, attempt, index }),
    check: (
      id: string,
      ref: DecisionRef,
      decision: "approve" | "reject" | "resume",
      reason?: string,
      /** What an approval does with the comments recorded at the gate; needed when it has some. */
      comments?: CommentsChoice,
      project?: string,
      /** `card:<ui.show event id>`: the decision is made from a manager's card, and the node tells that manager. */
      via?: string,
      /** The commit the person was shown at the gate (40 hex digits); an approval records it for a merge. */
      head?: string,
      /** Why the person approves past results that are outdated (TASK-S8RK); asked for with `GATE_OUTDATED`. */
      outdatedReason?: string,
    ) =>
      call<{ flow: number; result: CheckResult }>("POST", `${run(id, project)}/decisions/check`, {
        ref,
        decision,
        ...(reason === undefined ? {} : { reason }),
        ...(comments === undefined ? {} : { comments }),
        ...(via === undefined ? {} : { via }),
        ...(head === undefined ? {} : { head }),
        ...(outdatedReason === undefined ? {} : { outdated_reason: outdatedReason }),
      }),
    /** The automations of the node (`docs/automations.md`); `event: automations` says when they change. */
    automations: () => call<AutomationsView & { ok: true }>("GET", "/v1/automations"),
    /** One with its history, newest first; `before`: the page after that start. */
    automation: (id: string, before?: string) =>
      call<AutomationDetail & { ok: true }>(
        "GET",
        `${automationApi(id)}${before === undefined ? "" : `?before=${encodeURIComponent(before)}`}`,
      ),
    createAutomation: (spec: AutomationSpec, enabled: boolean) =>
      call<{ automation: AutomationView }>("POST", "/v1/automations", { spec, enabled }).then(
        (r) => r.automation,
      ),
    /** `rev`: the one the change was made from; `conflict` (409) when it is not the one kept now. */
    changeAutomation: (id: string, rev: number, spec: AutomationSpec) =>
      call<{ automation: AutomationView }>("POST", automationApi(id), { rev, spec }).then(
        (r) => r.automation,
      ),
    enableAutomation: (id: string, enabled: boolean) =>
      call<{ automation: AutomationView }>("POST", `${automationApi(id)}/enabled`, {
        enabled,
      }).then((r) => r.automation),
    deleteAutomation: (id: string) =>
      call<{ ok: true }>("DELETE", automationApi(id)).then(() => undefined),
    /** Starts it now; `args` instead of the skill's arguments, for this start only. */
    runAutomation: (id: string, args?: string) =>
      call<{ start: AutomationStartView }>(
        "POST",
        `${automationApi(id)}/run`,
        args === undefined ? {} : { arguments: args },
      ).then((r) => r.start),
    automationStart: (id: string, start: string) =>
      call<{ start: AutomationStartDetail }>(
        "GET",
        `${automationApi(id)}/starts/${encodeURIComponent(start)}`,
      ).then((r) => r.start),
    stopAutomationStart: (id: string, start: string) =>
      call<{ ok: true }>(
        "POST",
        `${automationApi(id)}/starts/${encodeURIComponent(start)}/stop`,
        {},
      ),
    seenAutomationStart: (id: string, start: string) =>
      call<{ ok: true }>(
        "POST",
        `${automationApi(id)}/starts/${encodeURIComponent(start)}/seen`,
        {},
      ),
    /** A part of a file kept with a start: at most 8 MiB an answer. */
    artifactPiece: (
      id: string,
      start: string,
      artifact: string,
      piece: { version: number; offset: number; bytes: number },
    ) =>
      chatFile(
        `${automationApi(id)}/starts/${encodeURIComponent(start)}/artifacts/${encodeURIComponent(artifact)}/content?version=${piece.version}&offset=${piece.offset}&bytes=${piece.bytes}`,
      ),
    /** What the analyzer of `project` keeps of its Backlog (TASK-JVAR). */
    analysis: (project: string) =>
      call<{ analysis: AnalysisView }>("GET", `${projectApi(project)}/analysis`).then(
        (r) => r.analysis,
      ),
    /** What the analyzer keeps of one task of `project`. */
    analysisOf: (key: string, project: string) =>
      call<AnalysisTaskView & { ok: true }>(
        "GET",
        `${projectApi(project)}/analysis/${encodeURIComponent(key)}`,
      ).then(({ ok: _ok, ...view }) => view),
    /** Asks the analyzer of `project` to read these tasks, or the whole Backlog, first. */
    analyze: (keys: "all" | string[], project: string) =>
      call<{ analysis: AnalysisView }>("POST", `${projectApi(project)}/analysis`, {
        analyze: keys,
      }).then((r) => r.analysis),
    /** A person's change of the analyzer's settings of `project`. */
    setAnalyzer: (settings: AnalyzerSettingsPatch, project: string) =>
      call<{ analysis: AnalysisView }>("POST", `${projectApi(project)}/analysis`, {
        settings,
      }).then((r) => r.analysis),
    /** Stops the analyzer's call in `project` and forgets what was asked. */
    stopAnalysis: (project: string) =>
      call<{ ok: true }>("POST", `${projectApi(project)}/analysis/stop`, {}).then(() => undefined),
    /** The Queue of `project` and its Autostart (TASK-NBWQ). */
    queue: (project: string) =>
      call<{ queue: QueueView }>("GET", `${projectApi(project)}/queue`).then((r) => r.queue),
    /** A person's change of the Queue of `project`: an operation on tasks, Autostart's settings or "Hold new tasks". */
    changeQueue: (change: QueueChangeInput, project: string) =>
      call<{ queue: QueueView }>("POST", `${projectApi(project)}/queue`, change).then(
        (r) => r.queue,
      ),
    /** The tasks of the open project, or of `project` (a board of every project reads each without opening it). */
    tasks: (project?: string) =>
      call<{ tasks: TasksLoad }>("GET", tasksApi(project)).then((r) => r.tasks),
    /** The card of a task of the open project, or of `project`. */
    task: (key: string, project?: string) =>
      call<{ task: CardSlot }>("GET", task(key, project)).then((r) => r.task),
    /** Comments on a task of the open project, or of `project`. */
    commentTask: (key: string, text: string, project?: string) =>
      call<{ ok: true }>("POST", `${task(key, project)}/comments`, { text }),
    /** Publishes a task of the open project, or of `project`, to another task source (`kodel task publish`). */
    /** A person's approval of a task as shown (`kodel task approve`); `seen` is the `updatedAt` of the card shown. */
    approveTask: (key: string, seen: string, project?: string) =>
      call<{ ok: true }>("POST", `${task(key, project)}/approve`, { seen }).then(() => undefined),
    publishTask: (key: string, to: string, project?: string) =>
      call<{ published: PublishedTask }>("POST", `${task(key, project)}/publish`, { to }).then(
        (r) => r.published,
      ),
    /** Creates a task in the open project, or in `project`; answers its key. */
    createTask: (input: NewTaskInput, project?: string) =>
      call<{ key: string }>("POST", tasksApi(project), input).then((r) => r.key),
    askThread: (id: string) =>
      call<{ thread: AskThread }>("GET", `${run(id)}/ask`).then((r) => r.thread),
    ask: (id: string, question: string, refs: AskRef[] = []) =>
      call<{ thread: AskThread }>("POST", `${run(id)}/ask`, { question, refs }).then(
        (r) => r.thread,
      ),
    /** A run changed outside kodel: what its state says now, and the `flow` its acceptance names. */
    checkAck: (id: string, project?: string) =>
      call<{ flow: number; look: HandEditLook }>("POST", `${run(id, project)}/ack/check`, {}),
    /** Accepts the state shown by `checkAck`, as `kodel ack` does. */
    ack: (id: string, flow: number, note?: string, project?: string) =>
      call<{ ok: true }>("POST", `${run(id, project)}/ack`, {
        flow,
        ...(note === undefined || note === "" ? {} : { note }),
      }).then(() => undefined),
    /** The calls about a run name its project (`project`) when it is not the open one: a run belongs to one project. */
    checkCancel: (id: string, reason: string, project?: string) =>
      call<{ flow: number; task: string | null; task_closed?: boolean }>(
        "POST",
        `${run(id, project)}/cancel/check`,
        {
          reason,
        },
      ),
    cancel: (id: string, flow: number, project?: string) =>
      call<{ answer: CancelAnswer }>("POST", `${run(id, project)}/cancel/decide`, { flow }).then(
        (r) => r.answer,
      ),
    /** Starts a task of the open project, or of `project`: first a check (`confirm`), then with its `flow`. */
    startTask: (
      key: string,
      body: { pipeline?: string; engine?: string; flow?: number },
      project?: string,
    ) => call<ActionAnswer<StartResultView>>("POST", `${task(key, project)}/start`, body),
    /** Stops a run after its current step: first a question (`confirm`), then with its `flow`. */
    stopRun: (id: string, flow?: number, project?: string) =>
      call<ActionAnswer<RunStopView>>(
        "POST",
        `${run(id, project)}/stop`,
        flow === undefined ? {} : { flow },
      ),
    /**
     * Intervenes in an agent step (`reason`, what the agent is to do outside the step) or ends the open intervention
     * (`end`): first a check and a question (`confirm`), then with its `flow`. A person's action (TASK-S8RK).
     */
    interveneRun: (
      id: string,
      body: { node?: string; reason?: string; end?: true; flow?: number },
      project?: string,
    ) => call<ActionAnswer<RunInterveneView>>("POST", `${run(id, project)}/intervene`, body),
    /**
     * What an override of a check would do, with the flow the override names (TASK-S8RK): of the check `check`, or of
     * the failed check of the step the pause at `pause` names.
     */
    overrideCheck: (id: string, ask: { check: string } | { pause: string }, project?: string) =>
      call<{ check: RunOverrideCheckView }>("POST", `${run(id, project)}/override/check`, ask).then(
        (r) => r.check,
      ),
    /** Overrides the check a check named, with the person's reason. */
    override: (id: string, flow: number, reason: string, project?: string) =>
      call<{ result: RunOverrideView }>("POST", `${run(id, project)}/override`, {
        flow,
        reason,
      }).then((r) => r.result),
    /**
     * Checks a re-run at the run's gate (TASK-S8RK, step 3): what it would run, or why not. The answer's `flow` is
     * what `rerun` takes once the person confirmed.
     */
    rerunCheck: (
      id: string,
      body: { node?: string; items: { node: string; check_id?: string }[] },
      project?: string,
    ) =>
      call<{ flow: number; result: RerunCheckView }>(
        "POST",
        `${run(id, project)}/rerun/check`,
        body,
      ),
    /** Runs what `rerunCheck` showed again at the gate; it goes on on the node, the run's detail shows how. */
    rerun: (id: string, flow: number, project?: string) =>
      call<{ result: RerunView }>("POST", `${run(id, project)}/rerun`, { flow }).then(
        (r) => r.result,
      ),
    /**
     * What a skip at a pause would do, with the flow the skip names (TASK-S8RK): of the step `node`, or of the step the
     * pause at `pause` lets the person skip.
     */
    skipCheck: (id: string, ask: { node: string } | { pause: string }, project?: string) =>
      call<{ check: RunSkipCheckView }>("POST", `${run(id, project)}/skip/check`, ask).then(
        (r) => r.check,
      ),
    /** Skips the step a check named, with the person's reason. */
    skip: (id: string, flow: number, reason: string, project?: string) =>
      call<{ result: RunSkipView }>("POST", `${run(id, project)}/skip`, { flow, reason }).then(
        (r) => r.result,
      ),
    /** What a mark to skip `node` on its next entry would do, with the flow the mark names (`skip` takes it). */
    skipMarkCheck: (id: string, node: string, project?: string) =>
      call<{ check: RunSkipMarkCheckView }>("POST", `${run(id, project)}/skip/check`, {
        node,
        mark: true,
      }).then((r) => r.check),
    /** Lifts a mark to skip `node` on its next entry. */
    clearSkipMark: (id: string, node: string, project?: string) =>
      call<{ result: RunSkipView }>("POST", `${run(id, project)}/skip`, { node, clear: true }).then(
        (r) => r.result,
      ),
    /** A task drafted from the run's history, for the person to edit before "Create task from this". */
    runTaskDraft: (id: string, project?: string) =>
      call<{ draft: TaskDraftView }>("GET", `${run(id, project)}/task/draft`).then((r) => r.draft),
    /** Ties a run made without a task to one: an existing key, or a task made from the edited draft (TS5). */
    linkRunTask: (id: string, link: TaskLinkInput, project?: string) =>
      call<{ result: RunLinkView; created?: string }>("POST", `${run(id, project)}/task`, link),
    /** As `runTaskDraft`, for a session started by hand. */
    workerTaskDraft: (wid: string, project?: string) =>
      call<{ draft: TaskDraftView }>("GET", `${worker(wid, project)}/task/draft`).then(
        (r) => r.draft,
      ),
    /** As `linkRunTask`, for a session started by hand. */
    linkWorkerTask: (wid: string, link: TaskLinkInput, project?: string) =>
      call<{ result: RunLinkView; created?: string }>("POST", `${worker(wid, project)}/task`, link),
    stopAgent: (id: string, flow?: number, project?: string) =>
      call<ActionAnswer<StopResultView>>(
        "POST",
        `${run(id, project)}/agent/stop`,
        flow === undefined ? {} : { flow },
      ),
    /**
     * Starts the agent of a run again where the run stands, after it ended outside a wait: first a question
     * (`confirm`), then with its `flow`. `project`: the run's, when it is not the open one (a card of the board).
     */
    restartAgent: (id: string, flow?: number, project?: string) =>
      call<ActionAnswer<RestartResultView>>(
        "POST",
        `${run(id, project)}/agent/restart`,
        flow === undefined ? {} : { flow },
      ),
    // Manager sessions of the node (TASK-W6WY): node-level, like the inbox.
    /** Every engine kodel can run a manager on, ready or not (`ready`, `why`); `startManager` takes a ready one. */
    managerEngines: () =>
      call<{ engines: ManagerEngine[] }>("GET", "/v1/managers/engines").then((r) => r.engines),
    managers: () =>
      call<{ managers: ManagerView[] }>("GET", "/v1/managers").then((r) => r.managers),
    /** The skills agents proposed, waiting for the person (`docs/skills.md`, "Proposals"). */
    skillProposals: () =>
      call<{ proposals: SkillProposalView[] }>("GET", "/v1/skills/proposals").then(
        (r) => r.proposals,
      ),
    /** Accepts a proposal: the skill is written where its source keeps it. `commit`: written in the repository. */
    acceptSkillProposal: (id: string) =>
      call<{ ref: string; commit?: string }>(
        "POST",
        `/v1/skills/proposals/${encodeURIComponent(id)}/accept`,
        {},
      ),
    discardSkillProposal: (id: string) =>
      call<{ ok: true }>("POST", `/v1/skills/proposals/${encodeURIComponent(id)}/discard`, {}),
    /** The skills of the node's manager: the `/` menu of a manager conversation (`docs/skills.md`). */
    managerSkills: () => call<SkillsAnswer & { ok: true }>("GET", "/v1/managers/skills"),
    /**
     * Starts a conversation with its first message; `refs` put tasks into its context, `engine` picks a ready one of
     * `managerEngines()`, `model` one of its models (none: the engine's own default).
     */
    startManager: (
      text: string,
      refs: ManagerRef[] = [],
      engine?: string,
      model?: string,
      effort?: Effort,
      /** Files of the first message: the draft they were uploaded to (`draftAttach`) and their ids. */
      files?: { draft: string; attachments: string[] },
    ) =>
      call<{ manager: ManagerView }>("POST", "/v1/managers", {
        text,
        refs,
        ...(engine === undefined ? {} : { engine }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(files === undefined || files.attachments.length === 0
          ? {}
          : { draft: files.draft, attachments: files.attachments }),
      }).then((r) => r.manager),
    /**
     * A file for the first message of a session not started yet, under a draft id the window made (32 hex digits);
     * `startManager` and `startWorker` name the draft and the files' ids.
     */
    draftAttach: (draft: string, file: Blob, name: string, opts: UploadOptions = {}) =>
      upload(`/v1/drafts/${encodeURIComponent(draft)}/attachments`, file, name, opts),
    draftAttachments: (draft: string) =>
      call<{ attachments: ChatFileView[] }>(
        "GET",
        `/v1/drafts/${encodeURIComponent(draft)}/attachments`,
      ).then((r) => r.attachments),
    draftAttachmentRemove: (draft: string, att: string) =>
      call<{ ok: true }>(
        "DELETE",
        `/v1/drafts/${encodeURIComponent(draft)}/attachments/${encodeURIComponent(att)}`,
      ),
    manager: (id: string) =>
      call<{ manager: ManagerView }>("GET", managerApi(id)).then((r) => r.manager),
    /** The person's settings of the node's manager conversations. */
    managerSettings: () =>
      call<{ settings: ManagerSettingsView }>("GET", "/v1/node/manager").then((r) => r.settings),
    /** As `agentEvents`: `agent` (the view), unnamed `SessionEvent`s and `end`; the feed runs through every session of the conversation. */
    managerEvents: (id: string, handlers: EventHandlers) =>
      events(`${managerApi(id)}/events`, handlers),
    /** A message to the conversation; one that is over is continued by it (`cannot_resume` says why not). */
    managerSend: (id: string, text: string, refs: ManagerRef[] = [], attachments: string[] = []) =>
      call<{ ok: true }>("POST", `${managerApi(id)}/send`, {
        text,
        refs,
        ...(attachments.length === 0 ? {} : { attachments }),
      }),
    /** A file for the next message to the conversation; the answer's `id` goes in `managerSend`. */
    managerAttach: (id: string, file: Blob, name: string, opts: UploadOptions = {}) =>
      upload(`${managerApi(id)}/attachments`, file, name, opts),
    /** The files that wait to be sent (a window that was reloaded takes its chips back from this). */
    managerAttachments: (id: string) =>
      call<{ attachments: ChatFileView[] }>("GET", `${managerApi(id)}/attachments`).then(
        (r) => r.attachments,
      ),
    managerAttachmentRemove: (id: string, att: string) =>
      call<{ ok: true }>("DELETE", `${managerApi(id)}/attachments/${encodeURIComponent(att)}`),
    /** A file the conversation was given, while the node keeps it (7 days after it was sent). */
    managerAttachmentContent: (id: string, att: string) =>
      chatFile(`${managerApi(id)}/attachments/${encodeURIComponent(att)}/content`),
    managerInterrupt: (id: string) => call<{ ok: true }>("POST", `${managerApi(id)}/interrupt`, {}),
    /**
     * The model and the effort of the conversation from its next turn on (one or both); one that sleeps takes them when
     * it is continued.
     */
    managerOptions: (id: string, options: { model?: string; effort?: Effort }) =>
      call<{ ok: true }>("POST", `${managerApi(id)}/options`, options),
    managerStop: (id: string) => call<{ ok: true }>("POST", `${managerApi(id)}/stop`, {}),
    /** The run's agent of `worker: sdk`; `no_agent` (404) when it has none. */
    agentSession: (id: string, project?: string) =>
      call<{ agentSession: AgentView }>("GET", `${run(id, project)}/agent`).then(
        (r) => r.agentSession,
      ),
    /**
     * The agent's events: `agent` (the view, as it changes), unnamed messages (one `SessionEvent` each) and `end`
     * when a session that is over has sent what it kept.
     */
    agentEvents: (id: string, handlers: EventHandlers, native = false, project?: string) =>
      events(`${run(id, project)}/agent/events${native ? "?native=1" : ""}`, handlers),
    /**
     * A run as a person follows it (`@kodel-ai/run-feed`): the rail of its steps, the feed of every session of the
     * run so far, and the cursor its stream goes on from. Of the open project, or of `project`.
     */
    runFeed: (id: string, project?: string) =>
      call<RunFeedAnswer>("GET", `${run(id, project)}/feed`),
    /**
     * All one check of a step printed (`CheckItem.output`): `index` is the check's place (`CheckItem.index`), or
     * `command` for a command step's own command.
     */
    checkOutput: (
      id: string,
      node: string,
      attempt: number,
      index: number | "command",
      project?: string,
    ) =>
      call<{ output: CheckOutputView }>(
        "GET",
        `${run(id, project)}/checks/${encodeURIComponent(node)}/${attempt}/${index}/output`,
      ).then((r) => r.output),
    /**
     * One call of an agent of the run, whole: `body` is `tool.completed.body` of its session's feed (the feed itself
     * carries the input's head and the output's tail only).
     */
    callBody: (id: string, body: string, project?: string) =>
      call<{ call: CallBodyView }>(
        "GET",
        `${run(id, project)}/calls/${encodeURIComponent(body)}`,
      ).then((r) => r.call),
    /**
     * The run's feed as it goes on from `from` (the answer's `cursor`): the frames of `RunFeedStreamEvent`, by their
     * event name (`run`, `events`, `turns`, `delta`, `reset`, `end`), each with its JSON as the data.
     */
    runFeedEvents: (id: string, from: RunFeedCursor, handlers: EventHandlers, project?: string) =>
      events(
        `${run(id, project)}/feed/events${from === "" ? "" : `?from=${encodeURIComponent(from)}`}`,
        handlers,
      ),
    agentInterrupt: (id: string, project?: string) =>
      call<{ ok: true }>("POST", `${run(id, project)}/agent/interrupt`, {}),
    agentSend: (id: string, text: string, project?: string) =>
      call<{ ok: true }>("POST", `${run(id, project)}/agent/send`, { text }),
    /**
     * A question to the agent of a run that waits at a gate: it answers in the run's feed, and the gate keeps waiting.
     * `resumed`: its session had ended at the gate and was continued for the answer.
     */
    agentQuestion: (id: string, text: string, project?: string) =>
      call<{ ok: true; how: "sent" | "resumed" }>("POST", `${run(id, project)}/agent/question`, {
        text,
      }),
    /**
     * Where a run or a session works: `run:<id>` or `session:<wid>`. `unknown_workspace` (404) when its folder is
     * gone or the project has no such workspace.
     */
    /**
     * The repositories of the project (TASK-WS): the checkout it was added from (`primary`) and the ones the person
     * added. A project of several works in clones of all of them.
     */
    repositories: (project?: string) =>
      call<{ repositories: RepositoryView[] }>("GET", `${projectApi(project)}/repositories`).then(
        (r) => r.repositories,
      ),
    /** Adds a repository to the project (a person's action); `bad_request` for a taken name or a URL with a credential. */
    addRepository: (
      repo: {
        name: string;
        clone_url: string;
        default_branch: string;
        lazy?: boolean;
        add?: "ask" | "agent";
      },
      project?: string,
    ) =>
      call<{ repositories: RepositoryView[] }>(
        "POST",
        `${projectApi(project)}/repositories`,
        repo,
      ).then((r) => r.repositories),
    /** Changes how a repository comes into a workspace (a person's action): `lazy`, and who adds it later (`add`). */
    updateRepository: (
      name: string,
      change: { lazy?: boolean; add?: "ask" | "agent" },
      project?: string,
    ) =>
      call<{ repositories: RepositoryView[] }>(
        "POST",
        `${projectApi(project)}/repositories/${encodeURIComponent(name)}`,
        change,
      ).then((r) => r.repositories),
    /** Takes a repository out of the project (a person's action); the checkout it was added from stays. */
    removeRepository: (name: string, project?: string) =>
      call<{ repositories: RepositoryView[] }>(
        "DELETE",
        `${projectApi(project)}/repositories/${encodeURIComponent(name)}`,
        {},
      ).then((r) => r.repositories),
    /** The forwarded ports of the project's workspaces (TASK-WS), the newest first. */
    forwards: (project?: string) =>
      call<{ forwards: ForwardItemView[] }>("GET", `${projectApi(project)}/forwards`).then(
        (r) => r.forwards,
      ),
    /**
     * A one-time link (a minute) that opens a forwarded port (a person's act). `local`: it opens as it is in a browser
     * of the node's machine; else only its path is good, behind the desktop's tunnel to the node.
     */
    forwardLink: (id: string, project?: string) =>
      call<{ url: string; local: boolean; via?: ForwardVia }>(
        "POST",
        `${projectApi(project)}/forwards/${encodeURIComponent(id)}/link`,
        {},
      ).then((r) => ({
        url: r.url,
        local: r.local,
        ...(r.via === undefined ? {} : { via: r.via }),
      })),
    /** Closes a forwarded port (a person's act). */
    closeForward: (id: string, project?: string) =>
      call<{ forward: ForwardItemView }>(
        "POST",
        `${projectApi(project)}/forwards/${encodeURIComponent(id)}/close`,
        {},
      ).then((r) => r.forward),
    /** Shares a forwarded port with anyone who has the link (a person's act); the same link while it is shared. */
    shareForward: (id: string, project?: string) =>
      call<{ url: string }>(
        "POST",
        `${projectApi(project)}/forwards/${encodeURIComponent(id)}/share`,
        {},
      ).then((r) => r.url),
    /** Takes the share of a forwarded port back (a person's act). */
    unshareForward: (id: string, project?: string) =>
      call<{ forward: ForwardItemView }>(
        "POST",
        `${projectApi(project)}/forwards/${encodeURIComponent(id)}/unshare`,
        {},
      ).then((r) => r.forward),
    /** The workspaces of the project (TASK-WS), from the node's records; the ones taken away are not listed. */
    workspaces: (project?: string) =>
      call<{ workspaces: WorkspaceItemView[] }>("GET", `${projectApi(project)}/workspaces`).then(
        (r) => r.workspaces,
      ),
    /**
     * Takes a workspace away (a person's action): its folder, and with `delete_branch` its branch. `in_use` (409)
     * while a run or a session works there, unless `force`.
     */
    removeWorkspace: (
      id: string,
      options: { force?: boolean; delete_branch?: boolean } = {},
      project?: string,
    ) =>
      call<{ removed: boolean }>(
        "DELETE",
        `${projectApi(project)}/workspaces/${encodeURIComponent(`ws:${id}`)}?${new URLSearchParams({
          ...(options.force === true ? { force: "1" } : {}),
          ...(options.delete_branch === true ? { delete_branch: "1" } : {}),
        })}`,
        {},
      ).then((r) => r.removed),
    /** The browser (and any screen) a workspace's sessions share: whether each runs now. */
    workspaceScreens: (ws: string, project?: string) =>
      call<{
        screens: {
          plugin: string;
          title: string;
          running: boolean;
          missing?: string;
          need?: "install" | "turn_on" | "download" | "settings";
        }[];
      }>("GET", `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/screens`).then(
        (r) => r.screens,
      ),
    /** Starts a workspace's browser for the person, with no session. */
    startWorkspaceScreen: (ws: string, plugin: string, project?: string) =>
      call<{ ok: true }>(
        "POST",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/screens/${encodeURIComponent(plugin)}/start`,
        {},
      ).then(() => undefined),
    /** A person's shells in a workspace (TASK-7GGE), in the order they were opened. */
    workspaceTerminals: (ws: string, project?: string) =>
      call<{ terminals: WorkspaceTerminalView[] }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/terminals`,
      ).then((r) => r.terminals),
    /** Opens a shell in the workspace's folder and sandbox; its first size is the window's terminal. */
    openWorkspaceTerminal: (
      ws: string,
      size: { cols: number; rows: number } | undefined,
      project?: string,
    ) =>
      call<{ terminal: WorkspaceTerminalView; sandbox: "none" | "disk" | "docker" }>(
        "POST",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/terminals`,
        size === undefined ? {} : { cols: size.cols, rows: size.rows },
      ),
    /** Stops a shell and forgets it. */
    closeWorkspaceTerminal: (ws: string, id: string, project?: string) =>
      call<{ ok: true }>(
        "DELETE",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/terminals/${encodeURIComponent(id)}`,
      ).then(() => undefined),
    /** The path of a shell's WebSocket, with the window's terminal size for its first screen. */
    workspaceTerminalPath: (
      ws: string,
      id: string,
      size: { cols: number; rows: number },
      project?: string,
    ) =>
      `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/terminals/${encodeURIComponent(id)}/io?cols=${size.cols}&rows=${size.rows}`,
    workspace: (ws: string, project?: string) =>
      call<{ workspace: WorkspacePlace }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}`,
      ).then((r) => r.workspace),
    /** One level of a folder of a working copy, its folders first; what git ignores and secret files left out. */
    workspaceTree: (ws: string, path: string, project?: string) =>
      call<{ tree: TreeData }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/tree?${new URLSearchParams({ path })}`,
      ).then((r) => r.tree),
    /**
     * A file of a working copy whole, as a diff with every line as context: what the work did to it since the fork,
     * or, with `sha`, what that commit did to it. The rows of a gate's diff.
     */
    workspaceView: (ws: string, path: string, sha?: string, project?: string) => {
      const q = new URLSearchParams({ path });
      if (sha !== undefined) q.set("sha", sha);
      return call<{ diff: WebDiff }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/view?${q}`,
      ).then((r) => r.diff);
    },
    /** The files the work changed since the fork, committed or not. */
    workspaceChanges: (ws: string, project?: string) =>
      call<{ changes: ChangesData }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/changes`,
      ).then((r) => r.changes),
    /** A page of the branch's log, newest first. */
    workspaceLog: (ws: string, skip: number, limit: number, project?: string) =>
      call<{ log: LogPage }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/log?skip=${skip}&limit=${limit}`,
      ).then((r) => r.log),
    /** A commit: its message and the files it changed. */
    workspaceCommit: (ws: string, sha: string, project?: string) =>
      call<{ commit: CommitDetail }>(
        "GET",
        `${projectApi(project)}/workspaces/${encodeURIComponent(ws)}/commits/${encodeURIComponent(sha)}`,
      ).then((r) => r.commit),
    /** The sessions started by hand in the open project, or in `project`: the live ones and the last twenty that ended. */
    workers: (project?: string) =>
      call<{ workers: WorkerView[] }>("GET", workersApi(project)).then((r) => r.workers),
    worker: (wid: string, project?: string) =>
      call<{ worker: WorkerView }>("GET", worker(wid, project)).then((r) => r.worker),
    /** The skills of the project for a role (`docs/skills.md`): the `/` menu of a worker session, the Skills screen. */
    projectSkills: (role?: "worker" | "manager", project?: string) =>
      call<SkillsAnswer & { ok: true }>(
        "GET",
        `${projectApi(project)}/skills${role === undefined ? "" : `?role=${role}`}`,
      ),
    /** A person accepts the committed version of a project's skill (`version`: the one they read). */
    /** A project's or the node's skill as the form edits it. */
    editableSkill: (scope: "project" | "node", name: string, project?: string) =>
      call<{ skill: SkillEditView }>(
        "GET",
        `${projectApi(project)}/skills/edit?scope=${scope}&name=${encodeURIComponent(name)}`,
      ).then((r) => r.skill),
    /** Writes a skill the person wrote or changed; the answer says where it went. */
    saveSkill: (body: SkillSaveBody, project?: string) =>
      call<{ ref: string; commit?: string }>("POST", `${projectApi(project)}/skills/save`, body),
    acceptCommittedSkill: (name: string, version: string, project?: string) =>
      call<{ ref: string; hash: string }>("POST", `${projectApi(project)}/skills/accept`, {
        name,
        version,
      }),
    /** The engines a session can be started with (`worker: sdk` in the working copy), and which of them ask first. */
    workerEngines: (project?: string) =>
      call<{ engines: WorkerEngine[] }>("GET", `${projectApi(project)}/engines`).then(
        (r) => r.engines,
      ),
    /**
     * Starts a session. The answer is the session, or `step: "confirm"` with the settings to be confirmed: ask again
     * with the same body and the `flow` it gave.
     */
    startWorker: (body: StartWorkerBody, project?: string) =>
      call<{ ok: true } & StartWorkerAnswer>("POST", workersApi(project), body),
    /** The session's events: `agent` (its view), unnamed messages (one `SessionEvent` each) and `end`. */
    workerEvents: (wid: string, handlers: EventHandlers, native = false, project?: string) =>
      events(`${worker(wid, project)}/events${native ? "?native=1" : ""}`, handlers),
    workerSend: (wid: string, text: string, project?: string, attachments: string[] = []) =>
      call<{ ok: true }>("POST", `${worker(wid, project)}/send`, {
        text,
        ...(attachments.length === 0 ? {} : { attachments }),
      }),
    workerAttach: (
      wid: string,
      file: Blob,
      name: string,
      opts: UploadOptions = {},
      project?: string,
    ) => upload(`${worker(wid, project)}/attachments`, file, name, opts),
    workerAttachments: (wid: string, project?: string) =>
      call<{ attachments: ChatFileView[] }>("GET", `${worker(wid, project)}/attachments`).then(
        (r) => r.attachments,
      ),
    workerAttachmentRemove: (wid: string, att: string, project?: string) =>
      call<{ ok: true }>(
        "DELETE",
        `${worker(wid, project)}/attachments/${encodeURIComponent(att)}`,
      ),
    /** A file the session was given, while the node keeps it (7 days after it was sent). */
    workerAttachmentContent: (wid: string, att: string, project?: string) =>
      chatFile(`${worker(wid, project)}/attachments/${encodeURIComponent(att)}/content`),
    /** The model of the session from its next turn on; one that sleeps takes it when it is continued. */
    workerModel: (wid: string, model: string, project?: string) =>
      call<{ ok: true }>("POST", `${worker(wid, project)}/model`, { model }),
    workerInterrupt: (wid: string, project?: string) =>
      call<{ ok: true }>("POST", `${worker(wid, project)}/interrupt`, {}),
    workerStop: (wid: string, project?: string) =>
      call<{ ok: true }>("POST", `${worker(wid, project)}/stop`, {}),
    /** What the node makes of the person's answer to a question a step asks (TASK-F8Y4); nothing is written yet. */
    checkAnswer: (id: string, answer: QuestionAnswerInput, project?: string) =>
      call<{ flow: number; result: AnswerCheck }>(
        "POST",
        `${run(id, project)}/answers/check`,
        answer,
      ),
    /** Sends the answer that `checkAnswer` checked under `flow`. */
    answer: (id: string, flow: number, project?: string) =>
      call<{ outcome: DecisionOutcome }>("POST", `${run(id, project)}/answers`, { flow }).then(
        (r) => r.outcome,
      ),
    decide: (id: string, flow: number, project?: string, via?: string, head?: string) =>
      call<{ outcome: DecisionOutcome }>("POST", `${run(id, project)}/decisions`, {
        flow,
        ...(via === undefined ? {} : { via }),
        ...(head === undefined ? {} : { head }),
      }).then((r) => r.outcome),
  };
}

export type NodeClient = ReturnType<typeof createNodeClient>;

/** The address of a plugin of a project. */
const pluginPath = (id: string, plugin: string) =>
  `/v1/projects/${encodeURIComponent(id)}/plugins/${encodeURIComponent(plugin)}`;
