/**
 * The connectors kodel's own MCP server serves to an agent (TASK-YX58, decision: served by kodel's server, not as
 * servers of their own). The server runs outside the agent's sandbox (in the session's holder, TASK-M4CA), so the
 * secrets are put in here and the agent never sees one.
 *
 * - The tools: from the approved snapshots, so nothing is started to list them, except a plugin of dynamic tools (part 8),
 *   whose process gives its list; when such a list changes (`onToolsChanged`) the server lists them again. For a
 *   run, the union of what its pipeline's agent steps are given (each step's `tools`, `step-tools.ts`); for a session
 *   with no run or a manager, the implicit grant (every granted tool that is not `explicit`). A plugin's tool is
 *   `<plugin>__<tool>`, an MCP connector's `mcp_<id>__<tool>`.
 * - Every call is checked before it reaches the connector: for a run, against the steps an agent works now (read
 *   from the run's state at each call, so a step that ended lends nothing to the next); then the grant and the
 *   approval as they stand now. A refusal is `CONNECTOR_NOT_IN_STEP` or `CONNECTOR_UNAVAILABLE`, and it is recorded.
 * - Every call is recorded (`connector-calls/<run>.jsonl` in the project's folder of the state base, never in the
 *   repository), its arguments redacted by key name and by the rules, cut; of the result its size and an excerpt.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  allowanceOf,
  CONNECTOR_ARGS_LIMIT,
  CONNECTOR_CALL_FORMAT,
  CONNECTOR_EXCERPT_LIMIT,
  type ConnectorCall,
  type ConnectorCallResult,
  type ConnectorChannel,
  type ConnectorFacts,
  type ConnectorScope,
  type ConnectorSource,
  checkConnectorCall,
  cutConnectorText,
  KodelError,
  parseServedToolName,
  redactArgsByKey,
  redactDeep,
  redactText,
  servedToolName,
  type ToolList,
  type ToolSourceKind,
  toolSourceKindOf,
} from "@kodel-ai/pipeline-core";
import { type DynamicToolsKeeper, dynamicTools } from "../plugins/dynamic-tools";

/** The refusal of a tool a channel does not serve (`source.ts`), as opposed to a connector that went away. */
const NOT_SERVED = /^tool ".*" of connector ".*" is not served/;

/** A tool as kodel's server lists it. */
export interface GatewayTool {
  name: string;
  /** A plugin's tool or an MCP connector's. */
  kind: ToolSourceKind;
  connector: string;
  tool: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
  /** A tool of a plugin's dynamic list (part 8). */
  dynamic?: true;
}

/** What the gateway reads of the run its agent works, at each call. */
export interface GatewayRun {
  id: string;
  /** The `tools` list of each agent step of the run's pipeline (as pinned at its start); undefined: implicit. */
  steps(): Promise<{ slug: string; tools: ToolList | undefined }[]>;
  /** The steps an agent works now, with their attempts. */
  open(): Promise<{ slug: string; attempt: number }[]>;
}

export interface GatewayInput {
  source: ConnectorSource;
  scope: ConnectorScope;
  /** The run the server's agent works; none for a session with no run or a manager (the implicit grant applies). */
  run?: GatewayRun;
  /** Where the record of each call goes; nothing is recorded without it. */
  journalDir?: string;
  /** The session that serves (`kw-…`, `kx-…`), for the records. */
  session?: string;
  now?: () => Date;
  /** The dynamic tool lists of the plugins (part 8) the source reads; the module's own by default. */
  dynamic?: DynamicToolsKeeper;
  /**
   * The project's own redaction (its rules besides kodel's), applied to every text of an answer before the agent
   * reads it: a CI log a tool hands back may hold what the project keeps secret.
   */
  redact?: (text: string) => string;
  /**
   * The images a plugin's tool answered on a step of the run (a browser's screenshot), as given: kept with the step by
   * kodel itself, not left to the agent. A failure to keep one is its own; the answer goes to the agent all the same.
   */
  onImages?: (
    on: { connector: string; tool: string; step: string; attempt: number },
    images: { mime: string; data: string }[],
  ) => Promise<void>;
}

/** The images of an answer: its `image` parts with base64 data, in order. */
export function imagesOf(result: unknown): { mime: string; data: string }[] {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const out: { mime: string; data: string }[] = [];
  for (const part of content) {
    const p = part as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (p?.type === "image" && typeof p.data === "string" && typeof p.mimeType === "string") {
      out.push({ mime: p.mimeType, data: p.data });
    }
  }
  return out;
}

