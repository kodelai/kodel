/**
 * The task sources of a project as settings (TASK-9W9E): `project.tasks.sources.{source}.tracker`, `.create`,
 * `.transition` and `.autostart`, and `project.tasks.default_create`. They are written as the Task sources screen
 * writes them: a source is added and taken away with the plugin layer (`addPluginSource`, `removePluginSource`), its
 * policies are the node's record of who changed them (`setTaskSourcePolicies`). Only kodel's own tracker and the ones
 * bundled with kodel are set here; a tracker from git or a folder is added, trusted and taken away by the person, on
 * the screen.
 *
 * A change here is undone from what was there before it (the `tasks` block of the settings and the policies of each
 * kind it touched), not by writing it back the other way: taking a source away drops its policies, and a policy keeps
 * who changed it and when.
 */
import { relative, sep } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { TaskSourceSettings } from "@kodel-ai/pipeline-core/node";
import { TASK_SOURCE_NAME } from "@kodel-ai/pipeline-core/node";
import { PROPOSED_TRACKERS } from "@kodel-ai/pipeline-core/settings";
import {
  addPluginSource,
  type PluginPlace,
  type PolicyActor,
  removePluginSource,
  setTaskSourcePolicies,
  sourcePolicyViews,
} from "../plugins/admin";
import { readSourcePolicies, restoreSourcePolicies } from "../plugins/policies";
import { PluginStore } from "../plugins/store";
import { ProjectSecrets } from "../project-secrets";
import { readProjectSettings, updateProjectSettings } from "../project-settings";
import {
  type StoreContext,
  sameValue,
  settingsChanged,
  type ValueChange,
  type ValueStore,
} from "./stores";

const LOCAL = "local";
const BUNDLED: Readonly<Record<string, string>> = { github: "builtin:github" };
const FIELDS = ["tracker", "create", "transition", "autostart"] as const;
type Field = (typeof FIELDS)[number];
/** The path of `project.tasks.default_create` in this store: one key, beside the sources. */
const DEFAULT_CREATE = "default_create";

const placeOf = (ctx: StoreContext): PluginPlace => {
  if (ctx.project === undefined)
    throw new KodelError("INVALID_ARGUMENTS", "a task source is a project's setting");
  const { home } = ctx.project;
  const project = relative(ctx.base, home.folder).split(sep).join("/");
  return {
    base: ctx.base,
    store: new PluginStore(ctx.base),
    secrets: new ProjectSecrets(ctx.base, project),
    project,
    root: home.root,
    home,
  };
};

/** The tracker a source is kept in, as the line names it: `local`, a bundled one by its name, else its kind. */
const trackerOf = (source: TaskSourceSettings): string => {
  if (source.kind === LOCAL) return LOCAL;
  const bundled = Object.entries(BUNDLED).find(([, from]) => from === source.from);
  return bundled !== undefined ? bundled[0] : source.kind;
};

/** Who a change of a policy is recorded as: the device of the person who accepted it, or the socket. */
export const policyActor = (by: string | undefined): PolicyActor => {
  const device = /^device ([0-9a-f]+)/.exec(by ?? "");
  if (device?.[1] !== undefined) return `device ${device[1]}`;
  return by === "local" ? "local" : "terminal";
};

type SourceNow = Record<Field, unknown> & { kind: string };
interface Now {
  sources: Map<string, SourceNow>;
  defaultCreate: string;
}

async function readNow(ctx: StoreContext): Promise<Now> {
  const place = placeOf(ctx);
  const settings = await readProjectSettings(place.home);
  const views = await sourcePolicyViews(place);
  const sources = new Map<string, SourceNow>();
  for (const source of settings.tasks.sources) {
    const policies = views.find((v) => v.name === source.name)?.policies;
    const autostart = policies?.autostart;
    // A line of a settings file of version 4 names no code: its plugin's record does (TASK-Y5R7).
    const code =
      source.from === undefined && source.kind.startsWith("plugin:") && source.kind !== LOCAL
        ? (
            await place.store
              .installedRecord(source.kind.slice("plugin:".length))
              .catch(() => undefined)
          )?.source.from
        : source.from;
    sources.set(source.name, {
      kind: source.kind,
      tracker: trackerOf(code === undefined ? source : { ...source, from: code }),
      create: policies?.create,
      transition: policies?.transition,
      autostart: typeof autostart === "object" ? "labels" : autostart,
    });
  }
  return { sources, defaultCreate: settings.tasks.default_create };
}

