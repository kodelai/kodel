/**
 * The OAuth calls the node makes for a plugin's `oauth2` sign-in (docs/plans/plugin_api_design.md, section 6): the
 * device authorization grant (RFC 8628) and the renewal with a refresh token (RFC 6749, 6). The node makes them, never
 * the plugin; every address goes through `oauthUrlProblem` (https only, no internal address written in it) and through
 * the fetch the node gives, which is meant to be the same guarded fetch as `host.fetch` (the address it resolves to is
 * checked too). The answers are read strictly; a message the node shows is its own words, never the service's text.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  isSignInPage,
  oauthUrlProblem,
  type PluginAuthDecl,
  TOKEN_WORD,
} from "@kodel-ai/pipeline-core/plugins";
import { z } from "zod";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CALL_TIMEOUT_MS = 15_000;
/** What RFC 8628 adds to the interval on `slow_down`. */
export const SLOW_DOWN_S = 5;
/** The largest answer the node reads from a sign-in's service. */
const MAX_ANSWER = 64 * 1024;

const word = z.string().regex(TOKEN_WORD);

const deviceAnswer = z.object({
  device_code: word,
  user_code: z.string().regex(/^[\x21-\x7e ]{1,64}$/),
  verification_uri: z.string().max(512),
  verification_uri_complete: z.string().max(1024).optional(),
  expires_in: z
    .number()
    .int()
    .positive()
    .max(24 * 3600),
  interval: z.number().int().min(0).max(600).optional(),
});

const tokenAnswer = z.object({
  access_token: word,
  token_type: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/)
    .optional(),
  expires_in: z.number().int().positive().optional(),
  refresh_token: word.optional(),
  scope: z.string().max(4096).optional(),
});

const errorAnswer = z.object({
  error: z.string().max(100),
  interval: z.number().int().min(1).max(600).optional(),
});

export interface OAuthClient {
  client_id: string;
  client_secret?: string;
}

export interface DeviceStarted {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface TokenGranted {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  /** As the service said them, else undefined. */
  scopes?: string[];
}

export type TokenPoll =
  | { kind: "granted"; token: TokenGranted }
  | { kind: "pending" }
  | { kind: "slow_down"; interval?: number }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "failed"; message: string };

const signInFailed = (message: string) => new KodelError("PLUGIN_FAILED", message);

async function post(
  get: typeof fetch,
  url: string,
  fields: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const problem = oauthUrlProblem(url);
  if (problem !== undefined) throw new KodelError("PLUGIN_PERMISSION_DENIED", problem);
  const response = await get(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "kodel",
    },
    body: new URLSearchParams(fields).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const text = await response.text();
  if (text.length > MAX_ANSWER) return { status: response.status, body: undefined };
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: undefined };
  }
}

const clientFields = (c: OAuthClient): Record<string, string> => ({
  client_id: c.client_id,
  ...(c.client_secret === undefined ? {} : { client_secret: c.client_secret }),
});

/**
 * Ask the service for a device code. The page it sends the person to must be on one of the sign-in's own hosts of
 * the manifest: otherwise the sign-in is refused (a service that sends the person elsewhere is not the one trusted).
 */
export async function startDeviceFlow(
  decl: PluginAuthDecl,
  client: OAuthClient,
  get: typeof fetch,
): Promise<DeviceStarted> {
  if (decl.device_url === undefined) throw signInFailed(`sign-in ${decl.name} has no device_url`);
  let answer: { status: number; body: unknown };
  try {
    answer = await post(get, decl.device_url, {
      ...clientFields(client),
      ...(decl.scopes && decl.scopes.length > 0 ? { scope: decl.scopes.join(" ") } : {}),
    });
  } catch (e) {
    if (e instanceof KodelError) throw e;
    throw signInFailed(`the node could not reach ${new URL(decl.device_url).hostname}`);
  }
  const parsed = deviceAnswer.safeParse(answer.body);
  if (answer.status < 200 || answer.status >= 300 || !parsed.success) {
    throw signInFailed(`${new URL(decl.device_url).hostname} did not start a sign-in`);
  }
  const d = parsed.data;
  if (!isSignInPage(decl, d.verification_uri)) {
    throw new KodelError(
      "PLUGIN_PERMISSION_DENIED",
      `the service sends the person to ${safeHost(d.verification_uri)}, which is not a host of sign-in ${decl.name}`,
    );
  }
  const complete =
    d.verification_uri_complete !== undefined && isSignInPage(decl, d.verification_uri_complete)
      ? d.verification_uri_complete
      : undefined;
  return {
    device_code: d.device_code,
    user_code: d.user_code,
    verification_uri: d.verification_uri,
    ...(complete === undefined ? {} : { verification_uri_complete: complete }),
    expires_in: d.expires_in,
    interval: d.interval ?? 5,
  };
}

const safeHost = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "an address that is not one";
  }
};

const grantOf = (t: z.infer<typeof tokenAnswer>): TokenGranted => {
  const scopes = t.scope
    ?.split(" ")
    .map((s) => s.trim())
    .filter((s) => s !== "" && TOKEN_WORD.test(s));
  return {
    access_token: t.access_token,
    token_type: t.token_type ?? "Bearer",
    ...(t.expires_in === undefined ? {} : { expires_in: t.expires_in }),
    ...(t.refresh_token === undefined ? {} : { refresh_token: t.refresh_token }),
    ...(scopes === undefined ? {} : { scopes }),
  };
};

/** One poll of the token address for a device code. */
export async function pollDeviceToken(
  decl: PluginAuthDecl,
  client: OAuthClient,
  deviceCode: string,
  get: typeof fetch,
): Promise<TokenPoll> {
  const tokenUrl = decl.token_url;
  if (tokenUrl === undefined) return { kind: "failed", message: "the sign-in has no token_url" };
  let answer: { status: number; body: unknown };
  try {
    answer = await post(get, tokenUrl, {
      ...clientFields(client),
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
    });
  } catch (e) {
    if (e instanceof KodelError && e.code === "PLUGIN_PERMISSION_DENIED") {
      return { kind: "failed", message: e.message };
    }
    // Out of reach for a moment: the caller tries again until the code expires.
    return { kind: "pending" };
  }
  const granted = tokenAnswer.safeParse(answer.body);
  if (answer.status >= 200 && answer.status < 300 && granted.success) {
    return { kind: "granted", token: grantOf(granted.data) };
  }
  const refused = errorAnswer.safeParse(answer.body);
  if (!refused.success) return { kind: "pending" };
  switch (refused.data.error) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return refused.data.interval === undefined
        ? { kind: "slow_down" }
        : { kind: "slow_down", interval: refused.data.interval };
    case "access_denied":
      return { kind: "denied" };
    case "expired_token":
      return { kind: "expired" };
    default:
      return { kind: "failed", message: `${new URL(tokenUrl).hostname} refused the sign-in` };
  }
}

/**
 * Trade a refresh token for new tokens; undefined when the service gave none (refused it, out of reach, a bad
 * answer): the caller keeps what it has until it expires.
 */
export async function refreshToken(
  tokenUrl: string,
  client: OAuthClient,
  refresh: string,
  get: typeof fetch,
): Promise<TokenGranted | undefined> {
  try {
    const answer = await post(get, tokenUrl, {
      ...clientFields(client),
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    const granted = tokenAnswer.safeParse(answer.body);
    if (answer.status < 200 || answer.status >= 300 || !granted.success) return undefined;
    return grantOf(granted.data);
  } catch {
    return undefined;
  }
}
