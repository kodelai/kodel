/** What the node's summary is counted from: the runs of its projects and what is turned on. It only reads. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_PREFIX,
  FileStore,
  InstalledPlugins,
  LocalTaskAdapter,
  listWorkspaceRecords,
  MAX_TASKS,
  nodeHome,
  nodeProjectFolder,
  placeOfRoot,
  readAutomations,
  readGitHubCredential,
  readProjectSettings,
  readRegistry,
  readStarts,
  readStatus,
  sessionDirOf,
  stepKindsOf,
  taskStoreRoot,
} from "@kodel-ai/local";
import type { Feature } from "@kodel-ai/node-client/telemetry";
import { decodeVoiceSettings, isTerminalState } from "@kodel-ai/pipeline-core";
import { autostartOf, sandboxOf } from "@kodel-ai/pipeline-core/node";
import { pipesAdapter } from "../agent-commands";
import { engineFacts } from "../engine-facts";
import { McpSwitch } from "../web/mcp-access";
import { startedOf } from "../worker-launcher-session";
import { agentEnd } from "./result";
import type { JournalLine, NodeFacts, RunFacts } from "./summary";

type Project = { id: string; path: string };

export interface Collector {
  /** Whether the node has any run at all. */
  hasRuns(): Promise<boolean>;
  /** The runs started from `since` on that were still open at `openAt`, or ended later. */
  runs(since: number, openAt: number): Promise<RunFacts[]>;
  /** What is on now, and what happened from `from` on to things begun since `since`. */
  node(since: number, from: number): Promise<NodeFacts>;
}

