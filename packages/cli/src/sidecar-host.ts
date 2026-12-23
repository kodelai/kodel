/**
 * `kodel sidecar-host`: the process that runs a plugin's sidecar for a workspace (`sidecar.scope: "workspace"`,
 * docs/plugins.md, "A workspace's sidecar"). A session's server starts it, detached, when its first call needs it;
 * it serves every session of the workspace and the person's window, and stops by the plugin's `lifetime`.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveBase } from "@kodel-ai/local";

/** What a session's server starts the host with. */
export interface SidecarHostStart {
  root: string;
  connector: string;
  workspace: string;
  key: string;
  /** The plugin's `sidecar.lifetime`, as its manifest declares it (the host clamps it to the node's limit). */
  lifetime?: { idle_stop_s: number; keep_while: readonly string[] };
}

/** Starts the host, detached from the session that needs it: it outlives that session. */
export function spawnSidecarHost(
  start: SidecarHostStart,
  environment: Record<string, string | undefined>,
): void {
  const script = process.argv[1];
  if (script === undefined) return;
  // The host is no agent's: what marks a session's server is not passed on.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(environment)) {
    if (v === undefined || k === "KODEL_SIDECAR_SESSION") continue;
    env[k] = v;
  }
  if (start.lifetime !== undefined) env.KODEL_SIDECAR_LIFETIME = JSON.stringify(start.lifetime);
  // What it says goes to a log beside its record: a host that does not start says why there.
  const dir = join(
    resolveBase(environment),
    "run",
    String(typeof process.getuid === "function" ? process.getuid() : 0),
    "sidecars",
  );
  let log: number | "ignore" = "ignore";
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    log = openSync(join(dir, `${start.key}.log`), "a", 0o600);
  } catch {
    log = "ignore";
  }
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      script,
      "sidecar-host",
      // Not `--root`: the program's own option of that name would take it.
      "--checkout",
      start.root,
      "--connector",
      start.connector,
      "--workspace",
      start.workspace,
      "--key",
      start.key,
    ],
    { detached: true, stdio: ["ignore", log, log], env, cwd: start.workspace },
  );
  child.unref();
  if (typeof log === "number") closeSync(log);
}

/** The workspace's working copy as one name: two sessions of it reach one host. */
export function workspaceOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Runs the host until it stops. */
export async function serveSidecarHost(
  start: SidecarHostStart,
  environment: Record<string, string | undefined>,
  build: string,
  log: (line: string) => void,
): Promise<void> {
  const { connectorPlace, readSidecarHost, Screen, SidecarHostServer, sidecarHostKey } =
    await import("@kodel-ai/local");
  const { SIDECAR_LIFETIME_DEFAULT, SIDECAR_LIFETIME_LIMITS } = await import(
    "@kodel-ai/pipeline-core/plugins"
  );
  const workspace = workspaceOf(start.workspace);
  let server: InstanceType<typeof SidecarHostServer> | undefined;
  const screen = new Screen(start.connector, {
    shared: true,
    sink: (_plugin, msg, to) => server?.screenSink(msg, to),
  });
  const place = await connectorPlace(start.root, environment, {
    sidecar: {
      session: `ws-${start.key}`,
      workspace,
      inRun: false,
      host: { screen, key: start.key },
      // What only the session of a call can do goes back to it.
      attach: async (run, file, from) =>
        (await server?.askSession(from, "attach", {
          run,
          file: {
            name: file.name,
            mime: file.mime,
            bytes: Buffer.from(file.bytes).toString("base64"),
          },
        })) as { id: string },
      ask: async (run, request, from) => {
        await server?.askSession(from, "ask", { run, request });
      },
    },
  });
  if (sidecarHostKey(place.project, workspace, start.connector) !== start.key) {
    throw new Error("the host's key does not name this workspace and connector");
  }
  // Another host of the key runs: this one goes.
  const running = await readSidecarHost(place.base, start.key);
  if (running !== undefined) {
    try {
      process.kill(running.pid, 0);
      if (running.pid !== process.pid) return;
    } catch {
      // a host that died: this one takes its place
    }
  }
  const lifetime = lifetimeOf({
    fallback: SIDECAR_LIFETIME_DEFAULT,
    limits: SIDECAR_LIFETIME_LIMITS,
    environment,
  });
  server = new SidecarHostServer({
    base: place.base,
    key: start.key,
    connector: start.connector,
    project: place.project,
    workspace,
    build,
    screen,
    lifetime,
    onLog: log,
    sidecar: () =>
      place.source.workspaceSidecar(start.connector, place.scope, {
        signal: AbortSignal.timeout(60_000),
      }),
  });
  await server.start();
  const stop = () => void server?.stop("the host was told to stop");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await server.stopped;
}

type Keep = "session" | "watched" | "held" | "asked";

/** The plugin's lifetime, clamped to the node's limit (`KODEL_SIDECAR_IDLE_MAX_S`). */
function lifetimeOf(o: {
  fallback: { idle_stop_s: number; keep_while: readonly Keep[] };
  limits: { idle_min_s: number; idle_max_s: number };
  environment: Record<string, string | undefined>;
}): { idle_stop_s: number; keep_while: readonly Keep[] } {
  const declared = o.environment.KODEL_SIDECAR_LIFETIME;
  let life = o.fallback;
  if (declared !== undefined && declared !== "") {
    try {
      const parsed = JSON.parse(declared) as typeof life;
      const keeps = ["session", "watched", "held", "asked"];
      if (
        typeof parsed.idle_stop_s === "number" &&
        Array.isArray(parsed.keep_while) &&
        parsed.keep_while.every((k) => keeps.includes(k))
      )
        life = parsed;
    } catch {
      // the default
    }
  }
  const max = Number(o.environment.KODEL_SIDECAR_IDLE_MAX_S);
  const cap = Number.isInteger(max) && max >= o.limits.idle_min_s ? max : o.limits.idle_max_s;
  return {
    idle_stop_s: Math.max(o.limits.idle_min_s, Math.min(cap, life.idle_stop_s)),
    keep_while: life.keep_while,
  };
}
