/**
 * Workspace templates (TASK-WS): what a new workspace of a project is prepared with, as Kodel Server's
 * `workspace_template` names it. The template file is the person's (the project's folder under the node's state base);
 * the image and the resources of its sandbox are the node's (`executor.sandbox.templates.<slug>` of the registry), as
 * on the server the runner's operator sets them. A template's sandbox only ever narrows the node's: `narrowSandbox`.
 *
 * Pure: the shapes, the codec, the choice of a template for a task and the narrowing.
 */
import { z } from "zod";
import { KodelError } from "./errors";
import {
  availableModesOf,
  DOCKER_SANDBOX_DEFAULTS,
  SANDBOX_MODES,
  type SandboxMode,
  type SandboxSettings,
  type SandboxVolume,
} from "./sandbox";

export const WORKSPACE_TEMPLATE_VERSION = 1;
export const TEMPLATE_SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** The template a project falls back to when no other one is chosen for a task. */
export const DEFAULT_TEMPLATE_SLUG = "default";

/**
 * Where a run of a task works: in the task's workspace when one is free (`per_task`, the default, as on Kodel Server),
 * or always in a new one (`per_run`). A run without a task always gets a new one.
 */
export const WORKSPACE_PLACEMENTS = ["per_task", "per_run"] as const;
export type WorkspacePlacement = (typeof WORKSPACE_PLACEMENTS)[number];

/** What a start asks for: the task's workspace, or a new one. */
export const START_WORKSPACES = ["task", "new"] as const;
export type StartWorkspace = (typeof START_WORKSPACES)[number];

/** A command of `post_setup` may run this long, as on Kodel Server. */
export const POST_SETUP_TIMEOUT_MS = 30 * 60_000;

export interface TemplateSelect {
  /** Any one of them on the task (case ignored). */
  labels?: string[];
  /** The task's type is one of them (case ignored). */
  types?: string[];
  /** The run's pipeline is one of them. */
  pipelines?: string[];
  /** The higher wins when several templates match; 0 by default. */
  priority?: number;
}

export interface WorkspaceTemplate {
  version: typeof WORKSPACE_TEMPLATE_VERSION;
  slug: string;
  name: string;
  /** The default placement of the runs of a task; `per_task` when absent. */
  workspace?: WorkspacePlacement;
  /** Run in order in the new workspace, in its sandbox, before anyone works there; the first failure stops them. */
  post_setup: string[];
  select?: TemplateSelect;
}

const words = z.array(z.string().min(1).max(100)).min(1).max(50);

