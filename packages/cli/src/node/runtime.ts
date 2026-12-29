/**
 * The set of objects the node keeps for one registered project (TASK-JEGN): the page's API and its
 * MCP servers (`projectWeb` in `cli.ts`, as `kodel web` built them), the inbox the page lists, and the
 * serve cycle (`createServeDaemon`, as `kodel serve` ran it). Built again when the project's config
 * changes; the old one takes no new call and finishes the ones in hand.
 */
import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import {
  createCheckoutSyncer,
  createHostDriver,
  createManagerReads,
  createRunGatherer,
  createServeDaemon,
  ensureProjectIdentity,
  fileDriveMemory,
  fileQueuePort,
  holdTurnedDownTask,
  type LocalPipelineHost,
  liveUsersAmong,
  MERGE_WATCH_MS,
  newMergeWatchMemory,
  type PacedServeTasks,
  type ProjectRoot,
  pacedServeTasks,
  projectHome,
  projectRemote,
  pullRequestReader,
  readAgentLimits,
  readProjectSettings,
  realPath,
  resolveBase,
  type ServeDispatchPort,
  type ServeRecordHandle,
  type ServeSlotsPort,
  type ServeTasksPort,
  type StoragePlace,
  serveTasksOf,
  settleMergedRuns,
  sweepWorkspaces,
  syncCheckout as syncCheckoutOf,
  type WorkspaceOccupant,
} from "@kodel-ai/local";
import type { HostQueue, InboxItem, SessionListEntry } from "@kodel-ai/pipeline-core";
import { DEFAULT_RUN_AGENTS, type RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";
import { servePlaces } from "@kodel-ai/pipeline-core/serve";
import { BUILD_TEXT } from "../build-info";
import { liveHandSessions } from "../host-limits";
import { handSessionOccupants } from "../manager-workspaces";
import { openMonitorSource } from "../monitor-command";
import { askedStarts } from "../start-asks";
import type { WorkHandle } from "../tui/decide";
import type { WebApi } from "../web/handler";
import type { NodeWebProject } from "../web/node-web";
import { serveLauncherOf } from "../worker-factory";
import type { WorkerLauncher } from "../worker-launcher";
import type { ProjectRuntime } from "./daemon";
import { sharedTaskService } from "./shared-tasks";

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** What the node needs of a project's scope (`scopeOf` in `cli.ts`). */
export interface RuntimeScope {
  project(): Promise<ProjectRoot>;
  host(): Promise<LocalPipelineHost>;
  storagePlace(): Promise<StoragePlace>;
  openWorkerLauncher(): Promise<WorkerLauncher>;
  /** The project's session records (`kodel agent ls`): its sessions started by hand hold places. */
  sessionAdapter?(): Promise<{ list(): Promise<SessionListEntry[]> }>;
}

export interface BuiltWeb {
  api: WebApi;
  work: WorkHandle;
  redact: (text: string) => string;
  /** What the node kept of the project's tasks for its windows goes (GH-181). */
  dropTasks?: (key?: string) => void;
}

export interface OpenRuntimeInput<S extends RuntimeScope> {
  entry: RegistryEntry;
  scope: S;
  /** Builds the page's API of the project (`projectWeb`). */
  web(scope: S): Promise<BuiltWeb>;
  platform: NodeJS.Platform;
  environment: Record<string, string | undefined>;
  /** The node's state base: where the project's settings, and the uuid in them, are kept. */
  base: string;
  launcher: { exec: string; args: string[] };
  version: string;
  log(line: string): void;
  /** The pages' view of the projects: the runtime puts its part in, and takes it out when it closes. */
  webs: Map<string, NodeWebProject>;
  /** The host's queue of the node's executor; absent: the project counts its places alone. */
  queue?: HostQueue;
  /** The node's Dispatcher for this project (TASK-NBWQ); absent: Autostart takes the Backlog's order. */
  dispatch?: ServeDispatchPort;
}

/** Every string of a value through the project's redaction: what leaves the process is redacted. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)]),
    ) as T;
  }
  return value;
}

/**
 * The shared list names projects side by side: a command of one is spelled with its `--root`, so it is
 * run against that project from any folder (TC-7).
 */
export function withRoot(item: InboxItem, root: string): InboxItem {
  const { command } = item;
  if (command === undefined || !command.startsWith("kodel ") || command.includes("--root ")) {
    return item;
  }
  const quoted = /^[\w./-]+$/.test(root) ? root : `'${root.replaceAll("'", "'\\''")}'`;
  return { ...item, command: `kodel --root ${quoted} ${command.slice("kodel ".length)}` };
}

export async function openProjectRuntime<S extends RuntimeScope>(
  input: OpenRuntimeInput<S>,
): Promise<ProjectRuntime> {
  const { entry, scope } = input;
  const built = await input.web(scope);
  const host = await scope.host();
  const { root, dataDir } = await scope.project();
  // The settings and the registry name one project: a uuid that differs is a registry written by hand, or
  // settings that were replaced; the project is not opened until a person sets it right.
  const identity = await ensureProjectIdentity(root, {
    ...input.environment,
    KODEL_STATE_DIR: input.base,
  });
  if (identity.uuid !== entry.uuid) {
    throw new Error(
      `the project's settings name it ${identity.uuid}, the registry ${entry.uuid}; remove it and add it again (kodel project rm, kodel project add)`,
    );
  }
  const place = await scope.storagePlace().catch(() => undefined);
  const launcher = input.platform === "win32" ? undefined : await scope.openWorkerLauncher();
  let tasks: ServeTasksPort | undefined;
  /** The serve cycle's own reads of the tasks: a remote tracker is read at most every 30 s (`pacedServeTasks`). */
  let paced: PacedServeTasks | undefined;
  // One service for the build: the page's routes, the serve loop and the inbox share its adapters and what they keep.
  const openTasks = () =>
    sharedTaskService(scope, {
      storeRoot: dataDir,
      root,
      env: { ...input.environment, KODEL_STATE_DIR: input.base },
    });
  try {
    const opened = await openTasks();
    tasks = serveTasksOf(opened.service);
    const remote = opened.service.sourceInfo().some((source) => source.kind !== "local");
    paced = pacedServeTasks(tasks, { now: Date.now, remote: () => remote });
  } catch (error) {
    input.log(
      `the tracker cannot be opened (${error instanceof Error ? error.message : String(error)}); no task is started`,
    );
  }
  // The inbox of the page is the manager's (TASK-VAKC): one reckoning, so the page, `manager_inbox`
  // and `kodel monitor` list the same things.
  const reads = createManagerReads({
    host,
    ...(tasks === undefined ? {} : { tasks }),
    ...(place === undefined
      ? {}
      : {
          source: () =>
            openMonitorSource({
              host,
              root,
              dataDir,
              place,
              environment: input.environment,
              launcher: input.launcher,
              nodeBuild: BUILD_TEXT,
              openTasks,
            }),
        }),
  });
  const project: NodeWebProject = {
    id: entry.id,
    api: built.api,
    redact: built.redact,
    // A task written through the node (its pages, its MCP) is read by the next inbox, window and serve cycle.
    tasksChanged: () => {
      reads.tasksChanged?.();
      built.dropTasks?.();
      paced?.drop();
    },
    inbox: async (): Promise<InboxItem[]> => {
      const data = await reads.inbox?.();
      return redactDeep(
        (data?.items ?? []).map((item) => withRoot(item, root)),
        built.redact,
      );
    },
  };
  input.webs.set(entry.id, project);
  const sessions = async (): Promise<number> => {
    if (scope.sessionAdapter === undefined) return 0;
    return liveHandSessions(await (await scope.sessionAdapter()).list().catch(() => []));
  };
  const queue = input.queue;
  /** One reader of the runs for the reports, so an ended run is read once. */
  let reports: ReturnType<typeof createRunGatherer> | undefined;
  // The host's drive of the runs whose agents it gives one step at a time (decision V13).
  const turn = launcher?.turn;
  const driver =
    launcher === undefined || turn === undefined
      ? undefined
      : createHostDriver({
          host,
          executor: {
            statuses: (runIds) => launcher.statuses(runIds),
            turn: (target) => turn(target.runId, target.text),
            finish: (runId) => launcher.finish(runId),
          },
          log: input.log,
          // In the project's folder under this node's own state base: a node that restarts gives no turn twice.
          memory: (() => {
            const file = async () =>
              fileDriveMemory(
                join(
                  (await projectHome(root, { ...input.environment, KODEL_STATE_DIR: input.base }))
                    .folder,
                  "drive.json",
                ),
              );
            return {
              load: async () => (await file()).load(),
              save: async (given) => (await file()).save(given),
            };
          })(),
        });
  // The project's limits at the host and its share of the executor's places, through the node's queue.
  const slots: ServeSlotsPort | undefined =
    queue === undefined
      ? undefined
      : {
          async limits() {
            const read = await readAgentLimits(root, input.environment);
            if (read.problem !== undefined) {
              throw new Error(`the project's settings at the host cannot be read: ${read.problem}`);
            }
            return read.limits;
          },
          sessions,
          grant: (report) => queue.report(entry.id, report),
        };
  // The tasks of completed runs whose pull requests are open: asked about at most once a minute (F13).
  let lastMergeWatch = 0;
  const mergeWatch = newMergeWatchMemory();
  // The project's folder under this node's own state base, whatever the environment names (a node given its base by
  // `--state` or a test): the Queue is never written outside it.
  const queuePort = fileQueuePort(input.base, async () =>
    relative(
      input.base,
      (await projectHome(root, { ...input.environment, KODEL_STATE_DIR: input.base })).folder,
    )
      .split("\\")
      .join("/"),
  );
  // Keeping the checkout up to date with origin (`sync` of the settings), for a project of one repository.
  const syncCheckout = createCheckoutSyncer({
    read: async () => {
      const { sync } = await readProjectSettings(await projectHome(root, input.environment));
      const [only, ...more] = identity.repositories;
      return {
        ...sync,
        ...(only === undefined || more.length > 0 ? {} : { branch: only.default_branch }),
      };
    },
    log: (line) => input.log(`${entry.id}: ${line}`),
    // From the remote the node knows (the catalog, else the origin it pinned), never `origin` as a worktree left it (F18).
    sync: async (branch) => {
      const from = await projectRemote(root, input.environment).catch(() => undefined);
      return from === undefined ? { kind: "unreachable" } : syncCheckoutOf(root, branch, from);
    },
  });
  return {
    identity,
    syncCheckout,
    serveWith(record: ServeRecordHandle, memory: ServeMemory | undefined) {
      if (launcher === undefined) throw new Error("no agents run on Windows");
      return createServeDaemon({
        root,
        storeRoot: dataDir,
        host,
        // The limit line of an agent's feed and a failed launch's words go through the project's own redaction.
        launcher: serveLauncherOf(launcher, { redact: built.redact }),
        redact: built.redact,
        ...(paced === undefined ? {} : { tasks: paced.tasks, dropTasks: paced.drop }),
        ...(slots === undefined ? {} : { slots }),
        ...(input.dispatch === undefined ? {} : { dispatch: input.dispatch }),
        // The node keeps the project's Queue: only its members start, and Autostart refills it (TASK-NBWQ).
        queue: queuePort,
        asked: () => askedStarts(root),
        record,
        log: input.log,
        version: input.version,
        build: BUILD_TEXT,
        ...(memory === undefined ? {} : { memory }),
      });
    },
    async report() {
      if (queue === undefined || launcher === undefined) return;
      // What the project has at work without a serve cycle: its runs' agents that work and its live sessions.
      reports ??= createRunGatherer({
        host,
        launcher: serveLauncherOf(launcher, { redact: built.redact }),
        now: Date.now,
      });
      const gathered = await reports.gather();
      const limits = await readAgentLimits(root, input.environment);
      // As a cycle counts: without a cap of the person's, one agent of a run and no session counted (TASK-NBWQ).
      const own = limits.limits.max;
      queue.report(entry.id, {
        working:
          servePlaces(gathered.runs, gathered.unreadable).workers +
          (own === undefined ? 0 : await sessions()),
        wanted: 0,
        cap: own ?? DEFAULT_RUN_AGENTS,
      });
    },
    async drive() {
      await driver?.drive();
    },
    async watchMerges() {
      const at = Date.now();
      if (at - lastMergeWatch < MERGE_WATCH_MS) return [];
      lastMergeWatch = at;
      try {
        return await settleMergedRuns({
          runSummaries: () => host.runSummaries(),
          open: async (runId) => (await host.open(runId)) ?? undefined,
          reader: async () =>
            pullRequestReader({
              root,
              base: input.base,
              env: { ...input.environment, KODEL_STATE_DIR: input.base },
            }),
          now: Date.now,
          memory: mergeWatch,
          // Its pull request was turned down: Autostart does not do the work again on its own (F25).
          hold: (key, runId) => holdTurnedDownTask(queuePort, key, runId),
        });
      } catch (error) {
        input.log(
          `${entry.id}: the merges of the pull requests of completed runs were not looked at (${error instanceof Error ? error.message : String(error)})`,
        );
        return [];
      }
    },
    async sweepWorkspaces() {
      try {
        const occupants = async (): Promise<WorkspaceOccupant[]> => {
          const found: WorkspaceOccupant[] = [];
          for (const summary of await host.runSummaries()) {
            const state = summary.state;
            if (state === undefined) throw new Error(`run ${summary.meta.runId} cannot be read`);
            if (state.workdir === undefined) continue;
            found.push({
              user: { kind: "run", runId: summary.meta.runId },
              path: realOr(state.workdir),
              live: !["completed", "failed", "canceled"].includes(state.status),
            });
          }
          const rows =
            scope.sessionAdapter === undefined ? [] : await (await scope.sessionAdapter()).list();
          return [...found, ...handSessionOccupants(rows)];
        };
        // A list that cannot be read keeps every workspace: nothing is taken away on a guess.
        const known = await occupants();
        return await sweepWorkspaces(resolveBase(input.environment), await realPath(root), {
          liveUsers: async (record) => liveUsersAmong(record, known),
        });
      } catch (error) {
        input.log(
          `${entry.id}: the idle workspaces were not swept (${error instanceof Error ? error.message : String(error)})`,
        );
        return [];
      }
    },
    async close(drainMs: number) {
      if (input.webs.get(entry.id) === project) input.webs.delete(entry.id);
      // The engine work a decision on the page started is waited for, at most `drainMs`.
      if (!built.work.pending()) return;
      const finished = await Promise.race([
        built.work.wait().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), drainMs).unref?.()),
      ]);
      if (!finished) await built.work.stop().catch(() => undefined);
    },
  };
}