const o = (signal?: AbortSignal) => ({ signal: signal ?? AbortSignal.timeout(600_000) });

export class ConnectorGateway {
  private readonly channels = new Map<string, Promise<ConnectorChannel>>();

  constructor(private readonly input: GatewayInput) {}

  /** The facts of every source the scope sees, each with its kind. */
  private async facts(signal?: AbortSignal): Promise<ConnectorFacts[]> {
    const { source, scope } = this.input;
    return (await source.list(scope, o(signal))).map((c) => ({
      ...c.facts,
      kind: c.facts.kind ?? toolSourceKindOf(c.transport),
    }));
  }

  /** The lists whose union is served: each agent step's, or the implicit grant with no run. */
  private async lists(): Promise<(ToolList | undefined)[]> {
    if (this.input.run === undefined) return [undefined];
    return (await this.input.run.steps()).map((s) => s.tools);
  }

  /** The tools to serve for the life of the server: those available now, from the approvals; none is started. */
  async tools(signal?: AbortSignal): Promise<GatewayTool[]> {
    const { source, scope } = this.input;
    const lists = await this.lists();
    if (lists.length === 0) return [];
    let facts = await this.facts(signal);
    // A plugin of dynamic tools gives its list once its process runs: asked here (the facts read only what is kept).
    const dynamic = facts.filter(
      (f) => f.dynamic === true && f.grant !== undefined && f.state === "ready",
    );
    if (dynamic.length > 0) {
      await Promise.all(
        dynamic.map((f) => source.tools(f.id, scope, o(signal)).catch(() => undefined)),
      );
      facts = await this.facts(signal);
    }
    const kinds = new Map(facts.map((f) => [f.id, f.kind ?? "mcp"]));
    const out: GatewayTool[] = [];
    for (const [id, names] of allowanceOf(lists, facts)) {
      const kind = kinds.get(id) ?? "mcp";
      const defs = await source.tools(id, scope, o(signal));
      for (const t of defs) {
        if (!names.includes(t.name)) continue;
        out.push({
          name: servedToolName(kind, id, t.name),
          kind,
          connector: id,
          tool: t.name,
          description: `[${kind === "plugin" ? "plugin" : "connector"} ${id}] ${t.description ?? t.name}`,
          input_schema: t.input_schema,
          ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
          ...(t.dynamic === true ? { dynamic: true as const } : {}),
        });
      }
    }
    return out;
  }

  /**
   * Be told when the dynamic tools a plugin gives this scope changed (part 8): the server then lists its tools again and
   * tells its agent (`notifications/tools/list_changed`). Returns the way to stop.
   */
  onToolsChanged(fn: () => void): () => void {
    const { scope } = this.input;
    const project = scope.kind === "project" ? scope.project : "@manager";
    return (this.input.dynamic ?? dynamicTools).onChange((key) => {
      if (key.project === project) fn();
    });
  }

  /** What a call may reach now, and the step it is made in (the only open one, when there is one). */
  private async allowance(): Promise<{
    allowed: Map<string, string[]>;
    kinds: Map<string, ToolSourceKind>;
    step?: { slug: string; attempt: number };
    steps: string[];
  }> {
    const { run } = this.input;
    const facts = await this.facts();
    const kinds = new Map(facts.map((f) => [f.id, f.kind ?? ("mcp" as const)]));
    if (run === undefined) return { allowed: allowanceOf([undefined], facts), kinds, steps: [] };
    const [steps, open] = await Promise.all([run.steps(), run.open()]);
    const lists = open.map((s) => (steps.find((x) => x.slug === s.slug) ?? { tools: [] }).tools);
    const only = open.length === 1 ? open[0] : undefined;
    return {
      allowed: allowanceOf(lists, facts),
      kinds,
      ...(only === undefined ? {} : { step: only }),
      steps: open.map((s) => s.slug),
    };
  }

  /** Drop a cached channel (only the one given: another call may have opened a new one since) and close it. */
  private async forget(id: string, channel: Promise<ConnectorChannel>): Promise<void> {
    if (this.channels.get(id) === channel) this.channels.delete(id);
    await channel.then((c) => c.close()).catch(() => undefined);
  }

