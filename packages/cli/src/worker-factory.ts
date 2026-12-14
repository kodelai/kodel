/**
 * The one place the CLI builds the launcher of background workers (TASK-9PNS, TASK-G8KM T-44): `tui`
 * and `serve` both start their agents through what `openWorkerLauncher` returns, so a worker started
 * by the daemon is the same process, with the same lists and the same server, as one started with `s`.
 */
import { randomUUID } from "node:crypto";
import {
  committedRuleEngines,
  enginesAgainstHead,
  loadMcpRoles,
  openTaskService,
  resolveBase,
  type ServeLauncherPort,
  sandboxSettingsOf,
  type UnattendedEngines,
  unattendedEngines,
} from "@kodel-ai/local";
import { connectorToolName, KodelError, redactText, resolveToolSet } from "@kodel-ai/pipeline-core";
import { limitOf, type ServeWorkerView } from "@kodel-ai/pipeline-core/serve";
import { pipesAdapter } from "./agent-commands";
import { lastErrorLine } from "./agent-exited";
import { terminalSizeOf } from "./attach-client";
import { plain } from "./plain";
import type { RestartInput, WorkerLauncher, WorkerStatus } from "./worker-launcher";

export interface WorkerLauncherInput {
  root: string;
  /** The store root (`<root>/.kodel`): the tracker is opened from it for the names of the served tools. */
  dataDir: string;
  environment: Record<string, string | undefined>;
  /** This process, so the children and the worker's server are this very build. */
  self: { exec: string; args: string[] };
  platform?: string;
  /**
   * The `engines` block for the starts of this launcher, in place of the committed one: `kodel agent
   * start` gives the block a person was shown and accepted at their terminal.
   */
  engines?: () => Promise<UnattendedEngines>;
}

/**
 * The tools the worker's own server (`kodel mcp --role worker`) serves, which are what the worker may
 * call: worked out the way that server does it, from the config as it is now. A tracker that cannot be
 * opened only drops the task tools, as in the server; an `mcp` block that cannot be used throws
 * (`CONFIG_INVALID`), as the server would not start.
 */
export async function workerServedTools(dataDir: string): Promise<string[]> {
  const { buildTaskTools, HISTORY_TOOLS, MANAGER_TOOLS, toolsFor } = await import(
    "@kodel-ai/pipeline-core/mcp"
  );
  const overrides = await loadMcpRoles(dataDir);
  const opened = await openTaskService({ storeRoot: dataDir }).catch(() => undefined);
  const resolved = resolveToolSet({
    role: "worker",
    overrides,
    available: [
      // Attachments included, as the local host keeps them: a worker that could not call their tools
      // could never satisfy an `attachment` check.
      ...toolsFor({ taskLink: opened?.runLink !== undefined, attachments: true, code: true }),
      ...HISTORY_TOOLS,
      ...MANAGER_TOOLS,
      ...(opened === undefined
        ? []
        : buildTaskTools(
            opened.service.capabilities,
            undefined,
            opened.service.sources.map((source) => source.name),
          )),
    ],
  });
  if (resolved.refused !== undefined) throw new KodelError("CONFIG_INVALID", resolved.refused);
  return resolved.names;
}

export async function openWorkerLauncher(input: WorkerLauncherInput): Promise<WorkerLauncher> {
  const { createSessionWorkerLauncher, execChild, findOnPath } = await import(
    "./worker-launcher-session"
  );
  const { root, environment, self } = input;
  // Asked again at every start and resume: the list is what the config says at that moment.
  const servedTools = () => workerServedTools(input.dataDir);
  return createSessionWorkerLauncher({
    adapter: pipesAdapter({ root, environment, launcher: self, rules: [] }),
    self,
    root,
    stateBase: resolveBase(environment),
    environment,
    rules: [],
    servedTools,
    connectorTools: () => projectConnectorTools(root, environment),
    which: (name) => findOnPath(name, environment),
    exec: execChild,
    platform: input.platform ?? process.platform,
    clock: Date.now,
    uuid: () => randomUUID(),
    // Nobody watches these starts: the block is used only as `HEAD` of the checkout holds it.
    engines:
      input.engines ??
      (async () => unattendedEngines(await enginesAgainstHead({ root, storeRoot: input.dataDir }))),
    // The engine a `serve.start` rule names is held to the commit as well (only the engine: R-4).
    ruleEngines: () => committedRuleEngines({ root, storeRoot: input.dataDir }),
    terminalSize: () => terminalSizeOf(process.stdout),
    // Read at every start: a person who changes the registry's sandbox changes the next agent's (TASK-M4CA).
    sandbox: () => sandboxSettingsOf(resolveBase(environment), environment),
  });
}

