/**
 * MCP connectors (TASK-YX58): the outside MCP servers a run's agent and the node's manager may call, and the rules
 * that decide which tools of them a step gets. Pure: tool masks, the plan of access a step or a session gets (worked
 * out from a pipeline's `tools` in `step-tools.ts`), the check of one call, the record of one call, and the `ConnectorSource` contract a source of connectors implements (the local catalog of
 * the node in `@kodel-ai/local`, Kodel Server later). No I/O here.
 *
 * A pipeline only asks: what a step gets is its request, within what the person granted the project, within the
 * tools the person approved in the catalog. A pipeline lives in the repository and an agent can propose one, so it
 * can never grant anything itself.
 */
import { z } from "zod/v3";
import type { ErrorCode } from "./errors";
import { KodelError } from "./errors";
import type { CallOptions } from "./tasks";

// ── names and masks ─────────────────────────────────────────────────────────

/** A connector's id (a plugin's id, for a plugin of tools): its tools are served as `mcp_<id>__<tool>` or `<id>__<tool>`. */
export const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** Ids a connector cannot take: the name of kodel's own server. */
export const RESERVED_CONNECTOR_IDS: ReadonlySet<string> = new Set(["kodel"]);

/** A tool mask: a tool's name, where `*` stands for any run of characters (no other pattern syntax). */
export const TOOL_MASK = /^[A-Za-z0-9_.*-]{1,128}$/;

/** Whether `tool` matches `mask`: `*` is any run of characters, everything else is literal and case-sensitive. */
export function matchesMask(mask: string, tool: string): boolean {
  const parts = mask.split("*");
  if (parts.length === 1) return mask === tool;
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (!tool.startsWith(first) || tool.length < first.length + last.length) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = tool.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return tool.endsWith(last) && tool.length - last.length >= at;
}

/** The tools of `tools` that one of `masks` matches; `undefined` masks match every tool. Order kept. */
export function filterTools(
  tools: readonly string[],
  masks: readonly string[] | undefined,
): string[] {
  if (masks === undefined) return [...tools];
  return tools.filter((tool) => masks.some((mask) => matchesMask(mask, tool)));
}

// ── access ──────────────────────────────────────────────────────────────────

/** What a source knows of one connector it serves to a scope (a project, or the node's manager). */
export interface ConnectorFacts {
  id: string;
  /**
   * `ready`: it can be called. `needs_secret`: a secret it names is not set. `needs_auth`: its sign-in (OAuth) is
   * missing or expired. `untrusted`: its command or code changed since the person trusted it, or was never trusted.
   * `unavailable`: configured and allowed, but it does not answer.
   */
  state: "ready" | "needs_secret" | "needs_auth" | "untrusted" | "unavailable";
  /** The tools the person approved in the catalog (after its own masks), by name. */
  tools: readonly string[];
  /** The person's grant to the scope: masks, or `all`; undefined when the scope has no grant of this connector. */
  grant: readonly string[] | "all" | undefined;
  /** For the person: what to do (the secret's name, the command). Never a value. */
  detail?: string;
  /** A trusted plugin's tools (`<plugin>.<tool>` in a pipeline) or an MCP server's (`mcp.<id>.<tool>`); `mcp` if absent. */
  kind?: "plugin" | "mcp";
  /** Tools its manifest marks `explicit`: never given implicitly, only where a pipeline names its plugin. */
  explicit?: readonly string[];
  /**
   * A plugin of dynamic tools (part 8): `tools` holds the list its process gave last, which may change while a session
   * goes; an engine's allow list names the whole plugin (`<plugin>__*`) rather than each tool.
   */
  dynamic?: true;
}

export const CONNECTOR_STATUSES = [
  "available",
  "not_configured",
  "not_granted",
  "untrusted",
  "needs_secret",
  "needs_auth",
  "unavailable",
  "no_tools_match",
  "plugin_off",
] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

