/**
 * A pipeline that needs connectors it cannot have, in the window's words (F33 of the GitHub e2e): what each needs and
 * where in the window the person fixes it, never a command. Pure.
 */
import { hashOf } from "./workspace-model";

export interface ConnectorNeed {
  name: string;
  status: string;
}

const WORDS: Record<string, string> = {
  untrusted: "needs approval",
  needs_secret: "needs a secret",
  needs_auth: "needs a sign-in",
  not_granted: "is not granted to this project",
  not_configured: "is not on this node",
  unavailable: "does not answer",
  no_tools_match: "serves no tool the pipeline needs",
  plugin_off: "is off in this project",
  plugin_untrusted: "needs approval",
};

/** A connector's code or a plugin's that the person has not approved as it is now. */
const UNTRUSTED = new Set(["untrusted", "plugin_untrusted"]);
/** What a plugin's one record says: mended in the project's Plugins. */
const OF_PLUGINS = new Set(["plugin_off", "plugin_untrusted"]);

/** GitHub's own sign-in of the node, which a person connects in place (G-01). */
export const isGithubSignIn = (n: ConnectorNeed): boolean =>
  n.name === "github" && n.status === "needs_auth";

export const GITHUB_SIGN_IN: ConnectorNeed = { name: "github", status: "needs_auth" };

/** What a refused start mends on its own sheet: the sign-in, or the project's switch; nothing else is mended by them. */
export const githubFixedHere = (needs: readonly ConnectorNeed[]): boolean =>
  needs.length > 0 &&
  needs.every((n) => isGithubSignIn(n) || (n.name === "github" && n.status === "plugin_off"));

export const needWords = (n: ConnectorNeed): string =>
  isGithubSignIn(n)
    ? "GitHub is not connected"
    : `${n.name} ${WORDS[n.status] ?? "is not available"}`;

/** One line for a lane or a title: the one connector, or how many. */
export function needsShort(needs: readonly ConnectorNeed[]): string {
  const one = needs[0];
  if (needs.length === 1 && one !== undefined) return needWords(one);
  return `${needs.length} connectors need you`;
}

/** What it means and what to do, without a command. */
export function needsLong(needs: readonly ConnectorNeed[]): string {
  const changed = needs.some((n) => UNTRUSTED.has(n.status))
    ? " A plugin whose code changed needs approval again."
    : "";
  // One is named in the short line already.
  const which = needs.length === 1 ? " until it is fixed" : `: ${needs.map(needWords).join("; ")}`;
  return `No task starts${which}.${changed}`;
}

/**
 * Where it is fixed: a plugin in the project's Plugins, a grant in its Connectors, everything else in the node's (Review & approve, a secret,
 * a sign-in).
 */
export function needsLink(
  needs: readonly ConnectorNeed[],
  project: string | undefined,
): { href: string; label: string } {
  if (needs.length > 0 && needs.every(isGithubSignIn)) {
    return { href: hashOf({ kind: "readiness", section: "github" }), label: "Connect GitHub" };
  }
  if (project !== undefined && needs.length > 0 && needs.every((n) => OF_PLUGINS.has(n.status))) {
    return {
      href: hashOf({ kind: "settings", project, section: "plugins" }),
      label: needs.every((n) => n.status === "plugin_off") ? "Turn on in Plugins" : "Open Plugins",
    };
  }
  if (project !== undefined && needs.length > 0 && needs.every((n) => n.status === "not_granted")) {
    return {
      href: hashOf({ kind: "settings", project, section: "connectors" }),
      label: "Grant connectors",
    };
  }
  return { href: hashOf({ kind: "readiness", section: "connectors" }), label: "Review connectors" };
}
