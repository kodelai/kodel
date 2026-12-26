import { PLUGIN_ERROR } from "./markers";

/** Kodel's own codes (section 17): the set is open, so treat a code you do not know as a general error. */
export const KODEL_ERROR_CODES = [
  "PLUGIN_INVALID",
  "PLUGIN_API_UNSUPPORTED",
  "PLUGIN_UNSUPPORTED",
  "PLUGIN_UNTRUSTED",
  "PLUGIN_NETWORK_DENIED",
  "PLUGIN_PERMISSION_DENIED",
  "PLUGIN_NO_RUN",
  "PLUGIN_SIGNED_OUT",
  "PLUGIN_RATE_LIMITED",
  "PLUGIN_RESPONSE_TOO_LARGE",
  "PLUGIN_TIMEOUT",
  "PLUGIN_CANCELLED",
  "PLUGIN_FAILED",
] as const;

/**
 * The codes of the environment: a plugin throws one when the step cannot go on without the person (a sign-in expired,
 * no access, the service is down or refuses by its rules, a thing the person must create, a rate limit). The step
 * stops and waits for them; the agent's attempt is not spent. `ENV_RATE_LIMITED` with `details.retry_at` less than an
 * hour away is waited out by the engine. Use one only when nothing but the person can help: "no pull request yet" is
 * an ordinary answer, not `ENV_NOT_FOUND`.
 */
export const ENV_ERROR_CODES = [
  "ENV_AUTH_EXPIRED",
  "ENV_NO_ACCESS",
  "ENV_UNAVAILABLE",
  "ENV_REJECTED",
  "ENV_NOT_FOUND",
  "ENV_RATE_LIMITED",
] as const;
export type EnvErrorCode = (typeof ENV_ERROR_CODES)[number];

/** Whether a code is one of the environment's (`ENV_ERROR_CODES`). */
export const isEnvErrorCode = (code: unknown): code is EnvErrorCode =>
  typeof code === "string" && (ENV_ERROR_CODES as readonly string[]).includes(code);

/** The one shape of an error on the wire. */
export interface PluginErrorShape {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

/**
 * A plugin's own code: capital letters, digits and `_`. `PLUGIN_` is Kodel's (a plugin passing one on is seen as
 * `PLUGIN_FAILED` unless Kodel gave it that error in the same call), and `ENV_` holds only `ENV_ERROR_CODES`.
 */
export const PLUGIN_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Why a code would not reach Kodel as written, or undefined when it would. */
export function pluginErrorCodeProblem(code: string): string | undefined {
  if (!PLUGIN_ERROR_CODE.test(code))
    return `the error code ${JSON.stringify(code)} is not capital letters, digits and _`;
  if (code.startsWith("ENV_") && !isEnvErrorCode(code))
    return `${code} is not a code of the environment (${ENV_ERROR_CODES.join(", ")})`;
  return undefined;
}

/**
 * An error with a code: what a plugin throws, and what Kodel's errors arrive as. A plain `Error` thrown by a plugin is
 * a `PluginError` with the code `PLUGIN_FAILED`.
 */
export class PluginError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly retryable?: boolean;
  readonly [PLUGIN_ERROR] = true;

  constructor(
    code: string,
    message: string,
    o: { details?: Record<string, unknown>; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = "PluginError";
    const problem = pluginErrorCodeProblem(code);
    if (problem !== undefined && !(KODEL_ERROR_CODES as readonly string[]).includes(code)) {
      // In the plugin's process stderr is its log: the author sees why the error arrives as PLUGIN_FAILED.
      console.warn(`PluginError: ${problem}; it reaches Kodel as PLUGIN_FAILED`);
    }
    this.code = problem === undefined ? code : "PLUGIN_FAILED";
    if (o.details !== undefined) this.details = o.details;
    if (o.retryable !== undefined) this.retryable = o.retryable;
  }

  toJSON(): PluginErrorShape {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
    };
  }

  /** Any thrown value as the error Kodel sees: a `PluginError` as it is, anything else `PLUGIN_FAILED`. */
  static from(e: unknown): PluginError {
    if (e instanceof PluginError) return e;
    if (isPluginError(e)) {
      return new PluginError(e.code, e.message, {
        ...(e.details === undefined ? {} : { details: e.details }),
        ...(e.retryable === undefined ? {} : { retryable: e.retryable }),
      });
    }
    const message = e instanceof Error ? e.message : String(e);
    return new PluginError("PLUGIN_FAILED", message, { cause: e });
  }
}

/**
 * Whether a value is an error with a code (and, given `code`, that one). Errors of another copy of this package, and
 * errors Kodel rebuilt from the wire, count too: it reads the mark, not the class.
 */
export function isPluginError(e: unknown, code?: string): e is PluginError {
  if (typeof e !== "object" || e === null) return false;
  const v = e as { code?: unknown; message?: unknown; name?: unknown; [PLUGIN_ERROR]?: unknown };
  const marked = v[PLUGIN_ERROR] === true || v.name === "PluginError";
  if (!marked || typeof v.code !== "string" || typeof v.message !== "string") return false;
  return code === undefined || v.code === code;
}
