/**
 * What a workspace's docker sandbox needs before its first container (TASK-8K3T): its image pulled, and its own image
 * made by `before_clone`.
 *
 * - **Pull.** Through the `docker` client, with the person's own config (their `docker login` and credential store
 *   work as for any of their pulls). When the node has a sign-in for the registry the image names, the pull gets a
 *   config of its own that signs in to that host only, for as long as the pull lasts; the password never reaches a
 *   container, a log or another host.
 * - **The workspace's image.** `before_clone` runs as root in a container of its own made from the image (a root that
 *   can be written, limits, no gain of privileges, no folder of the node mounted), then `docker commit` keeps the
 *   result as `kodel-ws/<id>`. The workspace's containers start from that image with the hardening of every area
 *   (`docker-policy.ts`): the commands never run in them as root.
 *
 * Long steps run asynchronously; their output comes line by line to `onLine` and its end is kept for a failure.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DockerSandboxSettings, POST_SETUP_TIMEOUT_MS } from "@kodel-ai/pipeline-core";
import { dockerConfigFor, readRegistryCredentials, registryHostOf } from "../registry-credentials";
import { makeRealDir } from "./disk";
import { dockerClientEnv } from "./docker";
import { assertImageName, assertMemory, LABEL_OWNER, ownerLabel, shortHash } from "./docker-policy";

/** The label of a preparation's container: the node it is of. */
export const LABEL_PREP = "kodel.prep";
/** The label of a workspace's own image: the workspace it is of. */
export const LABEL_WORKSPACE = "kodel.workspace";
/** The repository of the workspaces' own images. */
export const WORKSPACE_IMAGE_REPO = "kodel-ws";
/** A pull may take this long. */
export const PULL_TIMEOUT_MS = 30 * 60_000;
/** All of a preparation (every command of `before_clone` and the commit) may take this long. */
export const PREPARE_TIMEOUT_MS = 2 * 60 * 60_000;
/** A preparation's container older than this is a leftover of a node that died: the sweep removes it. */
export const PREP_LEFTOVER_MS = PREPARE_TIMEOUT_MS + 30 * 60_000;

const SLEEP_SCRIPT = 'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done';
const TAIL_BYTES = 16 * 1024;

export interface DockerStepResult {
  code: number | null;
  /** The end of what it wrote (stdout and stderr, in order). */
  tail: string;
  timedOut: boolean;
}

/** One `docker` command, its output line by line. Tests replace it. */
export type DockerStep = (
  args: readonly string[],
  opts: { env: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void },
) => Promise<DockerStepResult>;

export const runDockerStep =
  (docker = "docker"): DockerStep =>
  (args, opts) =>
    new Promise((resolve) => {
      const child = spawn(docker, args as string[], {
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let tail = "";
      let carry = "";
      let timedOut = false;
      const take = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        tail = (tail + text).slice(-TAIL_BYTES);
        if (opts.onLine === undefined) return;
        const parts = (carry + text).split(/\r?\n|\r/);
        carry = parts.pop() ?? "";
        for (const line of parts) if (line !== "") opts.onLine(line);
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs);
      timer.unref();
      const end = (code: number | null) => {
        clearTimeout(timer);
        if (carry !== "" && opts.onLine !== undefined) opts.onLine(carry);
        resolve({ code, tail, timedOut });
      };
      child.on("error", (error) => {
        tail = `${tail}${error.message}`.slice(-TAIL_BYTES);
        end(127);
      });
      child.on("close", (code) => end(code));
    });

export interface PrepareDeps {
  step?: DockerStep;
  env?: NodeJS.ProcessEnv;
  /** The docker host of the person's current context (`docker context inspect`); tests set it. */
  contextHost?: () => string | undefined;
}

/** A failure of a step, its output already redacted by the caller's `redact`. */
export class DockerPrepareError extends Error {
  constructor(
    message: string,
    readonly tail: string,
  ) {
    super(message);
  }
}

const currentContextHost = (env: Record<string, string>): string | undefined => {
  const r = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
    encoding: "utf8",
    env,
    timeout: 15_000,
  });
  const host = (r.stdout ?? "").trim();
  return r.status === 0 && host !== "" ? host : undefined;
};

