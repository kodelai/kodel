/**
 * The runtime of a plugin (part 3 of the plugin api): the private protocol between the node and a plugin process, its limits and
 * the error form. Pure shapes and helpers; the process (`@kodel-ai/local`, `plugins/process.ts`) and the host script
 * (`packages/cli/src/plugin-host.ts`) speak it.
 *
 * - `initialize` carries `{ protocol, api, kodel, role, limits, options, project, … }`; the answer names the
 *   protocol the host speaks.
 * - Every call of the node carries a call id the node issued (`c_<uuid>`) and bound to the plugin, the project and,
 *   inside a run, the run and its attempt; a host method the plugin calls names that id, and an id that is not live (its
 *   call ended, or it never was) is refused. The run comes from the binding, never from the plugin's arguments.
 * - Errors both ways: a JSON-RPC error whose `data` is `{ code, details?, retryable? }`.
 */
import { ERROR_CODES } from "../errors";
import type { Caller, ProcessRole } from "./roles";

/** The version of the private protocol between the node and a plugin process; the plugin's author never sees it. */
export const PLUGIN_PROTOCOL = 2;

/** The limits a node keeps for a plugin process; given to the plugin as `host.limits` (they only ever grow). */
export const PLUGIN_RUNTIME_LIMITS = {
  /** Calls of the node to one process at once; more wait their turn. */
  concurrentCalls: 8,
  /** `fetch` requests of one process at once; one more is `PLUGIN_RATE_LIMITED`. */
  concurrentFetch: 8,
  /** `ctx.run.exec` of one process at once (part 6). */
  concurrentExec: 2,
  /** The heap of a plugin process, in MB (`--max-old-space-size`). */
  memoryMb: 512,
  /** `host.storageDir`, in bytes: past it the node empties it before the next start (it is a cache). */
  storageBytes: 1024 * 1024 * 1024,
  /** The plugin's log, in bytes, before it is rotated. */
  logBytes: 10 * 1024 * 1024,
  /** `setup(host)`, in ms. */
  setupMs: 30_000,
  /** A process with no call this long is stopped; the next call starts it again. */
  idleMs: 10 * 60_000,
  /** A tool's deadline when the manifest gives none, and the most it may give. */
  toolMs: 60_000,
  toolMaxMs: 600_000,
  /** Request and response bodies of `fetch` (the response after it is decompressed). */
  fetchBytes: 10 * 1024 * 1024,
} as const;

export type PluginRuntimeLimits = typeof PLUGIN_RUNTIME_LIMITS;

/**
 * The limits of a plugin's sidecar (`sidecar` in the manifest), the process beside an agent's session: it lives as long
 * as the session, so it has no idle stop, and its start and its stop have deadlines of their own.
 */
export const SIDECAR_LIMITS = {
  /** The cold start (`setup`), apart from the deadline of the call that started it, in s. */
  start_s: 60,
  /** How long `onStop` and `onStepEnd` may take before the process group is killed, in s. */
  stop_s: 10,
  /** `onStepStart`, in s. */
  step_start_s: 30,
  /** One frame of the screen, in bytes (stage 3). */
  frame_bytes: 512 * 1024,
  /** Frames sent and not acknowledged yet (stage 3). */
  frames_in_flight: 2,
  /** One saved sign-in, in bytes (stage 7). */
  login_bytes: 1024 * 1024,
} as const;

export type SidecarRuntimeLimits = typeof SIDECAR_LIMITS;

/** The host methods of the protocol (plugin → node). Others are answered `methodNotFound`. */
export const RUNTIME_HOST_METHODS = [
  "host.fetch",
  "host.blob.put",
  "host.blob.get",
  "host.permissions.check",
  "host.auth.status",
  "host.auth.token",
  "host.tools.changed",
] as const;

/** The prefix of the methods of a run's working copy (part 6): `host.run.read`, `host.run.exec`, … */
export const RUN_HOST_PREFIX = "host.run.";

/** A repository of the project, as `ctx.project.repos` lists it. */
export interface ProjectRepoV2 {
  name: string;
  remotes: string[];
}

/** The project of a process, as `initialize` gives it and `ctx.project` shows it. */
export interface ProjectWire {
  id: string;
  repos: ProjectRepoV2[];
}

/** The run of a call (part 6 fills it): `ctx.run` exists only when the call's ctx has it. */
export interface RunWire {
  id: string;
  /** False: the call may not act on the working copy (a finished run, a view on a step that does not list the plugin). */
  workspace?: false;
  attempt: number;
  round?: number;
  task?: string;
  repos: { name: string; branch: string; base: string; head: string; remote?: string }[];
  /** The step of the call, when it is a step of this plugin's own kind: its settings as the pipeline gives them. */
  step?: { slug: string; kind: string; settings: Record<string, unknown> };
}

