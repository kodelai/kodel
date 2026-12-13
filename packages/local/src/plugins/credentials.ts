/**
 * The sign-ins a plugin asks the node for at a call (`host.credentials.get`): the node's GitHub sign-in, or a sign-in
 * of the plugin's own that its manifest describes in `oauth` (TASK-DRME), each renewed first when it is about to expire.
 */
import type { PluginManifest } from "@kodel-ai/pipeline-core/plugins";
import { githubToken } from "../github-credential";
import { pluginOAuthToken } from "../plugin-oauth";

export function nodeCredential(
  base: string,
  manifest: Pick<PluginManifest, "id" | "oauth">,
  name: string,
): Promise<string | undefined> {
  if (name === "github") return githubToken(base);
  const spec = manifest.oauth?.[name];
  return spec === undefined
    ? Promise.resolve(undefined)
    : pluginOAuthToken(base, manifest.id, name, spec);
}
