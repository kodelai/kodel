/** The skills of a project as the CLI's servers and screens see them (`docs/skills.md`). */
import {
  LocalSkills,
  loadPluginSteps,
  type ProjectHome,
  refreshLiveCatalogs,
  resolveBase,
} from "@kodel-ai/local";
import { agentToolName } from "@kodel-ai/pipeline-core/plugins";
import { builtinSkills } from "./registry";

export * from "./registry";

/** The skills of the project at `root`: its own, the node's and kodel's. */
export function projectSkills(input: {
  root?: string;
  env?: Record<string, string | undefined>;
  home?: ProjectHome;
  /** For a session an automation started. */
  automation?: boolean;
}): LocalSkills | undefined {
  try {
    return new LocalSkills({
      ...(input.root === undefined ? {} : { root: input.root }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.home === undefined ? {} : { home: input.home }),
      builtin: builtinSkills(input.automation),
      ...(input.automation === true ? { automation: true as const } : {}),
      // The skills of the plugins given to the project, as the person trusted them (`docs/skills.md`).
      ...(input.root === undefined
        ? {}
        : {
            plugins: async () => {
              const steps = await loadPluginSteps({
                root: input.root as string,
                ...(input.env === undefined ? {} : { env: input.env }),
              });
              return (
                (await steps?.skillEntries?.()) ?? { entries: [], files: async () => undefined }
              );
            },
          }),
    });
  } catch {
    // No state base can be placed: the history cannot be kept either, and that error is said where it matters.
    return undefined;
  }
}

/**
 * A person changed a skill (accepted, saved, a committed version taken): every session that is still running gets its
 * catalog written again, so an engine that watches the folder (claude) offers the change at once. Never throws: a
 * session that cannot be reached keeps what it had, and gets the change at its next start.
 */
export async function refreshSessionSkills(env: Record<string, string | undefined>): Promise<void> {
  try {
    const base = resolveBase(env);
    await refreshLiveCatalogs(base, (c) => {
      const skills = projectSkills({
        ...(c.root === undefined ? {} : { root: c.root }),
        ...(c.automation === undefined ? {} : { automation: true }),
        env: { ...env, KODEL_STATE_DIR: base },
      });
      if (skills === undefined) return undefined;
      const engine = c.engine;
      return {
        skills,
        ...(engine === undefined
          ? {}
          : { toolName: (plugin: string, tool: string) => agentToolName(engine, plugin, tool) }),
      };
    });
  } catch {
    // the sessions get it at their next start
  }
}
