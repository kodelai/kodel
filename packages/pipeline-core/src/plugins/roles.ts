/**
 * The processes of a plugin, one per role, and what a call made in each may do (docs/plans/plugin_api_changes.md,
 * section 2). The code of a plugin is one; the host decides the role of each process it starts and binds every call
 * it issues to that role (`CallBinding` of the node). Pure: the table the node enforces.
 *
 * | role | serves | runs where | run read | run write, exec, push | read only |
 * | `steps` | checks, hooks of a step | the run's host | yes | yes | no |
 * | `tools` | an agent's tools | the agent's `kodel mcp` | yes | yes | no |
 * | `views` | `callTool` of frames, `refresh` | the node | on a step that lists the plugin | no | yes |
 * | `sidecar` | tools that run beside the agent | beside the agent | as the agent | no | no |
 *
 * The tracker and the code host keep processes of their own (`tasks`, `code`), as before.
 */
import type { RunMethod } from "./run-access";

export const PROCESS_ROLES = ["steps", "tools", "views", "sidecar", "tasks", "code"] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];

/** Who made a call (`ctx.caller`). */
export const CALLERS = ["agent", "engine", "view", "refresh"] as const;
export type Caller = (typeof CALLERS)[number];

/** The methods of the working copy that change something: never in a read-only call. */
export const RUN_WRITE_METHODS: readonly RunMethod[] = [
  "host.run.write",
  "host.run.apply",
  "host.run.exec",
  "host.run.push",
  "host.run.fetchBase",
];

/** What a call of a role may do with a run (the node checks it in its host methods). */
export interface RoleRights {
  /** The working copy may be read (`read`, `files`, `diff`, `head`). */
  runRead: boolean;
  /** The working copy may be changed, commands run in it and its branch pushed. */
  runWrite: boolean;
  /** The call is bound read only: a write of the working copy is refused, a write outside is marked (`effects`). */
  readOnly: boolean;
}

const RIGHTS: Record<ProcessRole, RoleRights> = {
  steps: { runRead: true, runWrite: true, readOnly: false },
  tools: { runRead: true, runWrite: true, readOnly: false },
  views: { runRead: true, runWrite: false, readOnly: true },
  // The sidecar reads the working copy as the agent does, from its own place: never through the node.
  sidecar: { runRead: false, runWrite: false, readOnly: false },
  tasks: { runRead: false, runWrite: false, readOnly: false },
  code: { runRead: false, runWrite: false, readOnly: false },
};

export const roleRights = (role: ProcessRole): RoleRights => RIGHTS[role];

/** Whether a host method of the working copy is allowed to a call of a role. */
export function runMethodAllowed(role: ProcessRole, method: string): boolean {
  const rights = RIGHTS[role];
  if ((RUN_WRITE_METHODS as readonly string[]).includes(method)) return rights.runWrite;
  return rights.runRead;
}

/** The caller of a call a role serves: the agent's tools, the engine's checks and hooks, a view or `refresh`. */
export function defaultCaller(role: ProcessRole): Caller {
  return role === "steps" ? "engine" : role === "views" ? "view" : "agent";
}