const valueAt = (now: Now, path: readonly string[]): unknown => {
  if (path.length === 1 && path[0] === DEFAULT_CREATE) return now.defaultCreate;
  if (path.length !== 2) return undefined;
  return now.sources.get(path[0] ?? "")?.[path[1] as Field];
};

const fieldOf = (path: readonly string[]): { source: string; field: Field } => {
  const [source, field] = path;
  if (source === undefined || !TASK_SOURCE_NAME.test(source)) {
    throw new KodelError(
      "SETTINGS_INVALID",
      `${source ?? ""}: a task source is named like local or tracker`,
    );
  }
  if (!(FIELDS as readonly string[]).includes(field ?? "")) {
    throw new KodelError("SETTINGS_INVALID", `a task source has no ${field ?? ""}`);
  }
  return { source, field: field as Field };
};

const isDefaultCreate = (change: ValueChange) =>
  change.path.length === 1 && change.path[0] === DEFAULT_CREATE;

/** Why the change cannot be made, before anything is written. */
function problemOf(now: Now, changes: readonly ValueChange[]): string | undefined {
  const tracker = (source: string) =>
    changes.find((c) => c.path[0] === source && c.path[1] === "tracker");
  for (const change of changes) {
    if (isDefaultCreate(change)) {
      const name = String(change.to ?? LOCAL);
      const added = tracker(name)?.to !== undefined && tracker(name) !== undefined;
      const removed = tracker(name) !== undefined && tracker(name)?.to === undefined;
      if (removed || (!now.sources.has(name) && !added)) {
        return `a new task goes to a source of the project; there is no ${name}`;
      }
      continue;
    }
    const { source, field } = fieldOf(change.path);
    const exists = now.sources.has(source);
    const own = tracker(source);
    if (field === "tracker") {
      if (change.to === undefined) {
        if (source === LOCAL) return "the local source is always there; it cannot be taken away";
        if (!exists) return `there is no task source ${source}`;
        const kept = now.sources.get(source)?.tracker;
        if (!(PROPOSED_TRACKERS as readonly unknown[]).includes(kept)) {
          return `the task source ${source} is a plugin from git or a folder: the person takes it away in Task sources`;
        }
        continue;
      }
      if (!(PROPOSED_TRACKERS as readonly string[]).includes(String(change.to))) {
        return `${String(change.to)}: a tracker from git or a folder is added and trusted by the person in Task sources`;
      }
      if (change.to === LOCAL) {
        if (source !== LOCAL) return "kodel's own tracker is the source named local";
        continue;
      }
      const kept = now.sources.get(source)?.tracker;
      if (exists && kept !== change.to) {
        return `the task source ${source} is kept in ${String(kept)}; take it away first or give the new one another name`;
      }
      // Any source of that plugin's kind is it, a copy the person added from git or a folder too: adding the bundled
      // one would replace that source, and inherit its policies, behind a card that shows one new line.
      const taken = [...now.sources.entries()].find(
        ([name, v]) => name !== source && v.kind === `plugin:${String(change.to)}`,
      );
      if (taken !== undefined) return `${String(change.to)} is already the source ${taken[0]}`;
      continue;
    }
    if (own !== undefined && own.to === undefined) {
      return `the task source ${source} is taken away by the same change`;
    }
    if (!exists && own === undefined) {
      return `there is no task source ${source}; propose its tracker too`;
    }
    if (
      field === "autostart" &&
      change.to === "labels" &&
      now.sources.get(source)?.autostart !== "labels"
    ) {
      return "a condition by labels is set by the person in Task sources";
    }
    if (change.to === undefined) return `${field} of a task source cannot be emptied`;
  }
  return undefined;
}

