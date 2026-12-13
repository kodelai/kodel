/**
 * A person signs in to a plugin's own service from the window (TASK-DRME, `docs/plugins.md`, "A sign-in of a plugin's
 * own"): the node registers itself with the service, makes a PKCE pair and a one-time `state`, and gives the window the
 * address to open. The service sends the person's browser back to the node (`GET /v1/oauth/callback`), and the node
 * trades the code for tokens and keeps them (`@kodel-ai/local`, `plugin-oauth.ts`). Where the browser cannot reach the
 * node at the address it was sent back to (a node on another machine), the person pastes that address into the window,
 * and the node finishes the same way.
 *
 * The `state` is the only key to a sign-in under way: 32 random bytes, used once, forgotten after ten minutes. The
 * callback is open to anyone (the browser carries no device credential there); without a `state` the node made it does
 * nothing. Nothing of the service's answers is shown but its own error code.
 */
import { randomBytes } from "node:crypto";
import {
  authorizeUrl,
  exchangePluginOAuthCode,
  type PluginOAuthCallOptions,
  type PluginSignInView,
  pkcePair,
  pluginOAuthClient,
  pluginSignIns,
  removePluginOAuth,
  writePluginOAuth,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginManifest, PluginOAuth } from "@kodel-ai/pipeline-core/plugins";

/** How long the person has to sign in after the window asked. */
export const SIGN_IN_TTL_MS = 10 * 60_000;
const MAX_PENDING = 50;
export const CALLBACK_PATH = "/v1/oauth/callback";

interface Pending {
  plugin: string;
  name: string;
  spec: PluginOAuth;
  clientId: string;
  redirectUri: string;
  verifier: string;
  by: string;
  at: number;
}

export interface SignInStarted {
  /** The address the window opens in the person's browser. */
  authorize_url: string;
  /** Where the service sends the browser back. */
  redirect_uri: string;
}

export interface SignInFinished {
  plugin: string;
  sign_in: PluginSignInView;
}

export interface PluginSignIns {
  start(
    base: string,
    manifest: PluginManifest,
    name: string,
    by: string,
    redirectBase: string,
  ): Promise<SignInStarted>;
  /**
   * The service's answer, from the callback or an address the person pasted. `expect`: the sign-in the address must be
   * of (the paste of one card); another is refused before anything is traded, and stays under way.
   */
  finish(
    base: string,
    query: URLSearchParams,
    expect?: { plugin: string; name: string },
  ): Promise<SignInFinished>;
  signOut(base: string, manifest: PluginManifest, name: string): Promise<boolean>;
}

export function pluginSignInFlows(o: PluginOAuthCallOptions = {}): PluginSignIns {
  const now = o.now ?? Date.now;
  const pending = new Map<string, Pending>();
  const sweep = () => {
    for (const [state, p] of pending) if (now() - p.at >= SIGN_IN_TTL_MS) pending.delete(state);
  };
  const specOf = (manifest: PluginManifest, name: string): PluginOAuth => {
    const spec = manifest.oauth?.[name];
    if (spec === undefined) {
      throw new KodelError(
        "PLUGIN_NOT_FOUND",
        `the plugin "${manifest.id}" has no sign-in "${name}"`,
      );
    }
    return spec;
  };
  return {
    async start(base, manifest, name, by, redirectBase) {
      const spec = specOf(manifest, name);
      sweep();
      if (pending.size >= MAX_PENDING) {
        throw new KodelError(
          "PLUGIN_FAILED",
          "too many sign-ins are under way: try again in a few minutes",
        );
      }
      const redirectUri = `${redirectBase.replace(/\/+$/, "")}${CALLBACK_PATH}`;
      const clientId = await pluginOAuthClient(base, spec, redirectUri, o);
      const { verifier, challenge } = pkcePair();
      const state = randomBytes(32).toString("base64url");
      pending.set(state, {
        plugin: manifest.id,
        name,
        spec,
        clientId,
        redirectUri,
        verifier,
        by,
        at: now(),
      });
      return {
        authorize_url: authorizeUrl(spec, { clientId, redirectUri, state, challenge }),
        redirect_uri: redirectUri,
      };
    },
    async finish(base, query, expect) {
      sweep();
      const state = query.get("state") ?? "";
      const p = pending.get(state);
      if (p === undefined) {
        throw new KodelError(
          "PLUGIN_FAILED",
          "this sign-in is not one the node started, or it took longer than ten minutes: start it again",
        );
      }
      if (expect !== undefined && (expect.plugin !== p.plugin || expect.name !== p.name)) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `that address is of the sign-in to ${p.spec.label ?? p.name} for the plugin ${p.plugin}: paste it in that plugin's card`,
        );
      }
      // Used once, whatever comes of it.
      pending.delete(state);
      const error = query.get("error");
      if (error !== null) {
        const said = /^[a-z_]{1,64}$/.test(error) ? error : "an error";
        throw new KodelError("PLUGIN_FAILED", `the service did not sign you in (${said})`);
      }
      const code = query.get("code");
      if (code === null || code === "" || code.length > 2048) {
        throw new KodelError("PLUGIN_FAILED", "the service sent no code back");
      }
      const pair = await exchangePluginOAuthCode(
        p.spec,
        { clientId: p.clientId, redirectUri: p.redirectUri, code, verifier: p.verifier },
        o,
      );
      await writePluginOAuth(base, p.spec, {
        plugin: p.plugin,
        name: p.name,
        authorize: p.spec.authorize,
        token_url: p.spec.token,
        client_id: p.clientId,
        redirect_uri: p.redirectUri,
        scope: pair.scope ?? p.spec.scopes.join(" "),
        token: pair.token,
        ...(pair.expires_at === undefined ? {} : { expires_at: pair.expires_at }),
        ...(pair.refresh_token === undefined ? {} : { refresh_token: pair.refresh_token }),
        ...(pair.refresh_expires_at === undefined
          ? {}
          : { refresh_expires_at: pair.refresh_expires_at }),
        set_by: p.by,
        set_at: now(),
      });
      const views = await pluginSignIns(base, p.plugin, { [p.name]: p.spec }, now());
      return { plugin: p.plugin, sign_in: views[0] as PluginSignInView };
    },
    async signOut(base, manifest, name) {
      return removePluginOAuth(base, manifest.id, name, specOf(manifest, name), o);
    },
  };
}

/** The query of an address the person pasted: the callback's address, as the browser showed it. */
export function pastedQuery(
  text: string,
  redirectPath = CALLBACK_PATH,
): URLSearchParams | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  // A node behind a proxy is reached under a path: the callback is its last part.
  return url.pathname === redirectPath || url.pathname.endsWith(redirectPath)
    ? url.searchParams
    : undefined;
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The page the person's browser lands on after the service: kodel's own words only. */
export function callbackPage(ok: boolean, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kodel</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2328}h1{font-size:1.25rem}</style></head><body><h1>${ok ? "Signed in" : "Not signed in"}</h1><p>${escapeHtml(text)}</p><p>You can close this tab and go back to Kodel.</p></body></html>`;
}
