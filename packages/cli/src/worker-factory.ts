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
import {
  KodelError,
  redactText,
  resolveToolSet,
  servedToolName,
  toolSourceKindOf,
} from "@kodel-ai/pipeline-core";
import { limitInFeed, type ServeWorkerView } from "@kodel-ai/pipeline-core/serve";
import { pipesAdapter } from "./agent-commands";
import { terminalSizeOf } from "./attach-client";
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
      // Skills too: the local host's runs give them, and an issued one is read with `pipeline_skill_read`.
      ...toolsFor({
        taskLink: opened?.runLink !== undefined,
        attachments: true,
        skills: true,
        code: true,
      }),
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
    ...(status.build === undefined ? {} : { build: status.build }),
  };
}

/** How long after an agent's end its feed may still be written: a read that finds no limit sooner is made again. */
export const LIMIT_SETTLE_MS = 15_000;
/** How long a feed that cannot be read keeps an end uncounted; after that the end is one with no limit. */
export const LIMIT_UNREAD_MS = 2 * 60_000;

export interface ServeLauncherOptions {
  /** The project's own redaction, applied over the built-in rules to every line kept of an agent's feed. */
  redact?: (text: string) => string;
  now?: () => number;
}

/**
 * The daemon's port over the CLI's launcher: the same calls, and nothing that reads logs, types into a
 * session or stops the worker of a run that goes on (`finish` ends the session of a run that is over).
 */
export function serveLauncherOf(
  launcher: WorkerLauncher,
  options: ServeLauncherOptions = {},
): ServeLauncherPort {
  const now = options.now ?? Date.now;
  const redact = (text: string) => (options.redact ?? ((t: string) => t))(redactText(text));
  // What the feed of an ended record says of an engine's limit (TASK-NBWQ), kept once the feed is no longer written.
  const limits = new Map<string, ServeWorkerView["limit"] | null>();
  const limitOfRecord = async (
    runId: string,
    status: WorkerStatus,
  ): Promise<Pick<ServeWorkerView, "limit" | "limitUnread">> => {
    const ended = status.state === "lost" || status.state === "killed" || status.state === "exited";
    if (!ended || status.stopped === true || launcher.feed === undefined) return {};
    const kept = limits.get(status.id);
    if (kept !== undefined) return kept === null ? {} : { limit: kept };
    const endedAt = status.since ?? status.started;
    let found: ServeWorkerView["limit"] | undefined;
    try {
      // Read by the kind of each event: a line an agent prints is a message, never the engine's error.
      const events = await launcher.feed(runId, status.id);
      found = events === undefined ? undefined : limitInFeed(events, endedAt);
    } catch {
      // Not known in this cycle: the end is not counted as a death while the feed may yet be read.
      return now() - endedAt < LIMIT_UNREAD_MS ? { limitUnread: true } : {};
    }
    // The holder may still be writing the last events of a record that has just ended.
    if (found === undefined && now() - endedAt < LIMIT_SETTLE_MS) return { limitUnread: true };
    if (limits.size > 500) limits.clear();
    const limit = found === undefined ? undefined : { ...found, line: redact(found.line) };
    limits.set(status.id, limit ?? null);
    return limit === undefined ? {} : { limit };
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
        out.set(runId, { ...serveWorkerOf(status), ...(await limitOfRecord(runId, status)) });
      }
      return out;
    },
  };
}

/**
 * The tools of plugins and connectors a project's agents may be served (`<plugin>__<tool>`, `mcp_<id>__<tool>`):
 * approved and granted now. What one session is served is narrower (its steps' `tools`); this is the allow list.
 */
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
    // A plugin of dynamic tools (part 8) is named whole: its tools change while the session goes.
    if (c.facts.dynamic === true) {
      names.push(servedToolName("plugin", c.id, "*"));
      continue;
    }
    for (const t of await place.source.tools(c.id, place.scope, o))
      names.push(servedToolName(toolSourceKindOf(c.transport), c.id, t.name));
  }
  return names;
}
