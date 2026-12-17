/**
 * The node's sandbox and its projects' workspace setups as the window manages them (TASK-8K3T, `docs/sandbox.md`,
 * `docs/workspaces.md`): the mode, the default image and the shared folders of `executor.sandbox`; the node's sign-ins
 * to image registries; the setups of a project; the log of a workspace's preparation. Every call is a person's (a
 * paired device, `auth: device`): no agent tool reaches any of them. `available` is never changed from here: only on
 * the node's machine.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assertRegistryHost,
  DOCKER_HUB,
  detectDiskBackend,
  dockerClientEnv,
  engineSignedIn,
  listWorkspaceRecords,
  nodeProjectFolder,
  readRegistry,
  readSetupLog,
  readWorkspaceRecord,
  readWorkspaceTemplates,
  registryCredentialViews,
  removeRegistryCredential,
  removeWorkspaceSetup,
  SANDBOX_ENGINES,
  setSandboxSettings,
  writeRegistryCredential,
  writeWorkspaceSetup,
} from "@kodel-ai/local";
import type {
  NodeSandboxView,
  RegistryView,
  SandboxBackendView,
  WorkspaceSetupLogView,
  WorkspaceSetupView,
} from "@kodel-ai/node-client";
import {
  availableModesOf,
  DOCKER_SANDBOX_DEFAULTS,
  KodelError,
  parseWorkspaceSetup,
  pinnedSetupOf,
  resolveWorkspaceSandbox,
  SANDBOX_ENV,
  SANDBOX_MODES,
  type SandboxMode,
  sandboxModeFromEnv,
  TEMPLATE_SLUG,
  type WorkspaceSetup,
} from "@kodel-ai/pipeline-core";
import { type Registry, sandboxOf } from "@kodel-ai/pipeline-core/node";
import type { AdminResult } from "./admin";

export interface NodeSandbox {
  view(): Promise<AdminResult<{ sandbox: NodeSandboxView }>>;
  set(patch: SandboxPatch): Promise<AdminResult<{ sandbox: NodeSandboxView }>>;
  registries(): Promise<AdminResult<{ registries: RegistryView[] }>>;
  /** Tries the sign-in with docker first; only one that works is kept. `by`: `local` or `device <id>`. */
  signIn(
    host: string,
    username: string,
    password: string,
    by: string,
  ): Promise<AdminResult<{ registry: RegistryView }>>;
  signOut(host: string): Promise<AdminResult<{ removed: boolean }>>;
  setups(project: string): Promise<AdminResult<{ setups: WorkspaceSetupView[] }>>;
  /** `create`: a new slug; otherwise the setup of `slug` is replaced. */
  putSetup(
    project: string,
    setup: unknown,
    target: { create: true } | { slug: string },
  ): Promise<AdminResult<{ setup: WorkspaceSetupView }>>;
  removeSetup(project: string, slug: string): Promise<AdminResult<{ removed: boolean }>>;
  setupLog(
    project: string,
    workspace: string,
    tail?: number,
  ): Promise<AdminResult<WorkspaceSetupLogView>>;
}

export interface SandboxPatch {
  mode?: SandboxMode;
  docker_image?: string | null;
  read_paths?: string[];
  write_paths?: string[];
  workspace_paths?: string[];
}

export interface NodeSandboxOptions {
  base: string;
  env: Record<string, string | undefined>;
  /** After a registry's sign-in changes: the node's redaction takes the password at once. */
  secretsChanged?: () => Promise<void>;
  /** One `docker` command (tests replace it). */
  docker?: (
    args: readonly string[],
    opts: { env: Record<string, string>; input?: string },
  ) => { code: number | null; stdout: string; stderr: string };
}

const STATUS: Partial<Record<string, number>> = {
  INVALID_ARGUMENTS: 400,
  CONFIG_INVALID: 422,
  UNSUPPORTED_FORMAT: 422,
  SANDBOX_MODE_UNAVAILABLE: 422,
  STATE_LOCKED: 409,
};

const refused = (status: number, code: string, message: string) => ({
  ok: false as const,
  status,
  code,
  message,
});

const failure = (e: unknown) => {
  if (e instanceof KodelError)
    return refused(STATUS[e.code] ?? 400, e.code.toLowerCase(), e.message);
  throw e;
};

const defaultDocker: NonNullable<NodeSandboxOptions["docker"]> = (args, opts) => {
  const r = spawnSync("docker", args as string[], {
    encoding: "utf8",
    env: opts.env,
    timeout: 60_000,
    ...(opts.input === undefined ? {} : { input: opts.input }),
  });
  return {
    code: r.status,
    stdout: r.stdout ?? "",
    stderr: `${r.stderr ?? ""}${r.error ? r.error.message : ""}`,
  };
};