/** The access of one requested connector: its status and, when available, the tools the step may call. */
export interface ConnectorAccess {
  name: string;
  /** What serves it, as the reference named it (`plugin` or `mcp`). */
  kind?: "plugin" | "mcp";
  required: boolean;
  status: ConnectorStatus;
  /** Empty unless `available`. */
  tools: string[];
  detail?: string;
}

/** What a step or a session gets from an evaluation: the tools per connector, what blocks it, what it goes without. */
export interface ConnectorPlan {
  /** Connector id to the tools it may call, in the order of the request. */
  allowed: Map<string, string[]>;
  /** Required connectors that are not available: the run does not start, or the step waits for the person. */
  blocking: ConnectorAccess[];
  /** Optional connectors that are not available: the step goes on without them and is told. */
  dropped: ConnectorAccess[];
}

export function connectorPlan(access: readonly ConnectorAccess[]): ConnectorPlan {
  const plan: ConnectorPlan = { allowed: new Map(), blocking: [], dropped: [] };
  for (const a of access) {
    if (a.status === "available") plan.allowed.set(a.name, a.tools);
    else if (a.required) plan.blocking.push(a);
    else plan.dropped.push(a);
  }
  return plan;
}

const STATUS_WORDS: Record<Exclude<ConnectorStatus, "available">, string> = {
  not_configured: "is not in the node's catalog",
  not_granted: "is not granted to this project",
  untrusted: "is not trusted (its command or code changed, or was never trusted)",
  needs_secret: "needs a secret that is not set",
  needs_auth: "needs a sign-in",
  unavailable: "does not answer",
  no_tools_match: "has no approved and granted tool that the pipeline's tools match",
  plugin_off: "is off in this project",
};

/** One line for the person or the agent: `github is not granted to this project (…)`. */
export function describeAccess(a: ConnectorAccess): string {
  if (a.status === "available") return `${a.name}: ${a.tools.join(", ")}`;
  return `${a.name} ${STATUS_WORDS[a.status]}${a.detail === undefined ? "" : ` (${a.detail})`}`;
}

/** How a refusal for connectors begins: the board knows it by these words (F33 of the GitHub e2e). */
export const CONNECTORS_UNAVAILABLE = "the pipeline needs connectors that are not available";

/** The connectors a refusal names, each with its status; undefined for words that are not such a refusal. */
export function connectorsOfRefusal(
  text: string,
): { name: string; status: Exclude<ConnectorStatus, "available"> }[] | undefined {
  const at = text.indexOf(`${CONNECTORS_UNAVAILABLE}: `);
  if (at === -1) return undefined;
  const rest = text
    .slice(at + CONNECTORS_UNAVAILABLE.length + 2)
    .replace(/; nothing is started$/, "");
  const statuses = Object.entries(STATUS_WORDS) as [
    Exclude<ConnectorStatus, "available">,
    string,
  ][];
  // Each part is `<id> <words>`: an id has no space, so the words follow its first space; a part that does not
  // read so (a piece of a detail) is left out.
  const found = rest.split("; ").flatMap((part) => {
    const space = part.indexOf(" ");
    if (space <= 0) return [];
    const after = part.slice(space + 1);
    const hit = statuses.find(([, words]) => after.startsWith(words));
    return hit === undefined ? [] : [{ name: part.slice(0, space), status: hit[0] }];
  });
  return found.length === 0 ? undefined : found;
}

/** The refusal of a start (or the reason of a pause) when required connectors are not available. */
export function connectorsUnavailableError(blocking: readonly ConnectorAccess[]): KodelError {
  const code: ErrorCode = "CONNECTOR_UNAVAILABLE";
  return new KodelError(
    code,
    `${CONNECTORS_UNAVAILABLE}: ${blocking.map(describeAccess).join("; ")}`,
    undefined,
    {
      connectors: blocking.map((a) => ({
        name: a.name,
        status: a.status,
        ...(a.detail === undefined ? {} : { detail: a.detail }),
      })),
    },
  );
}

/**
 * The check of one call, made outside the agent before it reaches the connector: the tool must be one the step got.
 * `allowed` is the plan of the step (or the union of the steps a session holds at once). Throws
 * `CONNECTOR_NOT_IN_STEP`, which names the step.
 */
