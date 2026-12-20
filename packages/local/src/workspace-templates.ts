/**
 * The workspace setups of a project of the node (TASK-WS, TASK-8K3T): the person's files
 * `<state base>/projects/<id>/workspace-templates/<slug>.yaml`. Only a project of the node has setups: its folder lies
 * under the state base, which no sandbox opens, so no agent writes a setup (and its commands, which the node runs).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  chooseTemplate,
  DEFAULT_TEMPLATE_SLUG,
  KodelError,
  POST_SETUP_TIMEOUT_MS,
  parseWorkspaceSetup,
  pinnedSetupOf,
  type SandboxMode,
  type SetupSandbox,
  TEMPLATE_SLUG,
  type TemplateFacts,
  type WorkspacePlacement,
  type WorkspaceSetup,
} from "@kodel-ai/pipeline-core";
import { sandboxOf } from "@kodel-ai/pipeline-core/node";
import { parse, stringify } from "yaml";
import { runCommand } from "./command";
import { readRegistrySync } from "./node/registry-file";
import { createSandbox, effectiveMode, workspaceSandboxSettings } from "./sandbox";

export const TEMPLATES_FOLDER = "workspace-templates";

/** A setup as a workspace is made with it. */
export interface ChosenTemplate {
  slug: string;
  workspace?: WorkspacePlacement;
  post_setup: string[];
  /** Its block of each sandbox mode, the Default's where its own has none: kept on the workspace's record. */
  pinned: SetupSandbox;
  /** The sandbox mode in force when it was chosen: the workspace is prepared in it. */
  mode: SandboxMode;
}

const isNodeFolder = (stateBase: string, dataDir: string): boolean => {
  const rel = relative(join(stateBase, "projects"), dataDir);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) && !rel.includes(sep);
};

/** The setups of a project; none for a project that is not the node's. A file that is not a setup throws. */
export function readWorkspaceTemplates(stateBase: string, dataDir: string): WorkspaceSetup[] {
  if (!isNodeFolder(stateBase, dataDir)) return [];
  const dir = join(dataDir, TEMPLATES_FOLDER);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".yaml") || n.endsWith(".yml"));
  } catch {
    return [];
  }
  return names.sort().map((name) => {
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new KodelError(
        "CONFIG_INVALID",
        `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const template = parseWorkspaceSetup(raw, file);
    const slug = name.replace(/\.ya?ml$/, "");
    if (template.slug !== slug || !TEMPLATE_SLUG.test(slug)) {
      throw new KodelError("CONFIG_INVALID", `${file}: its slug must be its file name (${slug})`);
    }
    return template;
  });
}

/**
 * The setup a new workspace of a task is made with; none when the project has no setups at all (the workspace is
 * made as it is, in the node's sandbox). A project that has setups but none for this task and no Default is refused
 * (`WORKSPACE_SETUP_MISSING`): the person removed the Default on purpose.
 */
export function chooseWorkspaceTemplate(
  stateBase: string,
  dataDir: string,
  facts: TemplateFacts,
  env: Record<string, string | undefined> = process.env,
): ChosenTemplate | undefined {
  const setups = readWorkspaceTemplates(stateBase, dataDir);
  if (setups.length === 0) return undefined;
  const template = chooseTemplate(setups, facts);
  if (template === undefined) {
    throw new KodelError(
      "WORKSPACE_SETUP_MISSING",
      "No workspace setup for this task: add one in Settings › Workspaces (or a Default setup)",
    );
  }
  const defaultSetup = setups.find((s) => s.slug === DEFAULT_TEMPLATE_SLUG);
  const raw = sandboxOf(readRegistrySync(stateBase));
  const pinned = pinnedSetupOf(template, defaultSetup);
  return {
    slug: template.slug,
    ...(template.workspace === undefined ? {} : { workspace: template.workspace }),
    post_setup: [...template.post_setup],
    pinned,
    mode: effectiveMode({ settings: raw, env }),
  };
}

/**
 * Runs `post_setup` in a new workspace, in its sandbox and without the node's environment: one command after another,
 * the first failure stops them. Answers the end of the failing command's output, redacted, or nothing when all passed.
 */
export async function runPostSetup(input: {
  commands: readonly string[];
  path: string;
  stateBase: string;
  env: Record<string, string | undefined>;
  redact?: (text: string) => string;
  /** The home folder the sandbox closes; the node's by default (tests). */
  homeDir?: string;
  /** How each command goes, and its output line by line, raw (TASK-8K3T: the stages and the log). */
  onCommand?: (index: number, state: "running" | "done" | "failed", exit?: number) => void;
  onLine?: (line: string) => void;
}): Promise<string | undefined> {
  if (input.commands.length === 0) return undefined;
  const settings = workspaceSandboxSettings(
    input.stateBase,
    input.path,
    sandboxOf(readRegistrySync(input.stateBase)),
    input.env,
  );
  const sandbox = createSandbox(
    { settings, stateBase: input.stateBase, env: {} },
    input.homeDir === undefined ? {} : { homeDir: input.homeDir },
  );
  try {
    for (const [index, command] of input.commands.entries()) {
      input.onCommand?.(index, "running");
      input.onLine?.(`$ ${command}`);
      const result = await runCommand(command, {
        cwd: input.path,
        timeoutMs: POST_SETUP_TIMEOUT_MS,
        inheritEnv: false,
        env: { PATH: input.env.PATH ?? "/usr/bin:/bin", LANG: input.env.LANG ?? "C.UTF-8" },
        ...(input.redact === undefined ? {} : { redact: input.redact }),
        sandbox: () => ({ sandbox, area: input.path }),
        ...(input.onLine === undefined ? {} : { onLine: input.onLine }),
      });
      input.onCommand?.(index, result.exit === 0 ? "done" : "failed", result.exit);
      if (result.exit !== 0) {
        const why = result.timedOut ? "timed out" : `exited ${result.exit}`;
        const said = `post_setup "${command.slice(0, 200)}" ${why}: ${result.tail.slice(-2_000)}`;
        // The command is the person's text and may carry a secret too: the whole message is redacted.
        return input.redact === undefined ? said : input.redact(said);
      }
    }
    return undefined;
  } finally {
    await sandbox.release(input.path).catch(() => undefined);
  }
}

/**
 * Writes a setup of a project of the node (TASK-8K3T): the window's, a person's; written whole and put in place, so a
 * start never reads half a file. Only a folder of the node's projects is written.
 */
export function writeWorkspaceSetup(
  stateBase: string,
  dataDir: string,
  setup: WorkspaceSetup,
): void {
  if (!isNodeFolder(stateBase, dataDir)) {
    throw new KodelError("CONFIG_INVALID", "only a project of the node has workspace setups");
  }
  if (!TEMPLATE_SLUG.test(setup.slug))
    throw new KodelError("CONFIG_INVALID", "the setup's slug is not a slug");
  const dir = join(dataDir, TEMPLATES_FOLDER);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${setup.slug}.yaml`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, stringify(setup), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

/** Removes a setup of a project of the node; `false` when there was none. */
export function removeWorkspaceSetup(stateBase: string, dataDir: string, slug: string): boolean {
  if (!isNodeFolder(stateBase, dataDir) || !TEMPLATE_SLUG.test(slug)) return false;
  const file = join(dataDir, TEMPLATES_FOLDER, `${slug}.yaml`);
  try {
    readFileSync(file);
  } catch {
    return false;
  }
  rmSync(file, { force: true });
  return true;
}