  private channel(id: string): Promise<ConnectorChannel> {
    let channel = this.channels.get(id);
    if (channel === undefined) {
      channel = this.input.source.open(id, this.input.scope, o());
      // A connection that failed is tried again at the next call.
      channel.catch(() => this.channels.delete(id));
      this.channels.set(id, channel);
    }
    return channel;
  }

  /**
   * One call of a served tool: checked, made, redacted and recorded. Throws `KodelError` for a refusal (recorded as
   * `denied`) or a connector that failed (`unavailable`, `error`); a result the server marks as an error is returned.
   */
  async call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ConnectorCallResult> {
    const served = parseServedToolName(name);
    if (served === undefined)
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `"${name}" is not a tool of a plugin or a connector`,
      );
    const parsed = { connector: served.source, tool: served.tool };
    const started = Date.now();
    const at = (this.input.now?.() ?? new Date()).toISOString();
    let step: { slug: string; attempt: number } | undefined;
    let status: ConnectorCall["status"] = "ok";
    let code: string | undefined;
    let result: ConnectorCallResult | undefined;
    try {
      const allowance = await this.allowance();
      step = allowance.step;
      const where = allowance.steps.length === 0 ? undefined : allowance.steps.join(", ");
      if (this.input.run !== undefined && allowance.steps.length === 0) {
        throw new KodelError(
          "CONNECTOR_NOT_IN_STEP",
          `no step of run ${this.input.run.id} is being worked now: a connector is called from a step`,
          undefined,
          { connector: parsed.connector, tool: parsed.tool },
        );
      }
      // `github__x` names a plugin: an MCP connector of that id lends it nothing, nor the other way round.
      const allowed =
        allowance.kinds.get(parsed.connector) === served.kind
          ? allowance.allowed
          : new Map<string, string[]>();
      checkConnectorCall(allowed, {
        ...parsed,
        ...(where === undefined ? {} : { step: where }),
      });
      const opened = this.channel(parsed.connector);
      const channel = await opened;
      try {
        // A plugin's tool called on the one open step of a run gets that run (`ctx.run`), as the run's state says.
        const run =
          served.kind === "plugin" && this.input.run !== undefined && step !== undefined
            ? { id: this.input.run.id, attempt: step.attempt, step: step.slug }
            : undefined;
        result = exceptBinary(
          await channel.call(parsed.tool, args, {
            ...o(signal),
            ...(run === undefined ? {} : { run }),
          }),
          (v) => redactDeep(v),
        );
        const own = this.input.redact;
        if (own !== undefined) result = exceptBinary(result, (v) => mapTexts(v, own));
      } catch (error) {
        // A connector that went away (its process ended, its server is gone) is closed and opened again at the next
        // call; a tool that is not served is a refusal of that tool, and the channel stays.
        if (
          error instanceof KodelError &&
          error.code === "CONNECTOR_UNAVAILABLE" &&
          !NOT_SERVED.test(error.message)
        ) {
          await this.forget(parsed.connector, opened);
        }
        throw error;
      }
      if (result.isError === true) status = "error";
      else if (
        served.kind === "plugin" &&
        step !== undefined &&
        this.input.onImages !== undefined
      ) {
        const images = imagesOf(result);
        if (images.length > 0) {
          await this.input
            .onImages(
              {
                connector: parsed.connector,
                tool: parsed.tool,
                step: step.slug,
                attempt: step.attempt,
              },
              images,
            )
            .catch(() => undefined);
        }
      }
      return result;
    } catch (error) {
      if (error instanceof KodelError) {
        code = error.code;
        status = error.code === "CONNECTOR_NOT_IN_STEP" ? "denied" : "unavailable";
        if (error.code === "CONNECTOR_UNAVAILABLE" && NOT_SERVED.test(error.message)) {
          status = "denied";
        }
      } else {
        status = "error";
      }
      throw error;
    } finally {
      await this.record({
        at,
        connector: parsed.connector,
        tool: parsed.tool,
        ...(step === undefined ? {} : { node_slug: step.slug, attempt: step.attempt }),
        status,
        ...(code === undefined ? {} : { code }),
        duration_ms: Date.now() - started,
        args,
        ...(result === undefined ? {} : { result }),
      }).catch(() => undefined);
    }
  }

  /**
   * A person took a plugin's screen or gave it back (`screen-hub.ts`): one line of the journal of calls, with the hosts
   * that were open (no path, no query) and nothing of what they did. `tool` is `screen`, `args.event` says which.
   */
  async recordScreen(r: { plugin: string; event: string; hosts: string[] }): Promise<void> {
    await this.record({
      at: (this.input.now?.() ?? new Date()).toISOString(),
      connector: r.plugin,
      tool: "screen",
      status: "ok",
      duration_ms: 0,
      args: { event: r.event, hosts: r.hosts },
    }).catch(() => undefined);
  }

  /** A plugin's sidecar was refused a host by its egress proxy: one line, `tool` `network`, the host and port. */
  async recordNetwork(r: {
    plugin: string;
    host: string;
    port: number;
    reason: string;
  }): Promise<void> {
    await this.record({
      at: (this.input.now?.() ?? new Date()).toISOString(),
      connector: r.plugin,
      tool: "network",
      status: "denied",
      duration_ms: 0,
      args: { host: r.host, port: r.port, reason: r.reason },
    }).catch(() => undefined);
  }

  private async record(input: {
    at: string;
    connector: string;
    tool: string;
    node_slug?: string;
    attempt?: number;
    status: ConnectorCall["status"];
    code?: string;
    duration_ms: number;
    args: Record<string, unknown>;
    result?: ConnectorCallResult;
  }): Promise<void> {
    const dir = this.input.journalDir;
    if (dir === undefined) return;
    const argsText = redactText(JSON.stringify(redactArgsByKey(input.args)));
    const args = cutConnectorText(argsText, CONNECTOR_ARGS_LIMIT);
    let result: ConnectorCall["result"];
    if (input.result !== undefined) {
      const text = JSON.stringify(input.result.content);
      const excerpt = cutConnectorText(redactText(text), CONNECTOR_EXCERPT_LIMIT);
      result = {
        bytes: Buffer.byteLength(text),
        excerpt: excerpt.text,
        ...(excerpt.truncated ? { truncated: true as const } : {}),
      };
    }
    const record: ConnectorCall = {
      v: CONNECTOR_CALL_FORMAT,
      at: input.at,
      connector: input.connector,
      tool: input.tool,
      ...(this.input.run === undefined ? {} : { run: this.input.run.id }),
      ...(input.node_slug === undefined ? {} : { node_slug: input.node_slug }),
      ...(input.attempt === undefined || input.attempt < 1 ? {} : { attempt: input.attempt }),
      ...(this.input.session === undefined ? {} : { session: this.input.session }),
      status: input.status,
      ...(input.code === undefined ? {} : { code: input.code }),
      duration_ms: input.duration_ms,
      args: args.text,
      ...(args.truncated ? { args_truncated: true as const } : {}),
      ...(result === undefined ? {} : { result }),
    };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${this.input.run?.id ?? "sessions"}.jsonl`);
    await appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  async close(): Promise<void> {
    const open = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(open.map(async (c) => (await c).close()));
  }
}

/** Every string of a value through `fn`, its shape kept. */
/**
 * An answer's binary parts (an image, a sound: MCP's `{ type, data, mimeType }`) carry base64, not text: redaction
 * would break it (a rule that matches inside it). Their `data` is given as it is, like an image kept with a run
 * (docs/attachments.md: an image is not scanned for secrets); everything else goes through `fn`.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function exceptBinary<T>(result: T, fn: <V>(value: V) => V): T {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return fn(result);
  const binary = content.map((part) => {
    const p = part as { type?: unknown; data?: unknown; mimeType?: unknown } | null;
    // Only what is binary indeed: base64 of an image or a sound, as its type says; anything else is redacted as text.
    return (p?.type === "image" || p?.type === "audio") &&
      typeof p.data === "string" &&
      typeof p.mimeType === "string" &&
      p.mimeType.startsWith(`${p.type}/`) &&
      BASE64.test(p.data)
      ? p.data
      : undefined;
  });
  const redacted = fn({
    ...(result as object),
    content: content.map((part, i) =>
      binary[i] === undefined ? part : { ...(part as object), data: "" },
    ),
  }) as T & { content: unknown[] };
  return {
    ...redacted,
    content: redacted.content.map((part, i) =>
      binary[i] === undefined ? part : { ...(part as object), data: binary[i] },
    ),
  } as T;
}

function mapTexts<T>(value: T, fn: (text: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapTexts(v, fn)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, fn)])) as T;
  }
  return value;
}
