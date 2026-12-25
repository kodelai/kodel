/**
 * Typed errors with stable string codes. The codes are part of the tool contract (its error
 * codes section): never rename one without a format bump.
 */
export const ERROR_CODES = [
  "UNKNOWN_PIPELINE",
  "PIPELINE_AMBIGUOUS",
  "PIPELINE_INVALID",
  "UNKNOWN_NODE",
  "NODE_NOT_RUNNING",
  "ATTEMPT_MISMATCH",
  "MISSING_REQUIRED_RESULT",
  "INCOMPLETE_RESULT",
  "INVALID_RESULT_ROWS",
  "MISSING_REQUIRED_VALUE",
  "RESULT_TOO_LARGE",
  "CHECK_FAILED",
  "STATE_MODIFIED_EXTERNALLY",
  "UNSUPPORTED_FORMAT",
  "UNSUPPORTED_FORMAT_FEATURE",
  "UNKNOWN_RUN",
  "INVALID_ARGUMENTS",
  "STATE_LOCKED",
  "UNKNOWN_OUTCOME",
  "WORKDIR_MISSING",
  "WORKDIR_INVALID",
  "WORKDIR_CREATE_FAILED",
  "CONFIG_INVALID",
  "GIT_REQUIRED",
  "PIPELINE_CHANGE_REFUSED",
  "UNKNOWN_TOPIC",
  "TASKS_DISABLED",
  "TASK_NOT_FOUND",
  "INVALID_TASK",
  "TASK_UNSUPPORTED",
  "TASK_TRANSITION_REFUSED",
  "TASK_FIELDS_REQUIRED",
  "TASK_RATE_LIMITED",
  "TASK_AUTH_FAILED",
  "TASK_ADAPTER_FAILED",
  "TASK_KEY_UNAVAILABLE",
  "TASK_ALREADY_DONE",
  "NO_PROJECT",
  "HISTORY_PATH_OUTSIDE_PROJECT",
  "HISTORY_SESSION_UNREADABLE",
  "INVALID_CURSOR",
  "HISTORY_UNAVAILABLE",
  "RUN_FINISHED",
  "UNKNOWN_WORKSPACE",
  "PATH_REFUSED",
  "FILE_NOT_FOUND",
  "SECRET_IN_RECORD",
  "STALE_EPOCH",
  "ARCHIVE_INVALID",
  "PLUGIN_NOT_FOUND",
  "PLUGIN_UNTRUSTED",
  "PLUGIN_API_UNSUPPORTED",
  "PLUGIN_INVALID",
  "PLUGIN_FAILED",
  "PLUGIN_UNSUPPORTED",
  "PLUGIN_NETWORK_DENIED",
  "PLUGIN_PERMISSION_DENIED",
  "PLUGIN_NO_RUN",
  "PLUGIN_SIGNED_OUT",
  "PLUGIN_RATE_LIMITED",
  "PLUGIN_RESPONSE_TOO_LARGE",
  "PLUGIN_TIMEOUT",
  "PLUGIN_CANCELLED",
  // The sidecar of a plugin (TASK browser, stage 1) serves one step of a run at a time.
  "SIDECAR_IN_OTHER_STEP",
  // The screen of a sidecar (stage 4, 7): a person drives it now; a watched host is opened only while someone looks.
  "SCREEN_HELD_BY_PERSON",
  "SCREEN_NEEDS_WATCHER",
  // The environment of a plugin's step (TASK-RDET part 6): thrown by a plugin, never by the node. The step waits for
  // the person; the agent's attempt is not spent.
  "ENV_AUTH_EXPIRED",
  "ENV_NO_ACCESS",
  "ENV_UNAVAILABLE",
  "ENV_REJECTED",
  "ENV_NOT_FOUND",
  "ENV_RATE_LIMITED",
  "GATE_COMMENTS_UNDECIDED",
  "GATE_OUTDATED",
  "GATE_RERUN_RUNNING",
  "NOT_AT_GATE",
  "CONNECTOR_UNAVAILABLE",
  "SKILL_UNAVAILABLE",
  "CONNECTOR_NOT_IN_STEP",
  "CODE_AUTH_FAILED",
  "CODE_RATE_LIMITED",
  "CODE_NOT_FOUND",
  "CODE_ADAPTER_FAILED",
  "TEMPLATE_AMBIGUOUS",
  "WORKSPACE_SETUP_FAILED",
  "INVALID_ASK",
  "QUESTION_OPEN",
  "AMBIGUOUS_STEP",
  "FINDINGS_UNANSWERED",
  "RECHECK_NOT_ALLOWED",
  "SETTINGS_CHANGED",
  "SETTINGS_INVALID",
  "SETTINGS_WRITE_FAILED",
  "SETTINGS_NOT_ON_NODE",
  "NOTHING_TO_CHANGE",
  "INTERVENTION_OPEN",
  "OVERRIDE_STALE",
  "ROLE_REQUIRED",
  "WORKSPACE_SETUP_MISSING",
  "SANDBOX_MODE_UNAVAILABLE",
  "WORKSPACE_MODE_CHANGED",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Shape returned to tool callers on failure. `issues` lists what was wrong with the arguments;
 * `details` is the one place for any other data a code carries (`retry_after_s`, `applied`,
 * `missing`, `adapter_code` of the task tools), so a new datum never claims a top-level key.
 */
export interface ToolError {
  ok: false;
  code: ErrorCode;
  message: string;
  issues?: unknown[];
  details?: Record<string, unknown>;
}

export class KodelError extends Error {
  readonly code: ErrorCode;
  readonly issues: unknown[] | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    issues?: unknown[],
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KodelError";
    this.code = code;
    this.issues = issues;
    this.details = details;
  }

  override toString(): string {
    return `${this.code}: ${this.message}`;
  }

  toToolError(issues: unknown[] | undefined = this.issues): ToolError {
    const error: ToolError = { ok: false, code: this.code, message: this.message };
    if (issues !== undefined) error.issues = issues;
    if (this.details !== undefined) error.details = this.details;
    return error;
  }
}

/** The codes of the environment a plugin throws (`ENV_*`): the step waits for the person. */
export const ENV_ERROR_CODES = [
  "ENV_AUTH_EXPIRED",
  "ENV_NO_ACCESS",
  "ENV_UNAVAILABLE",
  "ENV_REJECTED",
  "ENV_NOT_FOUND",
  "ENV_RATE_LIMITED",
] as const;
export type EnvErrorCode = (typeof ENV_ERROR_CODES)[number];
export const isEnvCode = (code: unknown): code is EnvErrorCode =>
  typeof code === "string" && (ENV_ERROR_CODES as readonly string[]).includes(code);
