/**
 * `ctx.run` inside a plugin process (plugin api 2, docs/plans/plugin_api_design.md, section 17): the run's working
 * copy, as the plugin's code sees it. Every method is one `host.run.*` call to the node, which checks it there; nothing
 * here decides what is allowed, so nothing here can be talked out of it.
 *
 * The host script builds one for a call the node bound to a run (it sends the run's fields with the call) and passes
 * `undefined` as `ctx.run` for every other call. Like `plugin-host.ts`, this file imports nothing and uses only
 * erasable TypeScript: Node runs it as it is in development, and the build bundles it into `kodel-plugin-host.js`.
 */

export interface RunRepo {
  name: string;
  branch?: string;
  base?: string;
  head?: string;
}

/** The run's fields the node sends with a bound call. */
export interface RunFields {
  id: string;
  attempt: number;
  round?: number;
  task?: string;
  repos: readonly RunRepo[];
}

export interface RunCallOptions {
  signal?: AbortSignal;
  /** The repository of the run, when it has several (`ctx.run.repos`). */
  repo?: string;
}

export interface RunContext extends Readonly<RunFields> {
  read(path: string, opts?: RunCallOptions): Promise<string>;
  files(glob: string, opts?: RunCallOptions & { ignored?: boolean }): Promise<string[]>;
  /** The run's changes against its base, for the files `read` reaches; the others are named in a first line. */
  diff(opts?: RunCallOptions): Promise<string>;
  exec(
    command: string | readonly string[],
    opts?: RunCallOptions & { timeout_s?: number },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  write(path: string, text: string, opts?: RunCallOptions): Promise<void>;
  apply(patch: string, opts?: RunCallOptions): Promise<void>;
  push(opts?: RunCallOptions): Promise<{ pushed: string }>;
  head(opts?: RunCallOptions): Promise<{ head: string; clean: boolean }>;
}

/** One call to the node, for the call this context belongs to; rejects with the node's error. */
export type RunCall = (
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

/** The line a `diff` begins with when files were left out of it: a diff reader skips it as a preamble. */
export const HIDDEN_PREFIX = "# kodel: hidden by permissions.read: ";

const withRepo = (params: Record<string, unknown>, opts: RunCallOptions | undefined) =>
  opts?.repo === undefined ? params : { ...params, repo: opts.repo };

export function makeRunContext(fields: RunFields, call: RunCall): RunContext {
  const repos = Object.freeze(fields.repos.map((r) => Object.freeze({ ...r })));
  const ask = (method: string, params: Record<string, unknown>, opts?: RunCallOptions) =>
    call(`host.run.${method}`, withRepo(params, opts), opts?.signal);
  const context: RunContext = {
    id: fields.id,
    attempt: fields.attempt,
    ...(fields.round === undefined ? {} : { round: fields.round }),
    ...(fields.task === undefined ? {} : { task: fields.task }),
    repos,
    read: async (path, opts) => (await ask("read", { path }, opts)) as string,
    files: async (glob, opts) =>
      (await ask(
        "files",
        opts?.ignored === undefined ? { glob } : { glob, ignored: opts.ignored },
        opts,
      )) as string[],
    diff: async (opts) => {
      const answer = (await ask("diff", {}, opts)) as { diff: string; hidden: string[] };
      return answer.hidden.length === 0
        ? answer.diff
        : `${HIDDEN_PREFIX}${answer.hidden.join(", ")}\n${answer.diff}`;
    },
    exec: async (command, opts) => {
      const params: Record<string, unknown> = {
        command: typeof command === "string" ? command : [...command],
      };
      if (opts?.timeout_s !== undefined) params.timeout_s = opts.timeout_s;
      const answer = (await ask("exec", params, opts)) as {
        code: number;
        stdout: string;
        stderr: string;
      };
      return { code: answer.code, stdout: answer.stdout, stderr: answer.stderr };
    },
    write: async (path, text, opts) => {
      await ask("write", { path, text }, opts);
    },
    apply: async (patch, opts) => {
      await ask("apply", { patch }, opts);
    },
    push: async (opts) => (await ask("push", {}, opts)) as { pushed: string },
    head: async (opts) => (await ask("head", {}, opts)) as { head: string; clean: boolean },
  };
  return Object.freeze(context);
}
