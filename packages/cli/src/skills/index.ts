/** The skills of a project as the CLI's servers and screens see them (`docs/skills.md`). */
import { LocalSkills, loadPluginSteps, type ProjectHome } from "@kodel-ai/local";
import { builtinSkills } from "./registry";

export * from "./registry";

/** The skills of the project at `root`: its own, the node's and kodel's. */
export function projectSkills(input: {
  root?: string;
  env?: Record<string, string | undefined>;
  home?: ProjectHome;
}): LocalSkills | undefined {
  try {
    return new LocalSkills({
      ...(input.root === undefined ? {} : { root: input.root }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.home === undefined ? {} : { home: input.home }),
      builtin: builtinSkills(),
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
