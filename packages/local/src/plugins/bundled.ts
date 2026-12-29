/**
 * The plugins that ship inside kodel (`from: builtin:<name>`). The repository a plugin is told of is `projectBoundRepos`. A bundled
 * plugin is beside the built `kodel.js` (`dist/plugins/<name>/`), or in `plugins/<name>/` of this repository during
 * development; `KODEL_BUNDLED_PLUGINS` names another folder of them (tests).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The variable that points the bundled GitHub plugin at another API (a fake one in tests). */
export const GITHUB_API_ENV = "KODEL_GITHUB_API";

/** The bundled plugin that serves github.com where no plugin of the person's does. */
export const BUNDLED_CODE_HOST = "builtin:github";

export function bundledPluginsDir(env: Record<string, string | undefined> = process.env): string {
  const given = env.KODEL_BUNDLED_PLUGINS;
  if (given) return given;
  const here = dirname(fileURLToPath(import.meta.url));
  const built = join(here, "plugins");
  if (existsSync(join(built, "github"))) return built;
  return fileURLToPath(new URL("../../../../plugins", import.meta.url));
}
