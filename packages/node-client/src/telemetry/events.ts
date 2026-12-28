/**
 * The events of usage data (`docs/telemetry.md`, made from this file by `scripts/telemetry-docs.ts`). An event has no
 * free text: a property is a word of a closed list, a number, a yes or no, or a day. `why` is the question the event
 * answers; one that answers none is not added (AGENTS.md, "Usage data").
 */
import { ACTIONS } from "./actions";
import { CODES } from "./codes";
import {
  AGENT_ENDS,
  AUTOMATION_OUTCOMES,
  BUILTIN_PLUGINS,
  CHECK_KINDS,
  CHOICES,
  CONTROLS,
  CRASHES,
  DIALOGS,
  DURATIONS,
  ENGINES,
  ERROR_PLACES,
  FEATURES,
  ONBOARDING_CHOICES,
  ONBOARDING_STEPS,
  OUTCOMES,
  PROJECT_COUNTS,
  RUN_RESULTS,
  RUN_STARTERS,
  RUN_TASKS,
  SECTIONS,
  SETTING_IDS,
  STEP_KINDS,
  TASK_AUTHORS,
} from "./lists";

/** The largest number a property takes: a day of milliseconds. A larger one is cut to it. */
export const MAX_INT = 86_400_000;

export type PropDef = { readonly optional?: true; readonly note: string } & (
  | { readonly type: "enum"; readonly of: readonly string[] }
  | { readonly type: "enums"; readonly of: readonly string[] }
  | { readonly type: "int" }
  | { readonly type: "bool" }
  | { readonly type: "day" }
  | { readonly type: "counts"; readonly of: readonly string[] }
);

export interface EventDef {
  readonly source: "ui" | "node";
  readonly why: string;
  readonly props: Readonly<Record<string, PropDef>>;
}

const ms = { type: "int", note: "how long it took, in milliseconds" } as const;
const repeats = {
  type: "int",
  optional: true,
  note: "the same call asked again while the first was on its way: a button that seemed dead",
} as const;
const settings = {
  type: "enums",
  of: SETTING_IDS,
  optional: true,
  note: "the settings changed, by their id in the catalog, never their values",
} as const;
const action = {
  type: "enum",
  of: ACTIONS,
  note: "what was done, by the route or the command",
} as const;
const choice = {
  type: "enum",
  of: CHOICES,
  optional: true,
  note: "what was chosen, only where it is in the list",
} as const;
const dialog = { type: "enum", of: DIALOGS, note: "which dialog or wizard" } as const;

