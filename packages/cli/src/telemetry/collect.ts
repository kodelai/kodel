/** What the node's summary is counted from: the runs of its projects and what is turned on. It only reads. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileStore,
  InstalledPlugins,
  listWorkspaceRecords,
  placeOfRoot,
  readAutomations,
  readGitHubCredential,
  readRegistry,
  readStarts,
  stepKindsOf,
} from "@kodel-ai/local";
import type { Feature } from "@kodel-ai/node-client/telemetry";
import { decodeVoiceSettings } from "@kodel-ai/pipeline-core";
import { autostartOf, sandboxOf } from "@kodel-ai/pipeline-core/node";
import { McpSwitch } from "../web/mcp-access";
import type { JournalLine, NodeFacts, RunFacts } from "./summary";

export interface Collector {
  /** Whether the node has any run at all. */
  hasRuns(): Promise<boolean>;
  /** The runs started from `since` on that were still open at `openAt`, or ended later. */
  runs(since: number, openAt: number): Promise<RunFacts[]>;
  node(since: number): Promise<NodeFacts>;
}

export function nodeCollector(options: {
  base: string;
  env: Record<string, string | undefined>;
  mcpFlag?: boolean;
}): Collector {
  const { base } = options;
  const env = { ...options.env, KODEL_STATE_DIR: base };
  const stores = async (): Promise<FileStore[]> => {
    const { projects } = await readRegistry(base);
    const found: FileStore[] = [];
    for (const project of projects) {
      // A project that cannot be read now is left out of the count, not a reason to send nothing.
      const place = await placeOfRoot(project.path, env).catch(() => undefined);
      if (place !== undefined) found.push(new FileStore({ root: place.lockRoot, place }));
    }
    return found;
  };
  return {
    async hasRuns() {
      for (const store of await stores()) if ((await store.listRuns()).length > 0) return true;
      return false;
    },
    async runs(since, openAt) {
      const found: RunFacts[] = [];
      for (const store of await stores()) {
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
    async node(since) {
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
      return {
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
