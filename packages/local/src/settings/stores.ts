/**
 * The stores of the settings module (TASK-9W9E): one adapter per place a setting is kept. Each reads values by path
 * and writes a set of changes under the lock of its file, after comparing every key with the value the change was
 * made against (`from`): a key someone changed since is a conflict, a change of another key of the same file is not.
 * The store is parsed whole after the change, so a rule across keys refuses it before anything is written.
 *
 * The voice and the MCP access are kept by services of the CLI that cache what they read; their adapters are made
 * there (`cli/src/settings-stores.ts`) and given to the service, so nothing writes those files behind their back.
 */
import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  PROJECT_SETTINGS_RECORD_VERSION,
  parseProjectSettings,
  parseRegistry,
  projectSettingsText,
  registryText,
} from "@kodel-ai/pipeline-core/node";
import { SETTINGS, type SettingStore } from "@kodel-ai/pipeline-core/settings";
import { parse, parseDocument } from "yaml";
import { parseConfigText } from "../config";
import { NodeSecrets } from "../connectors/store";
import { withFileLock } from "../file-lock";
import { readRegistry, updateRegistry } from "../node/registry-file";
import { writeAtomic } from "../pipeline-store";
import { CONFIG_FILE } from "../project-locate";
import { ProjectSecrets } from "../project-secrets";
import {
  type ProjectHome,
  readProjectSettings,
  taskStoreRoot,
  withSettingsLock,
  writeProjectSettings,
} from "../project-settings";
import { createTaskRegistry } from "../tasks";

/** A project the settings are of: its id on the node and its folder under the state base. */
export interface SettingsProject {
  id: string;
  home: ProjectHome;
}

export interface StoreContext {
  base: string;
  project?: SettingsProject;
  /** Who makes the change, as its history line names them: a store that keeps who changed it records them. */
  by?: string;
}

/** A change of one value: `undefined` takes it away. */
export interface ValueChange {
  setting: string;
  path: readonly string[];
  from: unknown;
  to: unknown;
}

/** A credential to store (`set`, with its value) or to take away. */
export interface StoredChange {
  setting: string;
  name: string;
  action: "set" | "remove";
  value?: string;
  by: string;
  at: number;
}

export interface ValueStore {
  read(ctx: StoreContext, paths: readonly (readonly string[])[]): Promise<unknown[]>;
  /**
   * `credentials`: those of a credential store written through this one (`CredentialStore.via`), in the same save.
   * A store whose change is not undone by writing it back the other way (it removes records with a source, keeps who
   * changed it) answers how to put back what it wrote; the others are undone by the change turned around.
   */
  write(
    ctx: StoreContext,
    changes: readonly ValueChange[],
    credentials?: readonly StoredChange[],
  ): Promise<void | (() => Promise<void>)>;
  /** Whether the store would take the change (parsed whole), before anything of it is written. */
  check?(ctx: StoreContext, changes: readonly ValueChange[]): Promise<void>;
  /** A value that is not in the store, and what it is then (`MCP access` without its file: the node's flag). */
  fallback?(
    ctx: StoreContext,
    path: readonly string[],
  ): Promise<{ value: unknown; source: "flag" } | undefined>;
}

export interface CredentialStore {
  stored(ctx: StoreContext, names: readonly string[]): Promise<boolean[]>;
  store(ctx: StoreContext, change: StoredChange): Promise<void>;
  /** Why `value` cannot be stored under `name`, before anything is written. */
  problem?(name: string, value: string): string | undefined;
  /**
   * The value store this credential is written through, in one save with its values: a voice provider's key makes the
   * provider, so the key and the provider's other values go to the node's voice together.
   */
  via?: SettingStore;
}

/** A conflict: keys whose value is not what the change was made against. */
export interface Changed {
  setting: string;
  from: unknown;
  now: unknown;
}

