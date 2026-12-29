/**
 * The sandbox of what a node starts (TASK-M4CA): the agents' engines, the commands and the checks of a run, the
 * commands a manager runs in a working copy. Ported from the runner of Kodel Server (its `sandbox/` module).
 *
 * The engine only knows the vocabulary: the modes, what each mode isolates and what one start asks for. Wrapping a
 * start (a Seatbelt profile, a bubblewrap argv, a container) is an effect and lives in `@kodel-ai/local`, behind
 * `ProcessSandbox`, so a server can bring its own.
 *
 * - `none`: no isolation, the process runs with the node's rights, as before.
 * - `disk`: the file system only (macOS Seatbelt, Linux bubblewrap): the process writes its working copy and a
 *   private home, and reads neither the person's home nor the node's state base. Network and processes are not
 *   isolated.
 * - `docker`: one container per working copy, with limits on memory, processes and CPU.
 */

export const SANDBOX_MODES = ["none", "disk", "docker"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/** The mode a node uses when the person set none (`executor.sandbox` of the registry absent). */
export const DEFAULT_SANDBOX_MODE: SandboxMode = "disk";

/** What a mode isolates: said honestly, so a reader of the readiness or a test does not assume more. */
export interface SandboxCapabilities {
  isolatesFs: boolean;
  isolatesNet: boolean;
  limitsResources: boolean;
}

export const SANDBOX_CAPABILITIES: Readonly<Record<SandboxMode, SandboxCapabilities>> = {
  none: { isolatesFs: false, isolatesNet: false, limitsResources: false },
  disk: { isolatesFs: true, isolatesNet: false, limitsResources: false },
  docker: { isolatesFs: true, isolatesNet: false, limitsResources: true },
};

/** One start, before the sandbox. */
export interface SandboxSpawn {
  /** The program and its arguments; a shell line is `["/bin/sh", "-c", line]`. */
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * The working copy the process works in and may write: a run's worktree, a session's, the main checkout of a run
   * that has none. `cwd` must be inside it.
   */
  area: string;
  /** The engine this process is (its own sign-in folder is opened); absent for a command or a check. */
  engine?: string;
  /**
   * The process runs on a terminal (a person's shell in a workspace, TASK-7GGE): the sandbox keeps it one. `docker`
   * asks its exec for a terminal of its own (`-t`); the others run the process on the terminal they are given.
   */
  tty?: boolean;
  /**
   * Programs the person configured that this start runs (the Node of a plugin, `KODEL_NODE`, a connector's command):
   * absolute paths, which the sandbox shows read-only where it would hide them (a Node with its install folder). Only a
   * program kodel or the person chose, never a path an agent or a plugin names.
   */
  programs?: readonly string[];
  /**
   * Folders kodel made that this start reads and nothing else does: a plugin sidecar's install (Chromium), in the state
   * base under `plugins/install`. Read only. A sandbox that cannot open one refuses the start.
   */
  installs?: readonly string[];
  /**
   * The container of a plugin's sidecar in the `docker` sandbox (`docs/plugins.md`, "A sidecar"): its own image, pinned
   * by its digest, in the network of the agent's container (`--network container:<the agent's>`, so the agent's loopback
   * and dev server are its), with the agent's working copy mounted. Its processes and environment stay its own. Other
   * sandboxes ignore it.
   */
  sidecar?: {
    image: string;
    /** The area of the agent's session: its container's network is the sidecar's. */
    agentArea: string;
    /** The agent's working copy, mounted read-write at its own path. */
    workspace: string;
  };
}

/** What to start in place of the spec. */
export interface SandboxedSpawn {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * The one seam of every start: the places that start a process know no mode, they ask `wrap` for what to start.
 * `none` returns the spec as it is.
 */
export interface ProcessSandbox {
  readonly mode: SandboxMode;
  readonly capabilities: SandboxCapabilities;
  wrap(spec: SandboxSpawn): SandboxedSpawn;
  /**
   * Where the worker's MCP endpoint (served by the session's holder, outside the sandbox) listens on the host, and the
   * host name the sandboxed engine reaches it by: the loopback for `none` and `disk`; for `docker` the address of the
   * host on the containers' network and `host.docker.internal`.
   */
  endpoint(area: string): { listen: string; connect: string };
  /** The home folder an area's processes get, as the host sees it. Absent: the person's own (`none`). */
  home?(area: string): string;
  /** Releases what the sandbox keeps for an area (a container, a private home), whoever still uses it. */
  release(area: string): Promise<void>;
  /**
   * Holds what the sandbox keeps for an area while a session works there: released with the last holder, so a session
   * that ends never pulls the container from under another one in the same area. Absent: nothing is kept per area
   * that a session would release.
   */
  hold?(area: string): Promise<{ release(): Promise<void> }>;
  /**
   * A port of the loopback INSIDE the sandbox, reached from the host (an engine that serves its protocol there:
   * codex's app-server, opencode's server): the port on the host's loopback that leads to it. Absent: the sandbox
   * shares the host's loopback (`none`, `disk`) and the port is the same.
   */
  reach?(area: string, port: number): Promise<{ port: number; close(): void }>;
}

/** The person's settings of the sandbox, as the registry keeps them (`executor.sandbox`). */
export interface SandboxSettings {
  mode: SandboxMode;
  /** The modes the person allows on this node (`executor.sandbox.available`, TASK-8K3T); absent: all. */
  available?: SandboxMode[];
  /** Folders opened read-only to every sandboxed process (a toolchain outside the system folders). */
  read_paths: string[];
  /** Folders opened read-write (a shared cache); never the home folder or the state base. */
  write_paths: string[];
  docker?: DockerSandboxSettings;
  /**
   * Folders inside which a workspace setup may open folders of its own, its volumes (TASK-WS, TASK-8K3T,
   * `executor.sandbox.workspace_paths`): the person's caches, never the home folder or the state base.
   */
  workspace_paths?: string[];
  /**
   * Folders of the node opened to one workspace by its setup (TASK-8K3T): inside `workspace_paths`, checked when the
   * workspace starts (`resolveWorkspaceSandbox`).
   */
  volumes?: SandboxVolume[];
}

/** A folder of the node opened to a workspace: at the same path (disk) or at `to` inside its container (docker). */
export interface SandboxVolume {
  path: string;
  /** Where it appears inside a container; absent: the same path. */
  to?: string;
  access: "read" | "write";
}

export interface DockerSandboxSettings {
  /** The image every area runs in: the person's, never an agent's choice. */
  image: string;
  /** `--memory` of a container, as docker spells it (`4g`). */
  memory: string;
  /** `--pids-limit`. */
  pids: number;
  /** `--cpus`. */
  cpus: number;
  /** `off`: no `--memory` and no `--cpus` (the processes limit stays). Absent: the limits above. */
  limits?: "off";
  /** When the image is pulled: before each new workspace, or only when the node lacks it (the default). */
  pull?: "always" | "missing";
  /** Run as root in a copy of the image before the clone; the result is the workspace's own image (TASK-8K3T). */
  before_clone?: string[];
  /** The workspace's own image, made from `image` by `before_clone`: used in its place once it exists. */
  prepared_image?: string;
}

export const DOCKER_SANDBOX_DEFAULTS: Omit<DockerSandboxSettings, "image"> = {
  memory: "4g",
  pids: 1024,
  cpus: 2,
};

export const defaultSandboxSettings = (): SandboxSettings => ({
  mode: DEFAULT_SANDBOX_MODE,
  read_paths: [],
  write_paths: [],
});

/** The modes the person allows on a node: `executor.sandbox.available`, else all of them. */
export const availableModesOf = (settings: Pick<SandboxSettings, "available">): SandboxMode[] =>
  settings.available === undefined ? [...SANDBOX_MODES] : [...settings.available];

/**
 * Whether a start may use the node's mode: a mode the person took off `available` refuses new starts, while what
 * runs in it goes on. A mode set by `KODEL_SANDBOX` is the machine owner's own and is always allowed.
 */
export const modeAllowed = (
  settings: Pick<SandboxSettings, "mode" | "available">,
  envMode?: SandboxMode,
): boolean => envMode !== undefined || availableModesOf(settings).includes(settings.mode);

/** The environment variable that overrides the mode for one process (tests, a person trying `none` once). */
export const SANDBOX_ENV = "KODEL_SANDBOX";

/** The mode a variable names, or `undefined` for an unset or empty one; throws on a word that is no mode. */
export function sandboxModeFromEnv(value: string | undefined): SandboxMode | undefined {
  if (value === undefined || value === "") return undefined;
  if ((SANDBOX_MODES as readonly string[]).includes(value)) return value as SandboxMode;
  throw new Error(
    `${SANDBOX_ENV}=${JSON.stringify(value)} is not a sandbox mode (one of: ${SANDBOX_MODES.join(", ")})`,
  );
}