/** Layers of a pull, as `docker pull` without a terminal says them: `<id>: Pull complete`, `<id>: Already exists`. */
export function pullProgress(): {
  line(line: string): { done: number; total: number } | undefined;
} {
  const seen = new Set<string>();
  const done = new Set<string>();
  return {
    line(line) {
      const m = /^([0-9a-f]{12}): (.+)$/.exec(line.trim());
      if (m === null) return undefined;
      const [, id, what] = m as unknown as [string, string, string];
      seen.add(id);
      if (/^(Pull complete|Already exists)/.test(what)) done.add(id);
      return { done: done.size, total: seen.size };
    },
  };
}

export interface PullInput {
  stateBase: string;
  image: string;
  /** `missing`: only when the node lacks it. */
  policy: "always" | "missing";
  redact?: (text: string) => string;
  onLine?: (line: string) => void;
  onProgress?: (layers: { done: number; total: number }) => void;
}

/** Pulls an image as a setup asks; `pulled: false` when it was there and `missing` asked no more. Throws on a failure. */
export async function pullImage(
  input: PullInput,
  deps: PrepareDeps = {},
): Promise<{ pulled: boolean }> {
  assertImageName(input.image);
  const step = deps.step ?? runDockerStep();
  const env = dockerClientEnv(deps.env ?? process.env);
  const redact = input.redact ?? ((t: string) => t);
  if (input.policy === "missing") {
    const there = await step(["image", "inspect", "--format", "{{.Id}}", input.image], {
      env,
      timeoutMs: 15_000,
    });
    if (there.code === 0) return { pulled: false };
  }
  const host = registryHostOf(input.image);
  const credential = (await readRegistryCredentials(input.stateBase))[host];
  let configDir: string | undefined;
  const pullEnv = { ...env };
  if (credential !== undefined) {
    // The person's context names their daemon in their config: it is found first, since the pull's own config has
    // only the sign-in.
    if (pullEnv.DOCKER_HOST === undefined) {
      const daemon = (deps.contextHost ?? (() => currentContextHost(env)))();
      if (daemon !== undefined) pullEnv.DOCKER_HOST = daemon;
    }
    const parent = join(input.stateBase, "sandbox", "docker-config");
    makeRealDir(input.stateBase, parent);
    configDir = mkdtempSync(join(parent, "pull-"));
    writeFileSync(join(configDir, "config.json"), dockerConfigFor(host, credential), {
      mode: 0o600,
    });
    pullEnv.DOCKER_CONFIG = configDir;
    delete pullEnv.DOCKER_CONTEXT;
  }
  const progress = pullProgress();
  try {
    const r = await step(["pull", input.image], {
      env: pullEnv,
      timeoutMs: PULL_TIMEOUT_MS,
      onLine: (line) => {
        input.onLine?.(redact(line));
        const p = progress.line(line);
        if (p !== undefined) input.onProgress?.(p);
      },
    });
    if (r.code !== 0) {
      const tail = redact(r.tail.trim().slice(-2_000));
      const why = r.timedOut ? "timed out" : `exited ${r.code}`;
      const hint = /unauthorized|denied|authentication required/i.test(r.tail)
        ? credential === undefined
          ? `; sign the node in to ${host} (Settings › Workspaces, Registry sign-in)`
          : `; the node's sign-in to ${host} was refused: sign in again`
        : "";
      throw new DockerPrepareError(`docker pull ${input.image} ${why}${hint}`, tail);
    }
    return { pulled: true };
  } finally {
    if (configDir !== undefined) rmSync(configDir, { recursive: true, force: true });
  }
}

export interface PrepareImageInput {
  stateBase: string;
  workspaceId: string;
  docker: DockerSandboxSettings;
  commands: readonly string[];
  redact?: (text: string) => string;
  onCommand?: (index: number, state: "running" | "done" | "failed", exit?: number) => void;
  onLine?: (line: string) => void;
}