export function settingsChanged(changed: readonly Changed[]): KodelError {
  return new KodelError(
    "SETTINGS_CHANGED",
    `changed since it was read: ${changed.map((c) => c.setting).join(", ")}`,
    undefined,
    {
      changed: changed.map((c) => ({
        setting: c.setting,
        from: c.from ?? null,
        now: c.now ?? null,
      })),
    },
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at `path`; an array is walked by the `name` of its items (the repositories of a project). */
export function getAt(root: unknown, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const key of path) {
    if (Array.isArray(cursor)) cursor = cursor.find((item) => isRecord(item) && item.name === key);
    else if (isRecord(cursor)) cursor = cursor[key];
    else return undefined;
  }
  return cursor;
}

/** Set the value at `path`, making the objects on the way; `undefined` takes it away. */
export function setAt(
  root: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cursor: unknown = root;
  for (const [i, key] of path.entries()) {
    const last = i === path.length - 1;
    if (Array.isArray(cursor)) {
      const item = cursor.find((x) => isRecord(x) && x.name === key);
      if (!isRecord(item)) throw new KodelError("SETTINGS_INVALID", `there is no ${key}`);
      if (last) throw new KodelError("SETTINGS_INVALID", `${key} cannot be replaced whole`);
      cursor = item;
      continue;
    }
    if (!isRecord(cursor))
      throw new KodelError("SETTINGS_INVALID", `${path.join(".")} is not a block`);
    if (last) {
      if (value === undefined) delete cursor[key];
      else cursor[key] = value;
      return;
    }
    if (cursor[key] === undefined) {
      if (value === undefined) return;
      cursor[key] = {};
    }
    cursor = cursor[key];
  }
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    isRecord(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  ) ?? "null";

/** Whether two values are the same setting value; absent and `null` are the same. */
export function sameValue(a: unknown, b: unknown): boolean {
  return stable(a ?? null) === stable(b ?? null);
}

function compare(root: unknown, changes: readonly ValueChange[]): void {
  const changed = changes
    .map((c) => ({ setting: c.setting, from: c.from, now: getAt(root, c.path) }))
    .filter((c) => !sameValue(c.from, c.now));
  if (changed.length > 0) throw settingsChanged(changed);
}

const invalid = (error: unknown): KodelError =>
  new KodelError("SETTINGS_INVALID", error instanceof Error ? error.message : String(error));

const needProject = (ctx: StoreContext): SettingsProject => {
  if (ctx.project === undefined)
    throw new KodelError("INVALID_ARGUMENTS", "a project's setting needs the project");
  return ctx.project;
};

/** The config of a project of the node: `config.yaml` in its folder under the state base, its comments kept. */
export const projectConfigStore: ValueStore = {
  async read(ctx, paths) {
    const file = join(needProject(ctx).home.folder, CONFIG_FILE);
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const raw = text === "" ? {} : parseDocument(text).toJS();
    return paths.map((path) => getAt(raw, path));
  },
  async write(ctx, changes) {
    const file = join(needProject(ctx).home.folder, CONFIG_FILE);
    await withFileLock(file, async () => {
      await writeAtomic(file, await nextConfig(file, changes, true));
    });
  },
  async check(ctx, changes) {
    await nextConfig(join(needProject(ctx).home.folder, CONFIG_FILE), changes, false);
  },
};

/** The text of the config with the changes made, checked whole; against what each was made from when `compare`. */
async function nextConfig(
  file: string,
  changes: readonly ValueChange[],
  against: boolean,
): Promise<string> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "version: 1\n";
    throw error;
  });
  const doc = parseDocument(text, { keepSourceTokens: true });
  if (doc.errors.length > 0) throw invalid(doc.errors[0]);
  if (against) compare(doc.toJS(), changes);
  for (const change of changes) {
    if (change.to === undefined) doc.deleteIn([...change.path]);
    else doc.setIn([...change.path], doc.createNode(change.to));
  }
  const next = doc.toString({ lineWidth: 0 });
  try {
    parseConfigText(next, file);
  } catch (error) {
    throw invalid(error);
  }
  return next;
}