export const EVENTS = {
  app_opened: {
    source: "ui",
    why: "How many people start, and how many come back?",
    props: {
      first: { type: "bool", note: "the node has no project yet, or no node is set up" },
    },
  },
  onboarding_step: {
    source: "ui",
    why: "Where do people leave the first run?",
    props: {
      step: { type: "enum", of: ONBOARDING_STEPS, note: "the step reached" },
      choice: {
        type: "enum",
        of: ONBOARDING_CHOICES,
        optional: true,
        note: "what was picked there",
      },
    },
  },
  screen_opened: {
    source: "ui",
    why: "Which screens are used, and which are not?",
    props: {
      section: {
        type: "enum",
        of: SECTIONS,
        optional: true,
        note: "the section of the settings, or the tab of Plugins",
      },
    },
  },
  screen_ready: {
    source: "ui",
    why: "Which screens are slow?",
    props: { ms },
  },
  clicked: {
    source: "ui",
    why: "Which controls that change nothing on the node are used?",
    props: { control: { type: "enum", of: CONTROLS, note: "the `data-track` of the control" } },
  },
  dialog_opened: {
    source: "ui",
    why: "What do people begin?",
    props: { dialog },
  },
  dialog_closed: {
    source: "ui",
    why: "What do people begin and not finish?",
    props: {
      dialog,
      result: {
        type: "enum",
        of: ["done", "cancelled"],
        note: "`done`: an action succeeded while it was open",
      },
    },
  },
  run_result_seen: {
    source: "ui",
    why: "Do people get to the result of a run, and what is it?",
    props: {
      outcome: { type: "enum", of: OUTCOMES, note: "how the run ended" },
      first: { type: "bool", note: "the first result seen in this window's browser or app" },
    },
  },
  action_done: {
    source: "ui",
    why: "Which functions are used, and which are slow?",
    props: { action, ms, choice, settings, repeats },
  },
  action_failed: {
    source: "ui",
    why: "What fails for people?",
    props: {
      action,
      code: { type: "enum", of: CODES, note: "the error's code, never its text" },
      ms,
      choice,
      settings,
      repeats,
    },
  },
  error_shown: {
    source: "ui",
    why: "Which errors do people run into outside their own actions?",
    props: {
      code: { type: "enum", of: CODES, note: "the error's code, never its text" },
      place: {
        type: "enum",
        of: ERROR_PLACES,
        note: "a screen that could not be read, or the node",
      },
      engine: {
        type: "enum",
        of: ENGINES,
        optional: true,
        note: "the engine the error is about, when it is about one",
      },
    },
  },
  ui_crashed: {
    source: "ui",
    why: "Does the window break?",
    props: {
      code: { type: "enum", of: CRASHES, note: "the class of the error, no text and no stack" },
    },
  },
  first_run_finished: {
    source: "node",
    why: "Does the first run work?",
    props: {
      outcome: { type: "enum", of: OUTCOMES, note: "how it ended" },
      code: {
        type: "enum",
        of: CODES,
        optional: true,
        note: "the last call the engine refused in the run",
      },
      duration: { type: "enum", of: DURATIONS, note: "from its start to its end" },
      engine: { type: "enum", of: ENGINES, note: "the agent that worked it" },
    },
  },
  daily_summary: {
    source: "node",
    why: "Does Kodel work without a person, and what is it used for?",
    props: {
      day: { type: "day", note: "the day the summary is of (UTC)" },
      runs: { type: "counts", of: OUTCOMES, note: "runs that ended that day, by outcome" },
      waiting: { type: "int", note: "runs that waited for a person at the end of the day" },
      started_by: { type: "counts", of: RUN_STARTERS, note: "who started the runs that ended" },
      durations: { type: "counts", of: DURATIONS, note: "how long those runs took" },
      waits: {
        type: "counts",
        of: DURATIONS,
        note: "how long each decision made that day was waited for",
      },
      gates: { type: "int", note: "gates that began to wait that day" },
      decisions: {
        type: "counts",
        of: ["approved", "rejected"],
        note: "decisions at gates made that day",
      },
      repeats: { type: "int", note: "steps entered again that day after their first attempt" },
      engines: { type: "counts", of: ENGINES, note: "the agents of the runs that ended" },
      results: {
        type: "counts",
        of: RUN_RESULTS,
        note: "what the completed ones left: the furthest each got by the time of the summary",
      },
      run_tasks: {
        type: "counts",
        of: RUN_TASKS,
        note: "where the tasks of the runs that ended are kept",
      },
      tasks_created: {
        type: "counts",
        of: TASK_AUTHORS,
        note: "tasks made that day in kodel's own tracker, by who made them",
      },
      tasks_done: {
        type: "int",
        note: "tasks of kodel's own tracker that are done and were last changed that day",
      },
      agents: {
        type: "counts",
        of: AGENT_ENDS,
        note: "how the agents that ended that day ended",
      },
      engines_found: { type: "enums", of: ENGINES, note: "the engines installed on the machine" },
      engines_signed_out: {
        type: "enums",
        of: ENGINES,
        note: "of them, those known not to be signed in, so no agent starts",
      },
      automations: {
        type: "counts",
        of: AUTOMATION_OUTCOMES,
        note: "starts of automations that ended that day, by outcome",
      },
      steps: { type: "counts", of: STEP_KINDS, note: "steps finished that day, by kind" },
      checks: { type: "counts", of: CHECK_KINDS, note: "checks finished that day, by kind" },
      checks_failed: { type: "counts", of: CHECK_KINDS, note: "of them, the failed ones" },
      errors: { type: "counts", of: CODES, note: "calls the engine refused that day, by code" },
      features: { type: "enums", of: FEATURES, note: "what is turned on" },
      plugins: { type: "enums", of: BUILTIN_PLUGINS, note: "kodel's own plugins in use" },
      other_plugins: { type: "int", note: "how many other plugins are in use, without names" },
      projects: { type: "enum", of: PROJECT_COUNTS, note: "how many projects the node serves" },
    },
  },
} as const satisfies Readonly<Record<string, EventDef>>;

export type EventName = keyof typeof EVENTS;
export type UiEventName = {
  [K in EventName]: (typeof EVENTS)[K]["source"] extends "ui" ? K : never;
}[EventName];

type ValueOf<D> = D extends { type: "enum"; of: readonly (infer V)[] }
  ? V
  : D extends { type: "enums"; of: readonly (infer V)[] }
    ? readonly V[]
    : D extends { type: "int" }
      ? number
      : D extends { type: "bool" }
        ? boolean
        : D extends { type: "counts"; of: readonly (infer V extends string)[] }
          ? Partial<Record<V, number>>
          : string;

type Props = { readonly [K in EventName]: (typeof EVENTS)[K]["props"] };
type OptionalKeys<P> = {
  [K in keyof P]: P[K] extends { optional: true } ? K : never;
}[keyof P];

/** The properties of an event, from its definition. */
export type PropsOf<N extends EventName> = {
  -readonly [K in Exclude<keyof Props[N], OptionalKeys<Props[N]>>]: ValueOf<Props[N][K]>;
} & {
  -readonly [K in OptionalKeys<Props[N]>]?: ValueOf<Props[N][K]> | undefined;
};