/** What the change may touch, as it is now: the `tasks` block of the settings and the policies of each kind. */
async function snapshotOf(ctx: StoreContext, now: Now, changes: readonly ValueChange[]) {
  const place = placeOf(ctx);
  const settings = await readProjectSettings(place.home);
  const kinds = new Set<string>();
  for (const change of changes) {
    if (isDefaultCreate(change)) continue;
    const { source, field } = fieldOf(change.path);
    const kind = now.sources.get(source)?.kind;
    if (kind !== undefined) kinds.add(kind);
    if (field === "tracker" && change.to !== undefined && change.to !== LOCAL) {
      kinds.add(`plugin:${String(change.to)}`);
    }
  }
  const policies = (await readSourcePolicies(place.base, place.project)).sources;
  const kept = [...kinds].map((kind) => ({ kind, entry: policies[kind] }));
  return async () => {
    await updateProjectSettings(place.home, (current) => ({
      ...current,
      tasks: {
        ...current.tasks,
        sources: settings.tasks.sources,
        default_create: settings.tasks.default_create,
      },
    }));
    for (const { kind, entry } of kept) {
      await restoreSourcePolicies(place.base, place.project, kind, entry);
    }
  };
}

export const taskSourcesStore: ValueStore = {
  async read(ctx, paths) {
    const now = await readNow(ctx);
    return paths.map((path) => valueAt(now, path));
  },
  async check(ctx, changes) {
    const problem = problemOf(await readNow(ctx), changes);
    if (problem !== undefined) throw new KodelError("SETTINGS_INVALID", problem);
  },
  async write(ctx, changes) {
    const place = placeOf(ctx);
    const now = await readNow(ctx);
    const changed = changes
      .map((c) => ({ c, was: valueAt(now, c.path) }))
      .filter(({ c, was }) => !sameValue(was, c.from));
    if (changed.length > 0) {
      throw settingsChanged(
        changed.map(({ c, was }) => ({ setting: c.setting, from: c.from, now: was })),
      );
    }
    const problem = problemOf(now, changes);
    if (problem !== undefined) throw new KodelError("SETTINGS_INVALID", problem);
    const undo = await snapshotOf(ctx, now, changes);
    const by = policyActor(ctx.by);
    const at = new Date();
    try {
      const sources = [
        ...new Set(changes.filter((c) => !isDefaultCreate(c)).map((c) => c.path[0] as string)),
      ];
      for (const source of sources) {
        const mine = changes.filter((c) => c.path[0] === source);
        const value = (field: Field) => mine.find((c) => c.path[1] === field);
        // A condition by labels is the person's, kept as it is: the line only says it is there.
        const autostart = value("autostart");
        const policies = {
          ...(value("create") === undefined ? {} : { create: value("create")?.to }),
          ...(value("transition") === undefined ? {} : { transition: value("transition")?.to }),
          ...(autostart === undefined || autostart.to === "labels"
            ? {}
            : { autostart: autostart.to }),
        };
        const tracker = value("tracker");
        if (tracker !== undefined && tracker.to === undefined) {
          const kind = now.sources.get(source)?.kind ?? source;
          await removePluginSource(place, kind.replace(/^plugin:/, ""));
          continue;
        }
        if (tracker !== undefined && tracker.to !== LOCAL) {
          const id = String(tracker.to);
          // A new source allows only what its lines say: a record of policies left by an earlier source of this
          // kind is not inherited.
          await addPluginSource(place, {
            folder: BUNDLED[id] as string,
            ...(source === id ? {} : { name: source }),
            create: "off",
            transition: "off",
            autostart: "off",
            ...(policies as Record<string, never>),
            by,
            now: at,
          });
          continue;
        }
        if (Object.keys(policies).length > 0) {
          await setTaskSourcePolicies(place, source, policies, by, at);
        }
      }
      const defaultCreate = changes.find(isDefaultCreate);
      if (defaultCreate !== undefined) {
        await updateProjectSettings(place.home, (current) => ({
          ...current,
          tasks: { ...current.tasks, default_create: String(defaultCreate.to ?? LOCAL) },
        }));
      }
    } catch (error) {
      // Nothing of it stays: the service hears of the failure as of a store that wrote nothing.
      try {
        await undo();
      } catch {
        throw new KodelError(
          "SETTINGS_WRITE_FAILED",
          `the task sources were changed in part and could not be set back: ${error instanceof Error ? error.message : String(error)}`,
          undefined,
          { partial: true },
        );
      }
      throw error;
    }
    return undo;
  },
};