const settingsFileRaw = async (home: ProjectHome): Promise<unknown> => {
  const text = await readFile(home.file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text === "" ? {} : (parse(text) ?? {});
};

/** The settings of a project on this machine (`settings.yaml`). */
export const projectSettingsStore: ValueStore = {
  async read(ctx, paths) {
    const raw = await settingsFileRaw(needProject(ctx).home);
    return paths.map((path) => getAt(raw, path));
  },
  async write(ctx, changes) {
    const { home } = needProject(ctx);
    await withSettingsLock(home, async () => {
      compare(await settingsFileRaw(home), changes);
      await writeProjectSettings(home, await nextSettings(home, changes));
    });
  },
  async check(ctx, changes) {
    await nextSettings(needProject(ctx).home, changes);
  },
};

async function nextSettings(
  home: ProjectHome,
  changes: readonly ValueChange[],
): Promise<ReturnType<typeof parseProjectSettings>> {
  const raw = parse(projectSettingsText(await readProjectSettings(home))) as Record<
    string,
    unknown
  >;
  for (const change of changes) setAt(raw, change.path, change.to);
  let next: ReturnType<typeof parseProjectSettings>;
  try {
    next = parseProjectSettings(raw);
  } catch (error) {
    throw invalid(error);
  }
  // Where the tasks are kept moved: each source is checked as the tracker reads it there, before anything is written.
  if (changes.some((c) => c.path.join(".") === "tasks.store")) {
    const kinds = createTaskRegistry(taskStoreRoot(home, next));
    for (const source of next.tasks.sources) {
      if (
        source.kind.startsWith("plugin:") &&
        (source.from !== undefined || next.version >= PROJECT_SETTINGS_RECORD_VERSION)
      )
        continue;
      try {
        await kinds.create(source.kind, {
          options: source.options,
          ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
          clock: Date.now,
          random: Math.random,
        });
      } catch (error) {
        throw invalid(new Error(`tasks.sources (${source.name}): ${(error as Error).message}`));
      }
    }
  }
  return next;
}

/**
 * The settings of a store with a default whose block is not in the file yet. A change that makes such a block (the
 * Docker image of a node that never chose a sandbox) gets the block's other keys at their defaults, so a key the
 * block requires is not left out of it.
 */
function missingBlocks(raw: Record<string, unknown>, store: SettingStore) {
  return SETTINGS.filter(
    (def) =>
      def.store === store &&
      def.default !== undefined &&
      def.path.length > 1 &&
      !def.path.some((key) => key.includes("{")) &&
      getAt(raw, def.path.slice(0, -1)) === undefined,
  );
}

function fillDefaults(raw: Record<string, unknown>, defs: ReturnType<typeof missingBlocks>): void {
  for (const def of defs) {
    if (isRecord(getAt(raw, def.path.slice(0, -1))) && getAt(raw, def.path) === undefined) {
      setAt(raw, def.path, def.default);
    }
  }
}

/** The node's registry (`projects.yaml`): written through its own lock and its guard of the `manager:` block. */
export const registryStore: ValueStore = {
  async read(ctx, paths) {
    const raw = parse(registryText(await readRegistry(ctx.base)));
    return paths.map((path) => getAt(raw, path));
  },
  async write(ctx, changes) {
    await updateRegistry(ctx.base, (current) => nextRegistry(current, changes, true));
  },
  async check(ctx, changes) {
    nextRegistry(await readRegistry(ctx.base), changes, false);
  },
};

function nextRegistry(
  current: Awaited<ReturnType<typeof readRegistry>>,
  changes: readonly ValueChange[],
  against: boolean,
): ReturnType<typeof parseRegistry> {
  if (current.managerProblem !== undefined && changes.some((c) => c.path[0] === "manager")) {
    throw new KodelError(
      "SETTINGS_INVALID",
      `the manager: block of projects.yaml is not used (${current.managerProblem}); fix it first`,
    );
  }
  const raw = parse(registryText(current)) as Record<string, unknown>;
  if (against) compare(raw, changes);
  const blocks = missingBlocks(raw, "registry");
  for (const change of changes) setAt(raw, change.path, change.to);
  fillDefaults(raw, blocks);
  try {
    return parseRegistry(raw);
  } catch (error) {
    throw invalid(error);
  }
}

const secretsOf = (ctx: StoreContext): ProjectSecrets => {
  const { home } = needProject(ctx);
  return new ProjectSecrets(ctx.base, relative(ctx.base, home.folder).split(sep).join("/"));
};

/** The node's own secrets (`secrets/node.json`), kept as a project's are. */
export const nodeSecretsStore: CredentialStore = {
  async stored(ctx, names) {
    const status = await new NodeSecrets(ctx.base).status(names);
    return names.map((name) => status[name] === true);
  },
  async store(ctx, change) {
    const secrets = new NodeSecrets(ctx.base);
    if (change.action === "remove") await secrets.remove(change.name);
    else
      await secrets.set(change.name, { value: change.value ?? "", by: change.by, at: change.at });
  },
  problem: (name, value) => ProjectSecrets.valueProblem(name, value),
};

/** The secrets of a project: whether each is stored, and a value set or taken away; never a value read. */
export const projectSecretsStore: CredentialStore = {
  async stored(ctx, names) {
    const status = await secretsOf(ctx).status(names);
    return names.map((name) => status[name] === true);
  },
  async store(ctx, change) {
    const secrets = secretsOf(ctx);
    if (change.action === "remove") await secrets.remove(change.name);
    else
      await secrets.set(change.name, { value: change.value ?? "", by: change.by, at: change.at });
  },
  problem: (name, value) => ProjectSecrets.valueProblem(name, value),
};
