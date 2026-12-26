/**
 * The person's settings of a project on this machine (`docs/tasks.md`, "Where tasks are kept"): a
 * file under the state base, never in the repository, so neither a commit nor an agent's edit of the
 * project changes them. Every reader of the tasks (`kodel mcp`, the daemon, `kodel task`, the node's
 * manager) finds them from the project root alone, so a project that no node knows has them too.
 *
 * The folder of a project: `<base>/projects/<id>` for a project of the node (`node-roots.ts`); else
 * `<base>/projects/<project_id>` when its config keeps the history in `home`
 * (the folder of that history, so the settings follow the project when it moves), else
 * `<base>/checkouts/<key of the checkout's real path>`.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  DEFAULT_AGENT_LIMITS,
  PROJECT_SETTINGS_FILE,
  type ProjectAgentLimits,
  type ProjectSettings,
  parseProjectSettings,
  projectSettingsText,
} from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { type NodeProject, nodeProjectOf } from "./node-roots";
import { canonicalRoot, DATA_DIR } from "./project-locate";
import { checkoutKey, placeOfRoot, resolveBase, StoragePathsError } from "./storage-paths";

export interface ProjectHome {
  /** The canonical root of the project (a worktree is its main checkout). */
  root: string;
  /** The project's folder under the state base; it may not exist yet. */
  folder: string;
  /** `<folder>/settings.yaml`. */
  file: string;
}

/** The home of a project of the node: its folder under the state base. */
export const nodeHome = (node: NodeProject): ProjectHome => ({
  root: node.path,
  folder: node.folder,
  file: join(node.folder, PROJECT_SETTINGS_FILE),
});

/** Where the settings of the project at `root` are kept. Throws `CONFIG_INVALID` for a config that names no usable place. */
export async function projectHome(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ProjectHome> {
  return projectHomeAt(await canonicalRoot(root, env), env);
}

/** `projectHome` for a root that is canonical already (`canonicalRoot`, which asks git). */
async function projectHomeAt(
  real: string,
  env: Record<string, string | undefined>,
): Promise<ProjectHome> {
  let base: string | undefined;
  try {
    base = resolveBase(env);
  } catch {
    base = undefined;
  }
  const node = base === undefined ? undefined : await nodeProjectOf(base, real);
  if (node !== undefined) return nodeHome(node);
  let folder: string;
  try {
    const place = await placeOfRoot(real, env);
    folder =
      place.mode === "home" && place.tree !== undefined
        ? place.tree
        : join(resolveBase(env), "checkouts", checkoutKey(real));
  } catch (error) {
    if (error instanceof StoragePathsError) throw new KodelError("CONFIG_INVALID", error.message);
    throw error;
  }
  return { root: real, folder, file: join(folder, PROJECT_SETTINGS_FILE) };
}

/** The settings of a project; the defaults when there is no file. Throws `CONFIG_INVALID` naming the file. */
export async function readProjectSettings(home: ProjectHome): Promise<ProjectSettings> {
  let text: string;
  try {
    text = await readFile(home.file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseProjectSettings(undefined);
    throw error;
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new KodelError(
      "CONFIG_INVALID",
      `${home.file}: not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseProjectSettings(raw);
  } catch (error) {
    if (error instanceof KodelError)
      throw new KodelError(error.code, `${home.file}: ${error.message}`);
    throw error;
  }
}

/**
 * Write the settings (checked by the codec first): the folders with mode 0700, the file 0600, through
 * a temporary file and a rename, so a reader never sees half of it. A folder on the way that is a
 * link is refused: the settings say where tasks are written.
 */
export async function writeProjectSettings(
  home: ProjectHome,
  settings: ProjectSettings,
): Promise<ProjectSettings> {
  const text = projectSettingsText(settings);
  await mkdir(home.folder, { recursive: true, mode: 0o700 });
  const info = await lstat(home.folder);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new KodelError("CONFIG_INVALID", `${home.folder} is not a folder of its own`);
  }
  const tmp = `${home.file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, home.file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return parseProjectSettings(parse(text));
}

const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 15_000;

/** One maker of the identity at a time: two first readers at once must not make two uuids. */
export async function withSettingsLock<T>(home: ProjectHome, work: () => Promise<T>): Promise<T> {
  await mkdir(home.folder, { recursive: true, mode: 0o700 });
  const lock = `${home.file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await lstat(lock).catch(() => undefined);
      if (!held) continue;
      if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        await unlink(lock).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new KodelError(
          "STATE_LOCKED",
          `${home.file} is being changed by another process; try again in a moment`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20));
    }
  }
  try {
    return await work();
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

/**
 * Change the settings of a project: under the lock, `change` gets them as they are now and returns the new ones (or
 * throws to change nothing). Every writer of `settings.yaml` goes through here, so two of them never lose a change.
 */
export async function updateProjectSettings(
  home: ProjectHome,
  change: (settings: ProjectSettings) => ProjectSettings | Promise<ProjectSettings>,
): Promise<ProjectSettings> {
  return withSettingsLock(home, async () =>
    writeProjectSettings(home, await change(await readProjectSettings(home))),
  );
}

/** The folder the `local` adapter keeps its `tasks/` in: the project's `.kodel`, or its folder under the state base. */
export const taskStoreRoot = (
  home: ProjectHome,
  settings: Pick<ProjectSettings, "tasks">,
): string => (settings.tasks.store === "project" ? join(home.root, DATA_DIR) : home.folder);

/**
 * A fingerprint of the settings of the project at `root`, for the node to see that they changed and open the project
 * again: the text of the file, `none` without one, `unplaced` when the config names no usable place.
 */
export async function settingsStamp(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  let home: ProjectHome;
  try {
    home = await projectHome(root, env);
  } catch {
    return "unplaced";
  }
  try {
    const text = await readFile(home.file, "utf8");
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable";
  }
}

/**
 * The limits of the project's agents at the host (`agents` of its settings): the defaults with the reason when the
 * settings cannot be read, so a caller decides whether to go on with them or to stop. A caller that reads them often
 * hands in the root as `canonicalRoot` gave it: finding it runs git.
 */
export async function readAgentLimits(
  root: string,
  env: Record<string, string | undefined> = process.env,
  canonical?: string,
): Promise<{ limits: ProjectAgentLimits; problem?: string }> {
  try {
    const home = await (canonical === undefined
      ? projectHome(root, env)
      : projectHomeAt(canonical, env));
    return { limits: (await readProjectSettings(home)).agents };
  } catch (error) {
    return {
      limits: { ...DEFAULT_AGENT_LIMITS },
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}
