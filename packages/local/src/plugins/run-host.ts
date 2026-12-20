/**
 * `ctx.run.*` plugged into the plugin runtime (part 3, `process.ts`): the `host.run.*` methods a process is started
 * with (`PluginProcessOptions.hostMethods`), the `run` of a call's `ctx` (`RunWire`), and the bindings that say which
 * run a call of the node is made for.
 *
 * The one who makes a call inside a run (a tool on a run's step, a step hook, a check, the run's screen) holds a
 * binding for the call's (plugin, project, run, attempt) while it goes, passes `run` to `PluginProcess.call` and the
 * run's fields as `ctx.run`. A host method then finds the binding by the call the node issued, never by an argument of
 * the plugin: a call with no run, or one whose run has no binding held, answers `PLUGIN_NO_RUN`.
 */

import { basename } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  diffWithHidden,
  isRunMethod,
  RUN_FEATURES,
  RUN_METHODS,
  type RunInfo,
  type RunWire,
  runParamsFromArgs,
} from "@kodel-ai/pipeline-core/plugins";
import type { RunHostContext } from "../host";
import { projectRemote } from "../project-remote";
import type { CallBinding, HostMethodHandler } from "./process";
import { callRun, type RunBinding, type RunRepoBinding } from "./run-access";
import { gitIn } from "./run-git";

/** What `host.supports` answers for the working copy, for `PluginProcessOptions.features`. */
export const RUN_HOST_FEATURES: readonly string[] = RUN_FEATURES;

const keyOf = (k: {
  plugin: string;
  project: string;
  run: string;
  attempt: number;
  step: string | undefined;
}) => `${k.plugin}\0${k.project}\0${k.run}\0${k.attempt}\0${k.step ?? ""}`;

/**
 * The runs calls are made for now, by (plugin, project, run, attempt, step): two steps of one run that go at once with
 * the same attempt never lend each other their rights (`push`).
 */
export class RunBindings {
  private readonly held = new Map<string, { binding: RunBinding; count: number }>();

  /** Hold a binding while calls for it go; the function returned lets it go (once per hold). */
  hold(project: string, binding: RunBinding): () => void {
    const key = keyOf({
      plugin: binding.plugin,
      project,
      run: binding.run.id,
      attempt: binding.run.attempt,
      step: binding.step?.slug,
    });
    const entry = this.held.get(key);
    if (entry) entry.count += 1;
    else this.held.set(key, { binding, count: 1 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const now = this.held.get(key);
      if (!now) return;
      now.count -= 1;
      if (now.count <= 0) this.held.delete(key);
    };
  }

  /** The binding of a call of the node, if it was made inside a run that is held. */
  resolve(call: CallBinding): RunBinding | undefined {
    if (call.run === undefined) return undefined;
    return this.held.get(
      keyOf({
        plugin: call.plugin,
        project: call.project,
        run: call.run.id,
        attempt: call.run.attempt,
        step: call.run.step,
      }),
    )?.binding;
  }
}

/**
 * The `host.run.*` methods of a process. `resolve` finds the run of the call the node made; the plugin's `args` are
 * the arguments of its `ctx.run` method, as the host script sends them.
 */
export function runHostMethods(
  resolve: (call: CallBinding) => RunBinding | undefined | Promise<RunBinding | undefined>,
): Record<string, HostMethodHandler> {
  const methods: Record<string, HostMethodHandler> = {};
  for (const method of RUN_METHODS) {
    methods[method] = async (params, call) => {
      if (!isRunMethod(method)) throw new KodelError("INVALID_ARGUMENTS", `${method}?`);
      const binding = call.run === undefined ? undefined : await resolve(call);
      if (
        binding !== undefined &&
        (binding.plugin !== call.plugin ||
          binding.run.id !== call.run?.id ||
          binding.run.attempt !== call.run?.attempt ||
          binding.step?.slug !== call.run?.step)
      ) {
        throw new KodelError("PLUGIN_NO_RUN", `the call is not bound to run ${binding.run.id}`);
      }
      const named = runParamsFromArgs(method, params.args ?? []);
      if ("problem" in named) throw new KodelError("INVALID_ARGUMENTS", named.problem);
      // What the call wrote or pushed is the call's: marked on it for the run's journal (`plugin_call`).
      const effects = call.effects;
      const marked: RunBinding | undefined =
        binding === undefined || effects === undefined
          ? binding
          : {
              ...binding,
              onAction: async (action) => {
                if (action.kind === "push") effects.pushed = true;
                else effects.wrote = true;
                await binding.onAction?.(action);
              },
            };
      const answer = await callRun(marked, method, named.params, call.signal);
      switch (method) {
        case "host.run.diff": {
          const d = answer as { diff: string; hidden: string[] };
          return diffWithHidden(d.diff, d.hidden);
        }
        case "host.run.write":
        case "host.run.apply":
          return null;
        default:
          return answer;
      }
    };
  }
  return methods;
}

/** `ctx.run` as the call's `ctx` carries it to the process. */
export const runWireOf = (info: RunInfo): RunWire => ({
  id: info.id,
  attempt: info.attempt,
  ...(info.round === undefined ? {} : { round: info.round }),
  ...(info.task === undefined ? {} : { task: info.task }),
  repos: info.repos.map((r) => ({
    name: r.name,
    branch: r.branch ?? "",
    base: r.base ?? "",
    head: r.head ?? "",
    ...(r.remote === undefined ? {} : { remote: r.remote }),
  })),
});

/**
 * The working copies of a run, from where the node works it (`RunHostContext`): each clone of a workspace of several
 * repositories, by its name in the project's catalog; else the run's worktree, named after the project's folder. A
 * working copy is the top of its repository, so a plugin's paths are the repository's.
 */
export async function runReposOf(
  ctx: RunHostContext,
  projectRoot: string,
  env: Record<string, string | undefined> = process.env,
): Promise<RunRepoBinding[]> {
  if (ctx.repos !== undefined && ctx.repos.length > 0) {
    return ctx.repos.map((r) => ({
      name: r.name,
      dir: r.clone,
      branch: r.branch,
      ...(r.baseCommit === undefined ? {} : { base: r.baseCommit }),
      clone: true,
      // The catalog's URL of the clone: the node's record, never the clone's own configuration.
      ...(r.url === undefined || r.url === "" ? {} : { remote: r.url }),
    }));
  }
  const remote = await projectRemote(projectRoot, env);
  const pushUrl = await projectRemote(projectRoot, env, undefined, { push: true });
  const top = await gitIn(ctx.cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  const dir = top?.code === 0 ? top.stdout.toString("utf8").trim() : ctx.cwd;
  return [
    {
      name: basename(projectRoot),
      dir,
      ...(ctx.branch === undefined ? {} : { branch: ctx.branch }),
      ...(ctx.baseCommit === undefined ? {} : { base: ctx.baseCommit }),
      ...(remote === undefined ? {} : { remote }),
      ...(pushUrl === undefined || pushUrl === remote ? {} : { pushUrl }),
    },
  ];
}
