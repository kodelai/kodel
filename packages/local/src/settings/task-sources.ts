/**
 * The task sources of a project as settings (TASK-9W9E): `project.tasks.sources.{source}.tracker`, `.create`,
 * `.transition` and `.autostart`. They are written as the Task sources screen writes them: a source is added and taken
 * away with the plugin layer (`addPluginSource`, `removePluginSource`), its policies are the node's record of who
 * changed them (`setTaskSourcePolicies`). Only kodel's own tracker and the ones bundled with kodel are set here; a
 * tracker from git or a folder needs the person's trust, on the screen.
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
import { PluginStore } from "../plugins/store";
import { ProjectSecrets } from "../project-secrets";
import { readProjectSettings } from "../project-settings";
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

async function readAll(ctx: StoreContext): Promise<Map<string, Record<Field, unknown>>> {
  const place = placeOf(ctx);
  const settings = await readProjectSettings(place.home);
  const views = await sourcePolicyViews(place);
  const out = new Map<string, Record<Field, unknown>>();
  for (const source of settings.tasks.sources) {
    const policies = views.find((v) => v.name === source.name)?.policies;
    const autostart = policies?.autostart;
    out.set(source.name, {
      tracker: trackerOf(source),
      create: policies?.create,
      transition: policies?.transition,
      autostart: typeof autostart === "object" ? "labels" : autostart,
    });
  }
  return out;
}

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

/** Why the change cannot be made, before anything is written. */
function problemOf(
  current: ReadonlyMap<string, Record<Field, unknown>>,
  changes: readonly ValueChange[],
): string | undefined {
  for (const change of changes) {
    const { source, field } = fieldOf(change.path);
    const added = changes.some(
      (c) => c.path[0] === source && c.path[1] === "tracker" && c.to !== undefined,
    );
    const removed = changes.some(
      (c) => c.path[0] === source && c.path[1] === "tracker" && c.to === undefined,
    );
    const exists = current.has(source);
    if (field === "tracker") {
      if (change.to === undefined) {
        if (source === LOCAL) return "the local source is always there; it cannot be taken away";
        if (!exists) return `there is no task source ${source}`;
        continue;
      }
      if (!(PROPOSED_TRACKERS as readonly string[]).includes(String(change.to))) {
        return `${String(change.to)}: a tracker from git or a folder is added and trusted by the person in Task sources`;
      }
      if (change.to === LOCAL) {
        if (source !== LOCAL) return "kodel's own tracker is the source named local";
        continue;
      }
      const now = current.get(source)?.tracker;
      if (exists && now !== change.to) {
        return `the task source ${source} is kept in ${String(now)}; take it away first or give the new one another name`;
      }
      const taken = [...current.entries()].find(
        ([name, v]) => name !== source && v.tracker === change.to,
      );
      if (taken !== undefined) return `${String(change.to)} is already the source ${taken[0]}`;
      continue;
    }
    if (removed) return `the task source ${source} is taken away by the same change`;
    if (!exists && !added) return `there is no task source ${source}; propose its tracker too`;
    if (
      field === "autostart" &&
      change.to === "labels" &&
      current.get(source)?.autostart !== "labels"
    ) {
      return "a condition by labels is set by the person in Task sources";
    }
    if (change.to === undefined) return `${field} of a task source cannot be emptied`;
  }
  return undefined;
}

export const taskSourcesStore: ValueStore = {
  async read(ctx, paths) {
    const all = await readAll(ctx);
    return paths.map((path) => {
      if (path.length === 0) return undefined;
      const [source, field] = path;
      return all.get(source ?? "")?.[field as Field];
    });
  },
  async check(ctx, changes) {
    const problem = problemOf(await readAll(ctx), changes);
    if (problem !== undefined) throw new KodelError("SETTINGS_INVALID", problem);
  },
  async write(ctx, changes) {
    const place = placeOf(ctx);
    const current = await readAll(ctx);
    const changed = changes
      .map((c) => {
        const { source, field } = fieldOf(c.path);
        return { c, now: current.get(source)?.[field] };
      })
      .filter(({ c, now }) => !sameValue(now, c.from));
    if (changed.length > 0) {
      throw settingsChanged(
        changed.map(({ c, now }) => ({ setting: c.setting, from: c.from, now })),
      );
    }
    const problem = problemOf(current, changes);
    if (problem !== undefined) throw new KodelError("SETTINGS_INVALID", problem);
    const by = policyActor(ctx.by);
    const now = new Date();
    const sources = [...new Set(changes.map((c) => c.path[0] as string))];
    for (const source of sources) {
      const mine = changes.filter((c) => c.path[0] === source);
      const value = (field: Field) => mine.find((c) => c.path[1] === field);
      const policies = {
        ...(value("create") === undefined ? {} : { create: value("create")?.to }),
        ...(value("transition") === undefined ? {} : { transition: value("transition")?.to }),
        ...(value("autostart") === undefined ? {} : { autostart: value("autostart")?.to }),
      };
      const tracker = value("tracker");
      if (tracker !== undefined && tracker.to === undefined) {
        const kind = (await readProjectSettings(place.home)).tasks.sources.find(
          (s) => s.name === source,
        )?.kind;
        await removePluginSource(place, (kind ?? source).replace(/^plugin:/, ""));
        continue;
      }
      if (tracker !== undefined && tracker.to !== LOCAL) {
        const id = String(tracker.to);
        await addPluginSource(place, {
          folder: BUNDLED[id] as string,
          ...(source === id ? {} : { name: source }),
          ...(policies as Record<string, never>),
          by,
          now,
        });
        continue;
      }
      if (Object.keys(policies).length > 0) {
        await setTaskSourcePolicies(place, source, policies, by, now);
      }
    }
  },
};
