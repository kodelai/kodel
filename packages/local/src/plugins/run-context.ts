/**
 * The run of a plugin's tool called on a run's step (part 6 of the plugin api): what the server that serves the run gives
 * the call besides the plugin's own facts. The step and its attempt come from the run's state as the gateway reads it,
 * never from the agent's arguments; the step's `push` from the run's pinned pipeline (`stepAllowsPush`).
 */
import {
  type ConnectorCallRun,
  type PipelineSpec,
  type ProcessSandbox,
  pluginsOfStep,
  type RichText,
  type RunEvent,
  type RunStatus,
  stepAllowsPush,
} from "@kodel-ai/pipeline-core";
import type { CallEffects } from "@kodel-ai/pipeline-core/plugins";
import { githubToken } from "../github-credential";
import { commandSandbox } from "../sandbox";
import type { RunAction, RunBinding, RunRepoBinding } from "./run-access";

/** One call of a plugin's tool on a run's step, as the node saw it (part 7): for the run's journal (`plugin_call`). */
export interface PluginToolCallRecord {
  plugin: string;
  tool: string;
  ok: boolean;
  code?: string;
  durationMs: number;
  effects: CallEffects;
  /** The manifest declares the tool `read_only`. */
  readOnly: boolean;
  /** What the tool answered, as data (the JSON of its text part), when it answered one. */
  result?: unknown;
  /** Its row in the step's feed, checked narrow rich text with its icon. */
  display?: RichText & { icon?: string };
}

/**
 * What a run gives a plugin's call: all of its binding but the plugin's own id and permissions, and where the call is
 * journaled once it ends.
 */
export type PluginRunContext = Omit<RunBinding, "plugin" | "permissions" | "narrowed"> & {
  onToolCall?: (call: PluginToolCallRecord) => Promise<void>;
  /** What a call set while it went (a status, facts), as the run's event: kept only when it changed. */
  onNotice?: (event: RunEvent) => Promise<void>;
  /** The engine that drives the run (`claude`, ...): the names its agent sees the plugin's tools by (`ctx.tool`). */
  engine?: string;
};

/** The run of a call by the step it is made on; undefined when that step is not the run's, or not open now. */
export type PluginRunResolver = (ref: ConnectorCallRun) => Promise<PluginRunContext | undefined>;

/** What the resolver reads of the run (`LocalRun`). */
export interface PluginRunSource {
  readonly runId: string;
  pinnedPipeline(): Promise<{ spec: PipelineSpec }>;
  /** The run's status, the branch its work is based on (the journal's `base_branch`) and the engine that drives it. */
  state(): Promise<{ status: RunStatus; baseBranch?: string; driverEngine?: string }>;
  pluginRun(): Promise<{ cwd: string; task?: string; repos: RunRepoBinding[] }>;
}

export interface LocalPluginRunsInput {
  /** The run the server's agent works: a call names no other. */
  run: PluginRunSource;
  /** The steps an agent works now, with their attempts (what the gateway checks a call against). */
  open(): Promise<{ slug: string; attempt: number }[]>;
  /** The node's state base: its sandbox settings and its sign-in to GitHub. */
  base: string;
  /** The node's environment: the sandbox's mode, and `PATH` and the locale given to a command. */
  env: Record<string, string | undefined>;
  /** The sandbox of an area; the node's (`commandSandbox`) by default. */
  sandbox?: (area: string) => ProcessSandbox;
  /** The node's sign-in of a name; GitHub's by default. */
  credential?: (name: string) => Promise<string | undefined>;
  /** Told of each change a plugin made in the run's working copy, with the step of its call (the run's journal). */
  onAction?: (ref: ConnectorCallRun, action: RunAction) => void | Promise<void>;
  /** Told of each call of a plugin's tool on the run's step once it ended, with what it did outside (part 7). */
  onToolCall?: (ref: ConnectorCallRun, call: PluginToolCallRecord) => Promise<void>;
  /** Told what a call set while it went (TASK-RDET part 4). */
  onNotice?: (ref: ConnectorCallRun, event: RunEvent) => Promise<void>;
}

/**
 * The resolver of a server that serves one run. A call gets the run only while its step is open with the attempt the
 * gateway read and the run is going, and loses it (`live`, `PLUGIN_NO_RUN`) as soon as either stops being true.
 */
export function localPluginRuns(input: LocalPluginRunsInput): PluginRunResolver {
  let made: ((area: string) => ProcessSandbox) | undefined;
  const sandboxOf =
    input.sandbox ??
    ((area: string) => {
      made ??= commandSandbox({ stateBase: input.base, env: input.env });
      return made(area);
    });
  const credential =
    input.credential ??
    (async (name: string) => (name === "github" ? await githubToken(input.base) : undefined));
  const openState = async (
    ref: ConnectorCallRun,
  ): Promise<{ baseBranch?: string; driverEngine?: string } | undefined> => {
    const [state, open] = await Promise.all([input.run.state(), input.open()]);
    return state.status === "running" &&
      open.some((s) => s.slug === ref.step && s.attempt === ref.attempt)
      ? state
      : undefined;
  };
  const isOpen = async (ref: ConnectorCallRun): Promise<boolean> =>
    (await openState(ref)) !== undefined;
  return async (ref) => {
    if (ref.id !== input.run.runId) return undefined;
    const state = await openState(ref);
    if (state === undefined) return undefined;
    const [{ spec }, where] = await Promise.all([
      input.run.pinnedPipeline(),
      input.run.pluginRun(),
    ]);
    return {
      run: {
        id: ref.id,
        attempt: ref.attempt,
        ...(where.task === undefined ? {} : { task: where.task }),
      },
      // The base branch comes from the run's state, as for a plugin's hook or check: `fetchBase` and the refusal to
      // push to the base read it from the binding (e2e F28).
      repos: withBaseBranch(where.repos, state.baseBranch),
      step: {
        slug: ref.step,
        push: stepAllowsPush(spec, ref.step),
        ...stepOf(spec, ref.step),
        plugins: pluginsOfStep(spec, ref.step),
      },
      sandbox: () => sandboxOf(where.cwd),
      ...(state.driverEngine === undefined ? {} : { engine: state.driverEngine }),
      live: () => isOpen(ref),
      credential,
      env: input.env,
      ...(input.onAction === undefined
        ? {}
        : { onAction: (action: RunAction) => input.onAction?.(ref, action) }),
      ...(input.onNotice === undefined
        ? {}
        : { onNotice: (event: RunEvent) => input.onNotice?.(ref, event) ?? Promise.resolve() }),
      ...(input.onToolCall === undefined
        ? {}
        : {
            onToolCall: (call: PluginToolCallRecord) =>
              input.onToolCall?.(ref, call) ?? Promise.resolve(),
          }),
    };
  };
}

/** The run's working copies, each with the branch the run's work is based on, when the run's state names one. */
export function withBaseBranch(
  repos: RunRepoBinding[],
  baseBranch: string | undefined,
): RunRepoBinding[] {
  return baseBranch === undefined || baseBranch === ""
    ? repos
    : repos.map((r) => ({ ...r, baseBranch }));
}

/** The kind and the settings of a step of the pinned pipeline, as its author wrote them. */
function stepOf(
  spec: PipelineSpec,
  slug: string,
): { kind?: string; settings?: Record<string, unknown> } {
  const node = spec.nodes.find((n) => n.slug === slug);
  if (node === undefined) return {};
  const settings = node.params?.settings;
  return {
    kind: node.kind,
    ...(settings !== null && typeof settings === "object" && !Array.isArray(settings)
      ? { settings: settings as Record<string, unknown> }
      : {}),
  };
}