export function checkConnectorCall(
  allowed: ReadonlyMap<string, readonly string[]>,
  call: { connector: string; tool: string; step?: string },
): void {
  if (allowed.get(call.connector)?.includes(call.tool) === true) return;
  const where = call.step === undefined ? "this session" : `step "${call.step}"`;
  const got = allowed.get(call.connector);
  throw new KodelError(
    "CONNECTOR_NOT_IN_STEP",
    got === undefined
      ? `connector "${call.connector}" is not available to ${where}`
      : `tool "${call.tool}" of connector "${call.connector}" is not available to ${where}; it may call: ${got.join(", ")}`,
    undefined,
    {
      connector: call.connector,
      tool: call.tool,
      ...(call.step === undefined ? {} : { step: call.step }),
    },
  );
}

// ── the record of one call ──────────────────────────────────────────────────

export const CONNECTOR_CALL_FORMAT = 1;
/** The most of a call's arguments kept, as JSON text, after redaction. */
export const CONNECTOR_ARGS_LIMIT = 16 * 1024;
/** The most of a call's result kept, as text, after redaction. */
export const CONNECTOR_EXCERPT_LIMIT = 4 * 1024;
/** How deep redaction by key name walks the arguments. */
export const CONNECTOR_REDACT_DEPTH = 6;

/** A key whose value is a credential, whatever it holds. */
export const SECRET_KEY =
  /(^|[_-])(headers?|env|token|secret|password|passwd|api[_-]?key|auth|authorization|credentials?|private[_-]?key|cookie)([_-]|$)/i;

export const CONNECTOR_CALL_STATUSES = ["ok", "error", "denied", "unavailable"] as const;
export type ConnectorCallStatus = (typeof CONNECTOR_CALL_STATUSES)[number];

export const connectorCallSchema = z
  .object({
    v: z.literal(CONNECTOR_CALL_FORMAT),
    at: z.string().datetime(),
    connector: z.string().regex(CONNECTOR_ID),
    tool: z.string().min(1).max(200),
    /** Absent for a call outside a run (a session started by hand, the manager). */
    run: z.string().min(1).max(64).optional(),
    node_slug: z.string().min(1).max(63).optional(),
    attempt: z.number().int().positive().optional(),
    /** The session that made it (`kw-…`, `kx-…`, a manager's). */
    session: z.string().min(1).max(128).optional(),
    status: z.enum(CONNECTOR_CALL_STATUSES),
    /** The error code, for `error`, `denied` and `unavailable`. */
    code: z.string().min(1).max(64).optional(),
    duration_ms: z.number().int().nonnegative(),
    /** The arguments as redacted JSON text; absent where the connector keeps no arguments (`log: args_off`). */
    args: z
      .string()
      .max(CONNECTOR_ARGS_LIMIT + 64)
      .optional(),
    args_truncated: z.literal(true).optional(),
    result: z
      .object({
        bytes: z.number().int().nonnegative(),
        excerpt: z
          .string()
          .max(CONNECTOR_EXCERPT_LIMIT + 64)
          .optional(),
        truncated: z.literal(true).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ConnectorCall = z.infer<typeof connectorCallSchema>;

/** Parses a stored record: `UNSUPPORTED_FORMAT` for another `v` ("cannot read"), `INVALID_ARGUMENTS` for a malformed one. */
export function parseConnectorCall(value: unknown): ConnectorCall {
  if (
    typeof value === "object" &&
    value !== null &&
    "v" in value &&
    value.v !== CONNECTOR_CALL_FORMAT
  ) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `cannot read a connector call record of format ${String(value.v)} (this engine reads ${CONNECTOR_CALL_FORMAT})`,
    );
  }
  const parsed = connectorCallSchema.safeParse(value);
  if (!parsed.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "a connector call record is malformed",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

const MARK = "***";

/** The arguments with every value under a credential-like key replaced, `CONNECTOR_REDACT_DEPTH` levels down. */
export function redactArgsByKey(value: unknown, depth = 0): unknown {
  if (depth >= CONNECTOR_REDACT_DEPTH)
    return value === null || typeof value !== "object" ? value : MARK;
  if (Array.isArray(value)) return value.map((item) => redactArgsByKey(item, depth + 1));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? MARK : redactArgsByKey(item, depth + 1),
    ]),
  );
}

/** `text` cut to `limit` characters with a marker that says how much was dropped. */
export function cutConnectorText(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: `${text.slice(0, limit)}…[truncated ${text.length - limit} chars]`,
    truncated: true,
  };
}

