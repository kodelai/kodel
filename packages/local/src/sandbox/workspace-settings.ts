/**
 * The sandbox of a folder the node made (TASK-WS, TASK-8K3T): the node's mode and shared folders as the registry has
 * them now, and the blocks of the setup the workspace kept on its record when it was made. A start in a mode the
 * person took off `available`, or in another mode than the workspace was prepared in, is refused rather than run.
 */
import {
  resolveWorkspaceSandbox,
  SANDBOX_ENV,
  type SandboxSettings,
  sandboxModeFromEnv,
} from "@kodel-ai/pipeline-core";
import { workspaceOfFolder } from "../workspace-records";

/**
 * `node` is the registry's `executor.sandbox` as written (its mode not yet overridden); `env` is the environment whose
 * `KODEL_SANDBOX` may override it. A folder that is no workspace of the node gets the node's own sandbox.
 */
export function workspaceSandboxSettings(
  stateBase: string,
  area: string | undefined,
  node: SandboxSettings,
  env: Record<string, string | undefined> = process.env,
): SandboxSettings {
  const record = area === undefined ? undefined : workspaceOfFolder(stateBase, area);
  const envMode = sandboxModeFromEnv(env[SANDBOX_ENV]);
  const resolved = resolveWorkspaceSandbox({
    node,
    ...(record?.setup_pinned === undefined ? {} : { pinned: record.setup_pinned }),
    ...(envMode === undefined ? {} : { envMode }),
    ...(record?.setup_mode === undefined ? {} : { preparedIn: record.setup_mode }),
    ...(record?.template === undefined ? {} : { slug: record.template }),
  });
  // The workspace's own image, made by `before_clone` (TASK-8K3T), stands in for the setup's from then on.
  if (resolved.docker !== undefined && record?.prepared_image !== undefined) {
    resolved.docker = { ...resolved.docker, image: record.prepared_image };
  }
  return resolved;
}
