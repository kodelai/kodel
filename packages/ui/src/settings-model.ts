/**
 * What the settings screen of a project works out without drawing: the draft the person edits, what is changed in
 * it, and the change the node is sent: the values through the settings of the node (`POST /v1/settings`, each with
 * what the screen showed), the list of task sources through its own call (TASK-9W9E).
 */
import type {
  PipelineStore,
  ProjectSettings,
  SettingValue,
  TaskSourcePolicy,
  TaskSourceSettings,
  TaskStore,
} from "@kodel-ai/node-client";

/** The fields of the screen; one section per group, so a later setting adds a section. */
export interface SettingsDraft {
  store: TaskStore;
  /** The local source's prefix of the keys; empty means its default. */
  prefix: string;
  /** The source new tasks go to when they name none (`tasks.default_create`). */
  defaultCreate: string;
  /** Where the pipelines are kept (`pipelines.store`). */
  pipelines: PipelineStore;
  /** At a change of the place: the node copies the pipelines of the place left into the new one, when it has none. */
  bringPipelines: boolean;
}

/** The prefix of the `local` adapter's keys: what its own check takes (`local-adapter.ts`). */
const PREFIX = /^[A-Z][A-Z0-9]{1,9}$/;

/** The source that is always there: the tracker kodel keeps itself. */
export const LOCAL_SOURCE = "local";

export function draftOf(settings: ProjectSettings): SettingsDraft {
  const local = settings.tasks.sources.find((source) => source.kind === LOCAL_SOURCE);
  return {
    store: settings.tasks.store,
    prefix: local?.prefix ?? "",
    defaultCreate: settings.tasks.default_create,
    // A node of an older build keeps them in the project.
    pipelines: settings.pipelines?.store ?? "project",
    bringPipelines: true,
  };
}

const WHO: Record<TaskSourcePolicy, string> = {
  off: "nobody",
  person: "you",
  agent: "you and the agent",
};

/**
 * Who may create tasks in a source and move their status, in a few words. A node of an older build says nothing of
 * it: the defaults (the agent too in the local tracker, only the person elsewhere).
 */
export function policyText(source: Pick<TaskSourceSettings, "kind" | "create" | "transition">) {
  const fallback: TaskSourcePolicy = source.kind === LOCAL_SOURCE ? "agent" : "person";
  const create = WHO[source.create ?? fallback];
  const transition = WHO[source.transition ?? fallback];
  return create === transition
    ? `create and status: ${create}`
    : `create: ${create} · status: ${transition}`;
}

/** Why the draft cannot be saved, or undefined. */
export function draftProblem(draft: SettingsDraft): string | undefined {
  if (draft.prefix !== "" && !PREFIX.test(draft.prefix)) {
    return "The prefix is 2 to 10 capital letters and digits, starting with a letter (like TASK).";
  }
  return undefined;
}

export const sameDraft = (a: SettingsDraft, b: SettingsDraft): boolean =>
  a.store === b.store &&
  a.prefix === b.prefix &&
  a.defaultCreate === b.defaultCreate &&
  a.pipelines === b.pipelines;

/** What the node is sent for a draft: only what differs from what it said. */
export interface SettingsChange {
  values: { setting: string; from: SettingValue; to: SettingValue }[];
  /** The whole list of sources, the local one with its new prefix; absent when the prefix is kept. */
  sources?: TaskSourceSettings[];
  /** At a change of the place of the pipelines: copy them over. */
  bring: boolean;
}

export function changeOf(saved: ProjectSettings, draft: SettingsDraft): SettingsChange {
  const was = draftOf(saved);
  const values: SettingsChange["values"] = [];
  if (draft.store !== was.store) {
    values.push({ setting: "project.tasks.store", from: was.store, to: draft.store });
  }
  if (draft.defaultCreate !== was.defaultCreate) {
    values.push({
      setting: "project.tasks.default_create",
      from: was.defaultCreate,
      to: draft.defaultCreate,
    });
  }
  if (draft.pipelines !== was.pipelines) {
    // A place the node found and the person never chose is not stored: the change is made from nothing.
    values.push({
      setting: "project.pipelines.store",
      from: saved.pipelines?.chosen === false ? null : (saved.pipelines?.store ?? null),
      to: draft.pipelines,
    });
  }
  const sources =
    draft.prefix === was.prefix
      ? undefined
      : saved.tasks.sources.map((source) => {
          if (source.kind !== LOCAL_SOURCE) return source;
          const { prefix: _old, ...rest } = source;
          return draft.prefix === "" ? rest : { ...rest, prefix: draft.prefix };
        });
  return {
    values,
    ...(sources === undefined ? {} : { sources }),
    bring: draft.pipelines !== was.pipelines && draft.bringPipelines,
  };
}

/**
 * The pipelines a change of their place would leave behind, and whether the node can bring them over: only into a place
 * that has none (`bring`), else they stay where they are and are not used from there. Nothing when the place is kept.
 */
export function pipelinesLeft(
  view: { pipelines?: { in_project: string[]; on_machine: string[] } },
  from: PipelineStore | undefined,
  to: PipelineStore,
): { names: string[]; canBring: boolean } | undefined {
  if (view.pipelines === undefined || from === undefined || from === to) return undefined;
  const left = from === "home" ? view.pipelines.on_machine : view.pipelines.in_project;
  const there = to === "home" ? view.pipelines.on_machine : view.pipelines.in_project;
  if (left.length === 0) return undefined;
  return { names: left, canBring: there.length === 0 };
}