/** What the daemon reads of a worker: the record as the screen knows it, with its last output and whether a person stopped it. */
export function serveWorkerOf(status: WorkerStatus): ServeWorkerView {
  return {
    id: status.id,
    name: status.name,
    state: status.state,
    label: status.label,
    started: status.started,
    ...(status.since === undefined ? {} : { since: status.since }),
    ...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
    ...(status.sessionId === undefined ? {} : { sessionId: status.sessionId }),
    resumed: [...status.resumed],
    resumes: status.resumes,
    ...(status.decisionSeq === undefined ? {} : { decisionSeq: status.decisionSeq }),
    ...(status.lastOutputAt === undefined ? {} : { lastOutputAt: status.lastOutputAt }),
    ...(status.stopped === true ? { stopped: true } : {}),
    ...(status.childAlive === true ? { childAlive: true } : {}),
    // The rule's `terminal` is "stays alive at a wait": a terminal of its own, or an sdk session.
    ...(status.staysAtWait === true || status.terminal === true ? { terminal: true } : {}),
    // A person attaches only to a terminal of its own; an sdk or print worker is read in its logs.
    ...(status.state === "unknown" ? {} : { look: status.terminal === true ? "attach" : "logs" }),
    ...(status.endedBy === undefined ? {} : { endedBy: status.endedBy }),
    ...(status.idleWrites === true ? { idleWrites: true } : {}),
    ...(status.groupUnread === true ? { groupUnread: true } : {}),
  };
}

/**
 * The daemon's port over the CLI's launcher: the same calls, and nothing that reads logs, types into a
 * session or stops the worker of a run that goes on (`finish` ends the session of a run that is over).
 */
export function serveLauncherOf(launcher: WorkerLauncher): ServeLauncherPort {
  // What the log of an ended record says of an engine's limit, read once per record (TASK-NBWQ).
  const limits = new Map<string, ServeWorkerView["limit"] | null>();
  const limitOfRecord = async (runId: string, status: WorkerStatus) => {
    const ended = status.state === "lost" || status.state === "killed" || status.state === "exited";
    if (!ended || status.stopped === true) return undefined;
    const kept = limits.get(status.id);
    if (kept !== undefined) return kept ?? undefined;
    let found: ServeWorkerView["limit"] | undefined;
    try {
      found = limitInLog(
        redactText(await launcher.logs(runId, LIMIT_TAIL_BYTES)),
        status.since ?? status.started,
      );
    } catch {
      // A log that cannot be read says nothing; it is read again at the next cycle.
      return undefined;
    }
    if (limits.size > 500) limits.clear();
    limits.set(status.id, found ?? null);
    return found;
  };
  return {
    preflight: (input) => launcher.preflight(input),
    start: (input) => launcher.start(input),
    resume: (input) => launcher.resume(input),
    finish: (runId) => launcher.finish(runId),
    ...(launcher.restart === undefined
      ? {}
      : {
          restart: (input: RestartInput) =>
            (launcher.restart as NonNullable<WorkerLauncher["restart"]>)(input),
        }),
    async statuses(runIds) {
      const out = new Map<string, ServeWorkerView>();
      for (const [runId, status] of await launcher.statuses(runIds)) {
        const limit = await limitOfRecord(runId, status);
        out.set(runId, { ...serveWorkerOf(status), ...(limit === undefined ? {} : { limit }) });
      }
      return out;
    },
  };
}

/** How much of the end of an ended agent's log is read for an engine's limit. */
const LIMIT_TAIL_BYTES = 16_384;

/** The engine's limit in the end of an agent's log: its last error line, or the last of its last lines that says one. */
export function limitInLog(text: string, endedAt: number): ServeWorkerView["limit"] | undefined {
  const error = lastErrorLine(text);
  const fromError = error === undefined ? undefined : limitOf(error, endedAt);
  if (fromError !== undefined) return fromError;
  const lines = text
    .split("\n")
    .map((l) => plain(l).replace(/\s+/g, " ").trim())
    .filter((l) => l !== "")
    .slice(-30);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    const found = limitOf(line.length > 200 ? `${line.slice(0, 199)}…` : line, endedAt);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The connectors' tools a project's agents may be served (`<connector>__<tool>`): approved and granted now. */
export async function projectConnectorTools(
  root: string,
  environment: Record<string, string | undefined>,
): Promise<string[]> {
  const { connectorPlace } = await import("@kodel-ai/local");
  const place = await connectorPlace(root, environment);
  const o = { signal: AbortSignal.timeout(30_000) };
  const names: string[] = [];
  for (const c of await place.source.list(place.scope, o)) {
    if (c.facts.grant === undefined) continue;
    for (const t of await place.source.tools(c.id, place.scope, o))
      names.push(connectorToolName(c.id, t.name));
  }
  return names;
}
