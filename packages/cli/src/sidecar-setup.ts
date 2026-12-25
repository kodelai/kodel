/**
 * The person's install of what a plugin's sidecar needs on the node's machine (a browser): what it will do, shown
 * before it runs, and the run itself. One path for `kodel plugin sidecar install <id>` at a terminal and the window's
 * Download (`/v1/node/plugins/installed/{plugin}/sidecar`): the installer runs in the node's sandbox, and what it leaves
 * is kept only when every file has its sha256 (`installSidecar`); in the docker sandbox it is a pull of the image the
 * manifest pins.
 */
import {
  commandSandbox,
  InstalledPlugins,
  installSidecar,
  keepVerifiedCopy,
  pullSidecarImage,
  recordCode,
  sidecarImageProblem,
  sidecarInstallProblem,
  sidecarPlatform,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";

/** What the install of a plugin's sidecar does here, as the person reads it before it runs. */
export type SidecarPlan =
  | {
      kind: "install";
      plugin: string;
      label: string;
      /** The plugin's script, run by the Node of the plugins. */
      command: string[];
      /** The hosts it downloads from. */
      hosts: string[];
      platform: string;
      /** The files it must leave, checked by their sha256. */
      files: number;
      /** The hash of the plugin's code it is of: a newer version is shown again before it runs. */
      code: string;
    }
  | { kind: "pull"; plugin: string; image: string };

/** The plan, with whether the node has it already (`problem` says why not). */
export interface SidecarState {
  plan: SidecarPlan;
  installed: boolean;
  problem?: string;
}

const fail = (
  code: "PLUGIN_NOT_FOUND" | "PLUGIN_UNSUPPORTED" | "PLUGIN_INVALID",
  message: string,
) => new KodelError(code, message);

async function read(base: string, id: string, env: Record<string, string | undefined>) {
  const record = await new InstalledPlugins(base).read(id);
  if (record === undefined) {
    throw fail(
      "PLUGIN_NOT_FOUND",
      `no plugin "${id}" is installed on this node (kodel plugin install)`,
    );
  }
  const code = await recordCode(base, record);
  if (!code.ok) throw fail("PLUGIN_INVALID", `plugin "${id}": ${code.reason}`);
  const manifest = code.inspected.manifest;
  if (code.off.includes("sidecar")) {
    throw fail(
      "PLUGIN_UNSUPPORTED",
      `the permission sidecar of plugin "${id}" is turned off: nothing to install`,
    );
  }
  const sandbox = commandSandbox({ stateBase: base, env })();
  return { code, manifest, sandbox };
}

/** What the install of plugin `id`'s sidecar would do on this node; throws when it has none to make. */
export async function sidecarState(
  base: string,
  id: string,
  env: Record<string, string | undefined>,
): Promise<SidecarState> {
  const { code, manifest, sandbox } = await read(base, id, env);
  if (sandbox.mode === "docker") {
    const image = manifest.sidecar?.sandbox.docker?.image;
    if (image === undefined) {
      throw fail(
        "PLUGIN_UNSUPPORTED",
        `plugin "${id}" has no image for the docker sandbox (sidecar.sandbox.docker)`,
      );
    }
    const problem = await sidecarImageProblem(id, image);
    return {
      plan: { kind: "pull", plugin: id, image },
      installed: problem === undefined,
      ...(problem ? { problem } : {}),
    };
  }
  const decl = manifest.sidecar;
  const install = decl?.install;
  if (decl === undefined || install === undefined) {
    throw fail("PLUGIN_UNSUPPORTED", `plugin "${id}" has no sidecar to install`);
  }
  const platform = sidecarPlatform();
  const outputs = install.outputs[platform];
  if (outputs === undefined) {
    throw fail(
      "PLUGIN_UNSUPPORTED",
      `plugin "${id}" has no install for this platform (${platform})`,
    );
  }
  const problem = await sidecarInstallProblem({
    base,
    plugin: id,
    code: code.inspected.tree.hash,
    decl,
  });
  return {
    plan: {
      kind: "install",
      plugin: id,
      label: install.label,
      command: install.command,
      hosts: install.network,
      platform,
      files: outputs.length,
      code: code.inspected.tree.hash,
    },
    installed: problem === undefined,
    ...(problem ? { problem } : {}),
  };
}

/**
 * Runs the install of plugin `id`'s sidecar, as `plan` showed it: the plan is read again and must be the same (a new
 * version of the plugin, or another sandbox, is shown again first). Returns where it is: the folder, or the image.
 */
export async function runSidecarSetup(input: {
  base: string;
  id: string;
  plan: SidecarPlan;
  env: Record<string, string | undefined>;
  onLine: (line: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const now = await sidecarState(input.base, input.id, input.env);
  if (JSON.stringify(now.plan) !== JSON.stringify(input.plan)) {
    throw fail(
      "PLUGIN_INVALID",
      `what the install of plugin "${input.id}" does has changed: look at it again`,
    );
  }
  const { code, manifest, sandbox } = await read(input.base, input.id, input.env);
  if (now.plan.kind === "pull") {
    await pullSidecarImage(now.plan.image, input.onLine, "docker", input.signal);
    return now.plan.image;
  }
  const root = await keepVerifiedCopy(input.base, code.inspected);
  return installSidecar({
    base: input.base,
    plugin: input.id,
    code: code.inspected.tree.hash,
    root,
    decl: manifest.sidecar as NonNullable<typeof manifest.sidecar>,
    sandbox,
    env: { ...process.env, ...input.env },
    onLine: input.onLine,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

/** The plan in the lines a terminal shows before it asks. */
export function planLines(plan: SidecarPlan): string[] {
  if (plan.kind === "pull")
    return [`pulls ${plan.image} (the image of the sidecar, pinned by its digest)`];
  return [
    plan.label,
    `  runs: ${plan.command.join(" ")} (the plugin's script, in the node's sandbox)`,
    `  downloads from: ${plan.hosts.join(", ")}`,
    `  checks ${plan.files} files of ${plan.platform} by their sha256`,
  ];
}