/** The per-call part of `ctx` on the wire; the options and the project are the process's. */
export interface CallCtxWire {
  run?: RunWire;
  /** The names the agent of the call sees the plugin's own tools by (`ctx.tool(name)`), by the tool's name. */
  tools?: Record<string, string>;
  /** The call asks for the review summary of a pull request as well (`CallOptions.reviews`, `code.getPr`). */
  reviews?: true;
  /** Who made the call (`ctx.caller`); the role's own caller when absent. */
  caller?: Caller;
  /**
   * What the call's step sets for this plugin (`plugins.<id>` of the pipeline), checked against its `step_options` with
   * their defaults filled in (`ctx.step.options`). Absent: the call is made on no step.
   */
  step_options?: Record<string, unknown>;
  /** The agent's session the call is made for (`ctx.session`): a workspace's sidecar serves several. */
  agent_session?: string;
  /** This plugin's facts of the step, as the call begins (`ctx.facts`). */
  facts?: Record<string, unknown>;
  /** A check's memory between its asks (`ctx.check`). */
  check?: {
    started_at: string;
    waited_s: number;
    poll: number;
    previous_facts?: Record<string, unknown>;
  };
}

export interface InitializeParams {
  protocol: number;
  api: number;
  kodel: string;
  /** The role of the process (`host.role`). */
  role: ProcessRole;
  /** A sidecar gets the limits of a sidecar besides. */
  limits: PluginRuntimeLimits | (PluginRuntimeLimits & SidecarRuntimeLimits);
  options: Record<string, unknown>;
  surfaces: string[];
  serve?: string[];
  tools?: string[];
  /** The checks and steps the manifest declares that this process must handle (`host.checks.handle`, `steps.define`). */
  checks?: string[];
  steps?: string[];
  /** Of `steps`, those this kodel turned off (an open enumeration it does not know): defining them is optional. */
  steps_off?: string[];
  project: ProjectWire;
  prefix?: string;
  /** A sidecar's `host.place`: where it works. */
  place?: SidecarPlaceWire;
  /** A sidecar with the permission `screen`: it gets `host.screen`. */
  screen?: true;
}

/** Where a sidecar works (`host.place`). */
export interface SidecarPlaceWire {
  agentSession: string;
  workspaceDir: string;
  tmpDir: string;
  outputDir: string;
  installDir: string;
  proxy: { http: string; https: string } | null;
  pluginDir: string;
  /** `workspace`: one sidecar for the workspace, shared by its sessions (`sidecar.scope`); a session's own when absent. */
  scope?: "workspace";
}

/** A request of the plugin's `fetch`, as the host script sends it. */
export interface HostFetchRequest {
  call: string;
  url: string;
  method: string;
  headers: [string, string][];
  /** The body, base64, when it fits in one line; else the blob it was put in. */
  body?: string;
  body_blob?: string;
  /** `init.auth`: the name of a sign-in whose header the node sets (part 2). */
  auth?: string;
  redirect: "follow" | "manual" | "error";
}

export interface HostFetchResponse {
  status: number;
  status_text: string;
  headers: [string, string][];
  url: string;
  redirected: boolean;
  size: number;
  body?: string;
  body_blob?: string;
}

/** The error form on the wire, both ways. */
export interface PluginErrorWire {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

/** An author's own code: capitals, digits and `_`, not `PLUGIN_` (Kodel's). */
export const PLUGIN_OWN_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const KODEL_PLUGIN_CODES = ERROR_CODES.filter((c) => c.startsWith("PLUGIN_"));

/**
 * The code of an error a plugin threw, as the node keeps it: its own code (`SPACE_NOT_FOUND`), a Kodel code it was
 * given and passes on (`PLUGIN_NETWORK_DENIED`), or `PLUGIN_FAILED` for anything else (a plain `Error`, a code that
 * claims a `PLUGIN_` code Kodel does not have, a code not in the form).
 */
export function pluginErrorCode(code: unknown): string {
  if (typeof code !== "string") return "PLUGIN_FAILED";
  if (code.startsWith("PLUGIN_"))
    return (KODEL_PLUGIN_CODES as readonly string[]).includes(code) ? code : "PLUGIN_FAILED";
  return PLUGIN_OWN_CODE.test(code) ? code : "PLUGIN_FAILED";
}

/** A node-issued call id: never guessed, never reused. */
export const CALL_ID = /^c_[0-9a-f-]{36}$/;