export function nodeCollector(options: {
  base: string;
  env: Record<string, string | undefined>;
  mcpFlag?: boolean;
  /** For tests: what is known of the engines' programs. */
  engines?: () => ReturnType<typeof engineFacts>;
}): Collector {
  const { base } = options;
  const env = { ...options.env, KODEL_STATE_DIR: base };
  const engines =
    options.engines ??
    (() => engineFacts({ base, environment: env, platform: process.platform, clock: Date.now }));
  /** Where a project's own tasks are kept, and the prefix of their keys. */
  const tasksOf = async (project: Project): Promise<{ storeRoot: string; prefix: string }> => {
    const home = nodeHome({ ...project, base, folder: nodeProjectFolder(base, project.id) });
    const settings = await readProjectSettings(home);
    const local = settings.tasks.sources.find((s) => s.kind === "local");
    return { storeRoot: taskStoreRoot(home, settings), prefix: local?.prefix ?? DEFAULT_PREFIX };
  };
  const tasksSince = async (
    project: Project,
    from: number,
  ): Promise<NodeFacts["tasks"][number][]> => {
    const place = await tasksOf(project);
    const adapter = new LocalTaskAdapter({ ...place, clock: Date.now, random: Math.random });
    const { tasks } = await adapter.list({ state: ["todo", "progress", "done"], limit: MAX_TASKS });
    const found: NodeFacts["tasks"][number][] = [];
    for (const task of tasks) {
      const created = Date.parse(task.created_at ?? "");
      const updated = Date.parse(task.updated_at ?? "");
      if (created >= from) {
        const by = (await adapter.get(task.key))?.task.created_by;
        found.push({ at: created, what: by === "agent" ? "agent" : "person" });
      }
      // A task published to another tracker is closed here and lives on there.
      if (task.state === "done" && task.moved_to === undefined && updated >= from)
        found.push({ at: updated, what: "done" });
    }
    return found;
  };
  const agentsSince = async (
    root: string,
    since: number,
    from: number,
  ): Promise<NodeFacts["agents"][number][]> => {
    // It only lists and reads: the program that holds a session is never started by it.
    const adapter = pipesAdapter({
      root,
      environment: env,
      launcher: { exec: process.execPath, args: [] },
    });
    const found: NodeFacts["agents"][number][] = [];
    for (const entry of await adapter.list()) {
      const { status } = entry;
      if (entry.problem !== undefined || entry.agent === undefined) continue;
      if (!isTerminalState(status.state) || status.childAlive === true) continue;
      const recorded = readStatus(sessionDirOf(adapter.place, entry.id));
      // The status of a listed session has no time; a record that never got its end has only its last output.
      const at =
        typeof recorded !== "string" && isTerminalState(recorded.state)
          ? recorded.since
          : (status.lastOutputAt ?? startedOf(entry.id));
      if (at < from || startedOf(entry.id) < since) continue;
      const events = entry.mode === "sdk" ? await adapter.feed(entry.id).catch(() => []) : [];
      found.push({ at, end: agentEnd({ ...status, since: at }, events) });
    }
    return found;
  };
  const stores = async (): Promise<{ project: Project; store: FileStore }[]> => {
    const { projects } = await readRegistry(base);
    const found: { project: Project; store: FileStore }[] = [];
    for (const project of projects) {
      // A project that cannot be read now is left out of the count, not a reason to send nothing.
      const place = await placeOfRoot(project.path, env).catch(() => undefined);
      if (place !== undefined)
        found.push({ project, store: new FileStore({ root: place.lockRoot, place }) });
    }
    return found;
  };
  return {
    async hasRuns() {
      for (const { store } of await stores()) if ((await store.listRuns()).length > 0) return true;
      return false;
    },
    async runs(since, openAt) {
      const found: RunFacts[] = [];
      for (const { project, store } of await stores()) {
        const local = (await tasksOf(project).catch(() => undefined))?.prefix ?? DEFAULT_PREFIX;
        for (const meta of await store.listRuns()) {
          if (meta.createdAt < since) continue;
          try {
            const state = await store.readState(meta.runId);
            if (state === undefined) continue;
            if (state.finishedAt !== undefined && state.finishedAt < openAt) continue;
            found.push({
              startedAt: state.startedAt,
              ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
              ...(state.driverEngine === undefined ? {} : { engine: state.driverEngine }),
              task:
                state.taskKey === undefined
                  ? "none"
                  : state.taskKey.startsWith(`${local}-`)
                    ? "local"
                    : "tracker",
              journal: (await store.readJournal(meta.runId)) as unknown as JournalLine[],
              kinds: stepKindsOf((await store.readSpec(meta.runId, state.specHash)) ?? ""),
            });
          } catch {
            // One damaged run does not hold the summary of the others back.
          }
        }
      }
      return found;
    },
    async node(since, from) {
      const registry = await readRegistry(base);
      const features: Feature[] = [];
      const add = (feature: Feature, on: boolean) => {
        if (on) features.push(feature);
      };
      const { mode } = sandboxOf(registry);
      add("autostart", autostartOf(registry) && registry.paused === undefined);
      add("sandbox_disk", mode === "disk");
      add("sandbox_docker", mode === "docker");
      add(
        "voice",
        await readFile(join(base, "voice", "settings.json"), "utf8").then(
          (text) => Object.keys(decodeVoiceSettings(JSON.parse(text)).providers).length > 0,
          () => false,
        ),
      );
      add("mcp_access", await new McpSwitch(join(base, "web"), options.mcpFlag ?? false).enabled());
      add("workspaces", listWorkspaceRecords(base).length > 0);
      add("github", (await readGitHubCredential(base).catch(() => undefined)) !== undefined);
      const kept = (await readAutomations(base).catch(() => undefined))?.automations ?? [];
      add(
        "automations",
        kept.some((a) => a.enabled),
      );
      const starts = (
        await Promise.all(kept.map((a) => readStarts(base, a.id).catch(() => [])))
      ).flat();
      const plugins = await new InstalledPlugins(base).list().catch(() => []);
      const facts = Object.entries(await engines().catch(() => ({})));
      const agents: NodeFacts["agents"][number][] = [];
      const tasks: NodeFacts["tasks"][number][] = [];
      for (const project of registry.projects) {
        agents.push(...(await agentsSince(project.path, since, from).catch(() => [])));
        tasks.push(...(await tasksSince(project, Math.max(since, from)).catch(() => [])));
      }
      return {
        agents,
        tasks,
        engines: {
          found: facts.filter(([, f]) => f.installed).map(([name]) => name),
          signedOut: facts
            .filter(([, f]) => f.installed && f.signed_in === "no")
            .map(([name]) => name),
        },
        projects: registry.projects.length,
        automations: starts.flatMap((s) =>
          s.asked_at < since || s.closed_at === undefined || s.outcome === undefined
            ? []
            : [{ at: s.closed_at, outcome: s.outcome }],
        ),
        features,
        plugins: plugins
          .filter((p) =>
            Object.values(p.projects).some((x) => Object.values(x.parts).some((part) => part?.on)),
          )
          // A plugin of somebody else may carry the name of one of ours: only a bundled one is counted by name.
          .map((p) => (p.source.from === `builtin:${p.plugin}` ? p.plugin : `other:${p.plugin}`)),
      };
    },
  };
}