// ── the contract of a source ────────────────────────────────────────────────

/** Who a connector is served to: the agents of a project, or the node's manager. */
export type ConnectorScope = { kind: "project"; project: string } | { kind: "manager" };

/** A connector as a source lists it: what a person reads, never a secret's value. */
export interface ConnectorInfo {
  id: string;
  title?: string;
  /** `http`, `stdio`, `plugin`, or the source's own word (`kodel-server`). */
  transport: string;
  /** The source that serves it (`local`, `kodel-server`). */
  source: string;
  facts: ConnectorFacts;
}

/** One approved tool of a connector. */
export interface ConnectorTool {
  name: string;
  description?: string;
  /** JSON Schema of its input, as the server declared it. */
  input_schema: Record<string, unknown>;
  /** The server's `readOnlyHint`. A hint for the person, never trusted for a decision. */
  read_only?: boolean;
  /** A plugin's tool its manifest marks `explicit`: given only where a pipeline names its plugin. */
  explicit?: boolean;
  /** A tool of a plugin's dynamic list (part 8): approved with the plugin, not one by one; it may go away. */
  dynamic?: boolean;
}

/** What one call returns, as MCP's `tools/call` result. */
export interface ConnectorCallResult {
  content: unknown[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/**
 * The step of a run a call is made on, as the server that serves the run reads it from the run's state: never from the
 * agent's arguments. A plugin's tool gets the run's working copy (`ctx.run`) through it.
 */
export interface ConnectorCallRun {
  id: string;
  attempt: number;
  /** The step's slug. */
  step: string;
}

export interface ConnectorCallOptions extends CallOptions {
  /** The run step the call is made on; absent for a session with no run, a manager, or a run with no single open step. */
  run?: ConnectorCallRun;
}

/** An open connection to one connector, for one scope. */
export interface ConnectorChannel {
  call(
    tool: string,
    args: Record<string, unknown>,
    o: ConnectorCallOptions,
  ): Promise<ConnectorCallResult>;
  close(): Promise<void>;
}

/** A connector an agent proposes: names of secrets only, never a value. A person accepts it or not. */
export interface ConnectorProposal {
  id: string;
  title?: string;
  transport:
    | { kind: "http"; url: string; headers?: Record<string, string> }
    | { kind: "stdio"; command: string[]; env?: Record<string, string> };
  /** Why the agent asks for it, for the person. */
  reason: string;
  /** The grant it asks for: masks, or all. */
  grant?: string[] | "all";
}

/**
 * A source of connectors: the node's catalog (`local`), or Kodel Server's registry later. Every call takes the scope,
 * and the source answers only for what the person granted that scope; the engine never sees how a connector is
 * reached or with which credential.
 */
export interface ConnectorSource {
  /** `local`, `kodel-server`. */
  readonly kind: string;
  /** The connectors this scope may see, each with its facts. */
  list(scope: ConnectorScope, o: CallOptions): Promise<ConnectorInfo[]>;
  /** The facts of the given connectors (one for each id the source knows; an unknown id is left out). */
  facts(ids: readonly string[], scope: ConnectorScope, o: CallOptions): Promise<ConnectorFacts[]>;
  /** The approved tools of one connector, with their schemas. */
  tools(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorTool[]>;
  /** A connection for calls; the caller checks every call (`checkConnectorCall`) before it is made. */
  open(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorChannel>;
  /** Keeps a proposal for the person; never changes the catalog or a grant. */
  propose?(proposal: ConnectorProposal, o: CallOptions): Promise<{ id: string }>;
}