const templateSchema = z
  .object({
    version: z.literal(WORKSPACE_TEMPLATE_VERSION),
    slug: z.string().regex(TEMPLATE_SLUG),
    name: z.string().min(1).max(200),
    workspace: z.enum(WORKSPACE_PLACEMENTS).optional(),
    post_setup: z.array(z.string().min(1).max(4_000)).max(20).default([]),
    select: z
      .object({
        labels: words.optional(),
        types: words.optional(),
        pipelines: words.optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** A template from what its file holds (parsed YAML); `CONFIG_INVALID` with what is wrong. */
export function parseWorkspaceTemplate(raw: unknown, where: string): WorkspaceTemplate {
  const parsed = templateSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`)
      .join("; ");
    throw new KodelError("CONFIG_INVALID", `${where} is not a workspace template: ${issues}`);
  }
  return parsed.data as WorkspaceTemplate;
}

/** What a template is chosen by. */
export interface TemplateFacts {
  labels?: readonly string[];
  type?: string;
  pipeline?: string;
}

const norm = (s: string) => s.trim().toLowerCase();

function matches(select: TemplateSelect | undefined, facts: TemplateFacts): boolean {
  if (select === undefined) return false;
  const { labels, types, pipelines } = select;
  if (labels === undefined && types === undefined && pipelines === undefined) return false;
  if (labels !== undefined) {
    const has = new Set((facts.labels ?? []).map(norm));
    if (!labels.some((l) => has.has(norm(l)))) return false;
  }
  if (
    types !== undefined &&
    (facts.type === undefined || !types.map(norm).includes(norm(facts.type)))
  ) {
    return false;
  }
  if (
    pipelines !== undefined &&
    (facts.pipeline === undefined || !pipelines.includes(facts.pipeline))
  ) {
    return false;
  }
  return true;
}

/**
 * The template for a task: the one whose `select` matches with the highest `priority`; two matches of that priority
 * are refused (`TEMPLATE_AMBIGUOUS`: the person orders them). None matches: `default`, when the project has one.
 */
export function chooseTemplate(
  templates: readonly WorkspaceTemplate[],
  facts: TemplateFacts,
): WorkspaceTemplate | undefined {
  const matched = templates.filter((t) => matches(t.select, facts));
  if (matched.length === 0) return templates.find((t) => t.slug === DEFAULT_TEMPLATE_SLUG);
  const top = Math.max(...matched.map((t) => t.select?.priority ?? 0));
  const best = matched.filter((t) => (t.select?.priority ?? 0) === top);
  if (best.length > 1) {
    throw new KodelError(
      "TEMPLATE_AMBIGUOUS",
      `the workspace templates ${best
        .map((t) => t.slug)
        .sort()
        .join(", ")} all match with priority ${top}: give one a higher select.priority`,
    );
  }
  return best[0];
}

/** The node's part of a template: its sandbox, by slug, in `executor.sandbox.templates`. */
export interface TemplateSandboxLayer {
  mode?: SandboxMode;
  read_paths?: string[];
  write_paths?: string[];
  docker?: { image?: string; memory?: string; pids?: number; cpus?: number };
}

const layerPath = z
  .string()
  .min(1)
  .max(4096)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  .refine((path) => !/[\u0000-\u001f\u007f]/.test(path), "has a control character in it")
  .refine(
    (path) => path.startsWith("/") || path.startsWith("~/"),
    "must be absolute or start with ~/",
  );

/** The shape of a template's layer, in the registry and pinned on a workspace's record. */
export const templateLayerSchema = z
  .object({
    mode: z.enum(SANDBOX_MODES).optional(),
    read_paths: z.array(layerPath).max(64).optional(),
    write_paths: z.array(layerPath).max(64).optional(),
    docker: z
      .object({
        image: z.string().min(1).max(512).optional(),
        memory: z
          .string()
          .regex(/^[1-9][0-9]*[bkmg]?$/, "is not a docker memory size (4g, 512m)")
          .optional(),
        pids: z.number().int().min(16).max(65536).optional(),
        cpus: z.number().positive().max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const STRENGTH: Record<SandboxMode, number> = { none: 0, disk: 1, docker: 2 };

const UNITS: Record<string, number> = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** A docker memory size in bytes (`4g`, `512m`, a plain number of bytes). */
export function dockerMemoryBytes(size: string): number {
  const match = /^([1-9][0-9]*)([bkmg]?)$/.exec(size);
  if (match === null) throw new KodelError("CONFIG_INVALID", `${size} is not a docker memory size`);
  return Number(match[1]) * (UNITS[match[2] || "b"] ?? 1);
}

/** A folder of the registry, spelled so two spellings of one folder compare equal (`~/a/`, `~/a`). */
const plainPath = (path: string): string => {
  const parts = path.split("/");
  if (parts.some((p) => p === "..")) return "";
  return path.replace(/\/+$/, "").replace(/\/{2,}/g, "/");
};

const insideRoot = (root: string, path: string): boolean => {
  const r = plainPath(root);
  const p = plainPath(path);
  return r !== "" && p !== "" && (p === r || p.startsWith(`${r}/`));
};

/**
 * The sandbox of a workspace of a template: the node's, narrowed by the template's layer. Never wider on any axis:
 * a mode weaker than the node's, a resource above the node's or a folder outside the node's `workspace_paths` is
 * refused (`CONFIG_INVALID`), not quietly cut. The layer's folders are added to the node's.
 */
export function narrowSandbox(
  node: SandboxSettings,
  layer: TemplateSandboxLayer | undefined,
  slug = "(template)",
): SandboxSettings {
  const { templates: _t, workspace_paths: roots = [], ...base } = node;
  if (layer === undefined) return { ...base };
  const refuse = (why: string): never => {
    throw new KodelError("CONFIG_INVALID", `executor.sandbox.templates.${slug}: ${why}`);
  };
  const mode = layer.mode ?? node.mode;
  if (STRENGTH[mode] < STRENGTH[node.mode]) {
    refuse(`mode "${mode}" is weaker than the node's "${node.mode}"`);
  }
  for (const path of [...(layer.read_paths ?? []), ...(layer.write_paths ?? [])]) {
    if (!roots.some((root) => insideRoot(root, path))) {
      refuse(`${path} is not inside executor.sandbox.workspace_paths`);
    }
  }
  const result: SandboxSettings = {
    mode,
    read_paths: [...node.read_paths, ...(layer.read_paths ?? [])],
    write_paths: [...node.write_paths, ...(layer.write_paths ?? [])],
  };
  if (mode === "docker") {
    const from = node.docker;
    const image = layer.docker?.image ?? from?.image;
    if (image === undefined) refuse("a docker template needs an image");
    const memory = layer.docker?.memory ?? from?.memory ?? DOCKER_SANDBOX_DEFAULTS.memory;
    const pids = layer.docker?.pids ?? from?.pids ?? DOCKER_SANDBOX_DEFAULTS.pids;
    const cpus = layer.docker?.cpus ?? from?.cpus ?? DOCKER_SANDBOX_DEFAULTS.cpus;
    if (from !== undefined) {
      if (dockerMemoryBytes(memory) > dockerMemoryBytes(from.memory)) {
        refuse(`docker.memory ${memory} is above the node's ${from.memory}`);
      }
      if (pids > from.pids) refuse(`docker.pids ${pids} is above the node's ${from.pids}`);
      if (cpus > from.cpus) refuse(`docker.cpus ${cpus} is above the node's ${from.cpus}`);
    }
    result.docker = { image: image as string, memory, pids, cpus };
  } else if (layer.docker !== undefined) {
    refuse(`docker settings need mode "docker"`);
  }
  return result;
}

// ── Workspace setups (TASK-8K3T) ─────────────────────────────────────────────────────────────────────────────────
//
// A setup is the template of format 2: besides the commands after the clone, it carries what the sandbox of its
// workspaces is in each mode (`sandbox.disk`, `sandbox.docker`). The node keeps the mode, the shared folders and a
// default image; a setup chooses the image, its pull, the commands before the clone, the limits and the folders of the
// node a workspace opens. The window writes it (the person's), never an agent.

export const WORKSPACE_SETUP_VERSION = 2;

/** At most this many commands in each list, as `post_setup`. */
export const SETUP_COMMANDS_LIMIT = 20;

const commands = z.array(z.string().min(1).max(4_000)).max(SETUP_COMMANDS_LIMIT);

/** Folders a volume may not take inside a container: the system's own, and the sandbox's scratch. */
const RESERVED_TARGETS = [
  "/",
  "/tmp",
  "/proc",
  "/sys",
  "/dev",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
];

const volumeTarget = z
  .string()
  .min(2)
  .max(4096)
  .refine((path) => path.startsWith("/"), "must be an absolute path inside the container")
  .refine((path) => !path.split("/").includes(".."), "must not contain ..")
  .refine((path) => {
    const p = path.replace(/\/+$/, "");
    return !RESERVED_TARGETS.some((r) => p === r || (r !== "/" && p.startsWith(`${r}/`)));
  }, "is a folder of the system inside the container");

const volumeSchema = z
  .object({
    path: layerPath,
    to: volumeTarget.optional(),
    access: z.enum(["read", "write"]),
  })
  .strict();

const memorySize = z
  .string()
  .regex(/^[1-9][0-9]*[bkmg]?$/, "is not a docker memory size (4g, 512m)");

export interface SetupVolume {
  path: string;
  to?: string;
  access: "read" | "write";
}

export interface SetupDiskBlock {
  volumes?: SetupVolume[];
}

export interface SetupDockerBlock {
  image?: string;
  pull?: "always" | "missing";
  before_clone?: string[];
  limits?: { memory?: string; cpus?: number } | "off";
  volumes?: SetupVolume[];
}

/** What a setup says of its workspaces' sandbox, per mode. */
export interface SetupSandbox {
  disk?: SetupDiskBlock;
  docker?: SetupDockerBlock;
}

export interface WorkspaceSetup {
  version: typeof WORKSPACE_SETUP_VERSION;
  slug: string;
  name: string;
  workspace?: WorkspacePlacement;
  /** "After the clone": once, in the workspace's root, after every repository is cloned. */
  post_setup: string[];
  select?: TemplateSelect;
  sandbox?: SetupSandbox;
}

export const setupDiskSchema = z
  .object({ volumes: z.array(volumeSchema).max(32).optional() })
  .strict();

export const setupDockerSchema = z
  .object({
    image: z.string().min(1).max(512).optional(),
    pull: z.enum(["always", "missing"]).optional(),
    before_clone: commands.optional(),
    limits: z
      .union([
        z.literal("off"),
        z
          .object({
            memory: memorySize.optional(),
            cpus: z.number().positive().max(256).optional(),
          })
          .strict(),
      ])
      .optional(),
    volumes: z.array(volumeSchema).max(32).optional(),
  })
  .strict();

export const setupSandboxSchema = z
  .object({ disk: setupDiskSchema.optional(), docker: setupDockerSchema.optional() })
  .strict();

const setupSchema = z
  .object({
    version: z.literal(WORKSPACE_SETUP_VERSION),
    slug: z.string().regex(TEMPLATE_SLUG),
    name: z.string().min(1).max(200),
    workspace: z.enum(WORKSPACE_PLACEMENTS).optional(),
    post_setup: commands.default([]),
    select: z
      .object({
        labels: words.optional(),
        types: words.optional(),
        pipelines: words.optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
      })
      .strict()
      .optional(),
    sandbox: setupSandboxSchema.optional(),
  })
  .strict();

/**
 * A setup from what its file holds (parsed YAML); `CONFIG_INVALID` with what is wrong. A file of another format says
 * so plainly ("cannot read"), so a template of format 1 is not mistaken for a broken setup.
 */
export function parseWorkspaceSetup(raw: unknown, where: string): WorkspaceSetup {
  const version = (raw as { version?: unknown } | null)?.version;
  if (version !== WORKSPACE_SETUP_VERSION) {
    throw new KodelError(
      "CONFIG_INVALID",
      `cannot read ${where}: it is a workspace setup of format ${JSON.stringify(version ?? null)}, this kodel reads format ${WORKSPACE_SETUP_VERSION}`,
    );
  }
  const parsed = setupSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`)
      .join("; ");
    throw new KodelError("CONFIG_INVALID", `${where} is not a workspace setup: ${issues}`);
  }
  return parsed.data as WorkspaceSetup;
}

/**
 * What a workspace keeps of its setup when it is made: the block of each mode, the default setup's where its own has
 * none. The mode and the shared folders are not kept: they are the node's, read again at every start.
 */
export function pinnedSetupOf(
  setup: Pick<WorkspaceSetup, "sandbox"> | undefined,
  defaultSetup: Pick<WorkspaceSetup, "sandbox"> | undefined,
): SetupSandbox {
  const disk = setup?.sandbox?.disk ?? defaultSetup?.sandbox?.disk;
  const docker = setup?.sandbox?.docker ?? defaultSetup?.sandbox?.docker;
  return {
    ...(disk === undefined ? {} : { disk: structuredClone(disk) }),
    ...(docker === undefined ? {} : { docker: structuredClone(docker) }),
  };
}

export interface ResolveWorkspaceSandbox {
  /** The node's sandbox as the registry has it now. */
  node: SandboxSettings;
  /** What the workspace kept of its setup (`pinnedSetupOf`); absent: a start with no setup (the node's own). */
  pinned?: SetupSandbox;
  /** The mode `KODEL_SANDBOX` sets for this process, if any: the machine owner's, allowed whatever `available` says. */
  envMode?: SandboxMode;
  /** The mode the workspace was prepared in: a workspace made in another mode is refused, not quietly changed. */
  preparedIn?: SandboxMode;
  /** The setup's slug, for the messages. */
  slug?: string;
}

/**
 * The sandbox of one start in a workspace: the node's mode and shared folders, the setup's block of that mode (kept
 * when the workspace was made), the node's default image where the block has none. Never quietly wider: a mode the
 * person took off `available`, a folder outside the node's `workspace_paths` or a docker start with no image at all is
 * refused.
 */
export function resolveWorkspaceSandbox(input: ResolveWorkspaceSandbox): SandboxSettings {
  const { node, pinned, envMode } = input;
  const mode = envMode ?? node.mode;
  const where =
    input.slug === undefined ? "the workspace setup" : `the workspace setup ${input.slug}`;
  if (envMode === undefined && !availableModesOf(node).includes(mode)) {
    throw new KodelError(
      "SANDBOX_MODE_UNAVAILABLE",
      `the node's sandbox mode "${mode}" is not in executor.sandbox.available (${availableModesOf(node).join(", ")}): choose another mode in the node's settings`,
    );
  }
  if (input.preparedIn !== undefined && input.preparedIn !== mode && pinned !== undefined) {
    throw new KodelError(
      "WORKSPACE_MODE_CHANGED",
      `the workspace was prepared for the sandbox mode "${input.preparedIn}" and the node now runs "${mode}": remove the workspace or switch the node back`,
    );
  }
  const roots = node.workspace_paths ?? [];
  const volumesOf = (list: SetupVolume[] | undefined, inContainer: boolean): SandboxVolume[] => {
    const out: SandboxVolume[] = [];
    for (const v of list ?? []) {
      if (!roots.some((root) => insideRoot(root, v.path))) {
        throw new KodelError(
          "CONFIG_INVALID",
          `${where}: ${v.path} is not inside a shared folder of this node (executor.sandbox.workspace_paths)`,
        );
      }
      out.push({
        path: v.path,
        ...(inContainer && v.to !== undefined ? { to: v.to } : {}),
        access: v.access,
      });
    }
    return out;
  };
  const result: SandboxSettings = {
    mode,
    ...(node.available === undefined ? {} : { available: [...node.available] }),
    read_paths: [...node.read_paths],
    write_paths: [...node.write_paths],
    ...(node.workspace_paths === undefined ? {} : { workspace_paths: [...node.workspace_paths] }),
  };
  if (mode === "disk") {
    const volumes = volumesOf(pinned?.disk?.volumes, false);
    if (volumes.length > 0) result.volumes = volumes;
  } else if (mode === "docker") {
    const block = pinned?.docker;
    const image = block?.image ?? node.docker?.image;
    if (image === undefined) {
      throw new KodelError(
        "WORKSPACE_SETUP_MISSING",
        `no docker image: set one in ${where}, in the Default setup or for the node (executor.sandbox.docker.image)`,
      );
    }
    const limits = block?.limits;
    result.docker = {
      image,
      memory:
        (limits !== "off" ? limits?.memory : undefined) ??
        node.docker?.memory ??
        DOCKER_SANDBOX_DEFAULTS.memory,
      pids: node.docker?.pids ?? DOCKER_SANDBOX_DEFAULTS.pids,
      cpus:
        (limits !== "off" ? limits?.cpus : undefined) ??
        node.docker?.cpus ??
        DOCKER_SANDBOX_DEFAULTS.cpus,
      ...(limits === "off" ? { limits: "off" as const } : {}),
      pull: block?.pull ?? "missing",
      ...(block?.before_clone === undefined || block.before_clone.length === 0
        ? {}
        : { before_clone: [...block.before_clone] }),
    };
    const volumes = volumesOf(block?.volumes, true);
    if (volumes.length > 0) result.volumes = volumes;
  }
  return result;
}