/** The name of a workspace's own image. */
export const workspaceImageOf = (workspaceId: string): string =>
  `${WORKSPACE_IMAGE_REPO}/${workspaceId.toLowerCase()}:prepared`;

/** Runs `before_clone` in a container of its own and keeps the result as the workspace's image; answers its name. */
export async function prepareWorkspaceImage(
  input: PrepareImageInput,
  deps: PrepareDeps = {},
): Promise<string> {
  assertImageName(input.docker.image);
  const step = deps.step ?? runDockerStep();
  const env = dockerClientEnv(deps.env ?? process.env);
  const redact = input.redact ?? ((t: string) => t);
  const owner = ownerLabel(input.stateBase);
  const name = `kodel-prep-${shortHash(input.workspaceId)}`;
  const image = workspaceImageOf(input.workspaceId);
  const limited = input.docker.limits !== "off";
  if (limited) assertMemory(input.docker.memory);
  const started = Date.now();
  const left = () => Math.max(1_000, PREPARE_TIMEOUT_MS - (Date.now() - started));
  const quiet = { env, timeoutMs: 60_000 };
  await step(["rm", "-f", name], quiet);
  try {
    const run = await step(
      [
        "run",
        "-d",
        "--init",
        "--name",
        name,
        "--label",
        `${LABEL_PREP}=${owner}`,
        "--label",
        `${LABEL_WORKSPACE}=${input.workspaceId}`,
        "--security-opt=no-new-privileges",
        "--user",
        "0:0",
        "--pids-limit",
        String(input.docker.pids),
        ...(limited
          ? [
              "--memory",
              input.docker.memory,
              "--memory-swap",
              input.docker.memory,
              "--cpus",
              String(input.docker.cpus),
            ]
          : []),
        "--entrypoint",
        "sh",
        input.docker.image,
        "-c",
        SLEEP_SCRIPT,
      ],
      { env, timeoutMs: 120_000 },
    );
    if (run.code !== 0) {
      throw new DockerPrepareError(
        `the container for before_clone did not start (exit ${run.code})`,
        redact(run.tail.trim().slice(-2_000)),
      );
    }
    for (const [index, command] of input.commands.entries()) {
      input.onCommand?.(index, "running");
      input.onLine?.(redact(`$ ${command}`));
      const r = await step(["exec", "-u", "0", "-w", "/", name, "sh", "-c", command], {
        env,
        timeoutMs: Math.min(POST_SETUP_TIMEOUT_MS, left()),
        onLine: (line) => input.onLine?.(redact(line)),
      });
      if (r.code !== 0) {
        input.onCommand?.(index, "failed", r.code ?? undefined);
        const why = r.timedOut ? "timed out" : `exited ${r.code}`;
        throw new DockerPrepareError(
          redact(`before_clone "${command.slice(0, 200)}" ${why}`),
          redact(r.tail.trim().slice(-2_000)),
        );
      }
      input.onCommand?.(index, "done", 0);
    }
    const commit = await step(
      [
        "commit",
        "--change",
        `LABEL ${LABEL_OWNER}=${owner}`,
        "--change",
        `LABEL ${LABEL_WORKSPACE}=${input.workspaceId}`,
        name,
        image,
      ],
      { env, timeoutMs: Math.max(left(), 10 * 60_000) },
    );
    if (commit.code !== 0) {
      throw new DockerPrepareError(
        `the workspace's image could not be kept (docker commit exited ${commit.code})`,
        redact(commit.tail.trim().slice(-2_000)),
      );
    }
    return image;
  } finally {
    await step(["rm", "-f", name], quiet);
  }
}

/** Removes a workspace's own image; nothing when it is not there. */
export async function removeWorkspaceImage(image: string, deps: PrepareDeps = {}): Promise<void> {
  if (!image.startsWith(`${WORKSPACE_IMAGE_REPO}/`)) return;
  const step = deps.step ?? runDockerStep();
  await step(["rmi", "-f", image], {
    env: dockerClientEnv(deps.env ?? process.env),
    timeoutMs: 120_000,
  });
}