export function nodeSandbox(options: NodeSandboxOptions): NodeSandbox {
  const { base, env } = options;
  const docker = options.docker ?? defaultDocker;
  const clientEnv = () => dockerClientEnv(env as NodeJS.ProcessEnv);

  const registry = async (): Promise<Registry> => readRegistry(base);

  const backends = (image: string | undefined): SandboxBackendView[] => {
    const disk = detectDiskBackend();
    const version = docker(["version", "--format", "{{.Server.Version}}"], { env: clientEnv() });
    const answering = version.code === 0 && version.stdout.trim() !== "";
    let dockerView: SandboxBackendView;
    if (!answering) {
      dockerView = {
        mode: "docker",
        ok: false,
        reason: "Docker does not answer on the node's machine",
        hint: "start Docker (Docker Desktop, OrbStack, Colima or dockerd)",
      };
    } else if (image === undefined) {
      dockerView = {
        mode: "docker",
        ok: true,
        backend: "docker",
        version: version.stdout.trim(),
        hint: "name a default image, or one in each workspace setup",
      };
    } else {
      dockerView = { mode: "docker", ok: true, backend: "docker", version: version.stdout.trim() };
    }
    return [
      { mode: "none", ok: true },
      disk.ok
        ? { mode: "disk", ok: true, backend: disk.kind }
        : { mode: "disk", ok: false, reason: disk.reason, hint: disk.hint },
      dockerView,
    ];
  };

  const viewOf = (read: Registry): NodeSandboxView => {
    const s = sandboxOf(read);
    let overridden: SandboxMode | undefined;
    try {
      overridden = sandboxModeFromEnv(env[SANDBOX_ENV]);
    } catch {
      overridden = undefined;
    }
    return {
      mode: s.mode,
      available: availableModesOf(s),
      ...(overridden === undefined || overridden === s.mode ? {} : { overridden }),
      ...(s.docker === undefined ? {} : { docker_image: s.docker.image }),
      read_paths: [...s.read_paths],
      write_paths: [...s.write_paths],
      workspace_paths: [...(s.workspace_paths ?? [])],
      backends: backends(s.docker?.image),
      engines: SANDBOX_ENGINES.map((engine) => ({
        engine,
        signed_in: engineSignedIn(base, engine, env),
      })),
    };
  };

  /** The project's checkout and its folder under the state base; `undefined` for an id the node does not have. */
  const projectOf = async (id: string) => {
    const entry = (await registry()).projects.find((p) => p.id === id);
    return entry === undefined
      ? undefined
      : { path: entry.path, folder: nodeProjectFolder(base, id) };
  };
  const NO_PROJECT = refused(404, "unknown_project", "No project is served under this id.");

  const setupViews = (path: string, setups: WorkspaceSetup[]): WorkspaceSetupView[] => {
    const records = listWorkspaceRecords(base, path);
    return setups.map((setup) => {
      const mine = records.filter((r) => r.template === setup.slug);
      const live = mine.filter((r) => r.status === "preparing" || r.status === "ready").length;
      const spans = mine
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, 5)
        .map((r) =>
          (r.setup ?? [])
            .filter((st) => st.stage === "before_clone" && st.started_at && st.ended_at)
            .reduce(
              (sum, st) =>
                sum + (Date.parse(st.ended_at as string) - Date.parse(st.started_at as string)),
              0,
            ),
        )
        .filter((ms) => ms > 0);
      const avg =
        spans.length === 0
          ? undefined
          : Math.round(spans.reduce((a, b) => a + b, 0) / spans.length / 1000);
      return { setup, workspaces: live, ...(avg === undefined ? {} : { before_clone_s: avg }) };
    });
  };

  /** A setup's volumes are checked against the node's shared folders now, as a start would check them. */
  const checkAgainstNode = (setup: WorkspaceSetup, read: Registry) => {
    const node = sandboxOf(read);
    const pinned = pinnedSetupOf(setup, undefined);
    for (const mode of ["disk", "docker"] as const) {
      if (pinned[mode] === undefined) continue;
      // The image may come from the Default or the node later: only the folders are checked here.
      resolveWorkspaceSandbox({
        node: { ...node, docker: node.docker ?? { ...DOCKER_SANDBOX_DEFAULTS, image: "any:1" } },
        pinned,
        envMode: mode,
        slug: setup.slug,
      });
    }
  };

  return {
    async view() {
      try {
        return { ok: true, sandbox: viewOf(await registry()) };
      } catch (e) {
        return failure(e);
      }
    },

    async set(patch) {
      try {
        const read = await registry();
        if (patch.mode !== undefined) {
          if (!(SANDBOX_MODES as readonly string[]).includes(patch.mode)) {
            return refused(
              400,
              "bad_request",
              `${JSON.stringify(patch.mode)} is not a sandbox mode`,
            );
          }
          const allowed = availableModesOf(sandboxOf(read));
          if (patch.mode !== sandboxOf(read).mode && !allowed.includes(patch.mode)) {
            return refused(
              422,
              "sandbox_mode_unavailable",
              `${patch.mode} is not among the modes this node allows (${allowed.join(", ")}): add it to executor.sandbox.available on the node's machine`,
            );
          }
        }
        const written = await setSandboxSettings(base, patch);
        return { ok: true, sandbox: viewOf(written) };
      } catch (e) {
        return failure(e);
      }
    },

    async registries() {
      try {
        return { ok: true, registries: await registryCredentialViews(base) };
      } catch (e) {
        return failure(e);
      }
    },

    async signIn(hostIn, username, password, by) {
      try {
        const host = assertRegistryHost(hostIn);
        if (username.trim() === "" || password === "") {
          return refused(400, "bad_request", "A registry sign-in needs a user and a password.");
        }
        // Tried with a client config of its own, thrown away after: the person's own config is not touched.
        const dir = mkdtempSync(join(base, "sandbox-login-"));
        try {
          const run = docker(
            ["login", ...(host === DOCKER_HUB ? [] : [host]), "-u", username, "--password-stdin"],
            { env: { ...clientEnv(), DOCKER_CONFIG: dir }, input: password },
          );
          if (run.code !== 0) {
            const said = `${run.stderr}${run.stdout}`
              .split(password)
              .join("[REDACTED]")
              .trim()
              .slice(-300);
            return refused(422, "registry_sign_in_refused", `${host} refused the sign-in: ${said}`);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        const set_at = Date.now();
        await writeRegistryCredential(base, host, { username, password, set_by: by, set_at });
        await options.secretsChanged?.();
        return { ok: true, registry: { host, username, set_by: by, set_at } };
      } catch (e) {
        return failure(e);
      }
    },

    async signOut(host) {
      try {
        const removed = await removeRegistryCredential(base, host);
        await options.secretsChanged?.();
        return { ok: true, removed };
      } catch (e) {
        return failure(e);
      }
    },

    async setups(id) {
      try {
        const p = await projectOf(id);
        if (p === undefined) return NO_PROJECT;
        return { ok: true, setups: setupViews(p.path, readWorkspaceTemplates(base, p.folder)) };
      } catch (e) {
        return failure(e);
      }
    },

    async putSetup(id, raw, target) {
      try {
        const p = await projectOf(id);
        if (p === undefined) return NO_PROJECT;
        const setup = parseWorkspaceSetup(raw, "the workspace setup");
        if (!TEMPLATE_SLUG.test(setup.slug)) {
          return refused(422, "config_invalid", "the setup's slug is not a slug");
        }
        const existing = readWorkspaceTemplates(base, p.folder);
        if ("create" in target) {
          if (existing.some((s) => s.slug === setup.slug)) {
            return refused(409, "setup_exists", `There is a setup ${setup.slug} already.`);
          }
        } else {
          if (target.slug !== setup.slug) {
            return refused(422, "config_invalid", "a setup's slug does not change: make a new one");
          }
          if (!existing.some((s) => s.slug === setup.slug)) {
            return refused(404, "setup_not_found", "No such workspace setup.");
          }
        }
        checkAgainstNode(setup, await registry());
        writeWorkspaceSetup(base, p.folder, setup);
        const [view] = setupViews(p.path, [setup]);
        return { ok: true, setup: view as WorkspaceSetupView };
      } catch (e) {
        return failure(e);
      }
    },

    async removeSetup(id, slug) {
      try {
        const p = await projectOf(id);
        if (p === undefined) return NO_PROJECT;
        if (!removeWorkspaceSetup(base, p.folder, slug)) {
          return refused(404, "setup_not_found", "No such workspace setup.");
        }
        return { ok: true, removed: true };
      } catch (e) {
        return failure(e);
      }
    },

    async setupLog(id, workspace, tail) {
      try {
        const p = await projectOf(id);
        if (p === undefined) return NO_PROJECT;
        const record = readWorkspaceRecord(base, workspace);
        const same =
          record !== undefined &&
          listWorkspaceRecords(base, p.path).some((r) => r.id === record.id);
        if (!same) return refused(404, "workspace_not_found", "No such workspace in this project.");
        return { ok: true, log: readSetupLog(base, workspace, tail) };
      } catch (e) {
        return failure(e);
      }
    },
  };
}
