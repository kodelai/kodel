/**
 * The `tools` field of a pipeline and of its agent steps (plugin API 2, part 5): which tools of plugins and MCP
 * connectors an agent is given. Pure: the grammar of an entry, the checks a schema cannot make, the list a step works
 * from, its resolution against the facts a source gives, and the names an engine sees. No I/O here.
 *
 * Three forms of a name: the tool (`forecast`, in a manifest), the reference (`weather.forecast`, `mcp.github.get_issue`,
 * in a pipeline) and the served name (`weather__forecast`, `mcp_github__get_issue`, what kodel's server lists; an
 * engine adds its own prefix, `mcp__kodel__…` in claude).
 *
 * Where tools are given implicitly is a closed list: a session with no pipeline, the manager of a project or of the
 * node, and an agent step of a pipeline that names no `tools` (neither the step nor the pipeline). Every other role
 * gets only what is named. A tool marked `explicit` in its plugin's manifest is never given implicitly, nor by the bare
 * `*`: only by a reference that names its plugin (exactly or by a mask).
 */
import { z } from "zod/v3";
import {
  CONNECTOR_ID,
  type ConnectorAccess,
  type ConnectorFacts,
  type ConnectorStatus,
  connectorPlan,
  matchesMask,
  TOOL_MASK,
} from "./connectors";

// ── served names ────────────────────────────────────────────────────────────

/** What serves a tool: a trusted plugin (`<plugin>.<tool>`) or an outside MCP server (`mcp.<id>.<tool>`). */
export type ToolSourceKind = "plugin" | "mcp";

/** Between the source and the tool in a served name. A tool's own name never has it (`docs/plugins.md`). */
export const SERVED_TOOL_SEP = "__";
/** Before a connector's id in a served name, so it never meets a plugin of the same id (decision 12). */
export const MCP_SERVED_PREFIX = "mcp_";
/**
 * The longest served name kodel's server lists, without any engine's prefix (decision 12: the limit does not depend on
 * the engine). 52 keeps the longest prefix of the engines (`mcp__kodel__`, claude) within their 64.
 */
export const SERVED_TOOL_NAME_MAX = 52;

/** The name kodel's server lists a tool under: `weather__forecast`, `mcp_github__get_issue`. */
export const servedToolName = (kind: ToolSourceKind, source: string, tool: string): string =>
  `${kind === "mcp" ? MCP_SERVED_PREFIX : ""}${source}${SERVED_TOOL_SEP}${tool}`;

/**
 * The source and the tool of a served name, or undefined for a name that is not one. A source's id has no `_`, so
 * `mcp_` and the first `__` split it back without doubt.
 */
export function parseServedToolName(
  name: string,
): { kind: ToolSourceKind; source: string; tool: string } | undefined {
  const kind: ToolSourceKind = name.startsWith(MCP_SERVED_PREFIX) ? "mcp" : "plugin";
  const rest = kind === "mcp" ? name.slice(MCP_SERVED_PREFIX.length) : name;
  const at = rest.indexOf(SERVED_TOOL_SEP);
  if (at < 0) return undefined;
  const source = rest.slice(0, at);
  const tool = rest.slice(at + SERVED_TOOL_SEP.length);
  return CONNECTOR_ID.test(source) && tool !== "" ? { kind, source, tool } : undefined;
}

/** The reference a pipeline writes for a tool: `weather.forecast`, `mcp.github.get_issue`. */
export const toolReference = (kind: ToolSourceKind, source: string, tool: string): string =>
  kind === "mcp" ? `mcp.${source}.${tool}` : `${source}.${tool}`;

/** Why a tool cannot be served under this source, or undefined when it can. */
export function servedToolNameProblem(
  kind: ToolSourceKind,
  source: string,
  tool: string,
): string | undefined {
  const what = kind === "mcp" ? `connector "${source}"` : `plugin "${source}"`;
  if (!/^[A-Za-z0-9_-]+$/.test(tool)) {
    return `tool "${tool}" of ${what} has characters an engine does not take in a tool name`;
  }
  const served = servedToolName(kind, source, tool);
  if (served.length > SERVED_TOOL_NAME_MAX) {
    return `tool "${tool}" of ${what} makes a name of ${served.length} characters (${served}); kodel serves at most ${SERVED_TOOL_NAME_MAX}`;
  }
  return undefined;
}

// ── the `tools` field ───────────────────────────────────────────────────────

export const MAX_TOOL_ENTRIES = 128;

/** One entry of `tools`: a reference or a mask, or `{ use, optional }`. */
export const toolEntrySchema = z.union([
  z.string().min(1).max(200),
  z
    .object({
      use: z.string().min(1).max(200).describe("A reference or a mask, as in the short form."),
      optional: z
        .boolean()
        .optional()
        .describe("Go on without this plugin or connector when it is not available."),
    })
    .strict(),
]);
export type ToolEntry = z.infer<typeof toolEntrySchema>;

export const toolListSchema = z.array(toolEntrySchema).max(MAX_TOOL_ENTRIES);
export type ToolList = ToolEntry[];

/** One entry read. `all` is the bare `*` (or `!*`); otherwise the source and the mask of its tools. */
export type ToolPattern =
  | { negate: boolean; optional: boolean; all: true }
  | {
      negate: boolean;
      optional: boolean;
      all?: undefined;
      kind: ToolSourceKind;
      source: string;
      /** A tool's name, or a mask with `*`. */
      mask: string;
    };

/** Ids a pipeline never names as a plugin: `mcp.` opens a connector, the rest are kodel's own. */
const NOT_A_PLUGIN = new Set(["kodel", "self"]);

/** Read one entry; a string is the reason it is refused. */
export function parseToolEntry(entry: ToolEntry): ToolPattern | string {
  const text = typeof entry === "string" ? entry : entry.use;
  const optional = typeof entry === "string" ? false : entry.optional === true;
  const negate = text.startsWith("!");
  const body = negate ? text.slice(1) : text;
  if (body === "*") {
    if (optional) return `"${text}" names no plugin or connector: optional does not apply to it`;
    return { negate, optional, all: true };
  }
  if (negate && optional) return `"${text}" removes tools: optional does not apply to it`;
  let kind: ToolSourceKind = "plugin";
  let rest = body;
  if (body === "mcp" || body.startsWith("mcp.")) {
    kind = "mcp";
    rest = body.slice(4);
  }
  const dot = rest.indexOf(".");
  const source = dot < 0 ? rest : rest.slice(0, dot);
  const mask = dot < 0 ? "" : rest.slice(dot + 1);
  const shape =
    kind === "mcp"
      ? 'mcp.<connector>.<tool> (a mask with * in place of the tool, as "mcp.github.get_*")'
      : '<plugin>.<tool> (a mask with * in place of the tool, as "wiki.*"), or mcp.<connector>.<tool>';
  if (source === "" || mask === "") return `"${text}" is not a tool: write ${shape}`;
  if (!CONNECTOR_ID.test(source)) {
    return `"${text}": "${source}" is not an id of a ${kind === "mcp" ? "connector" : "plugin"} (lowercase letters, digits and dashes, 2 to 31 long, starting with a letter)`;
  }
  if (source === "kodel") return `"${text}": kodel's own tools are always there; name none of them`;
  if (kind === "plugin" && NOT_A_PLUGIN.has(source)) {
    return `"${text}": "${source}" is a word of kodel, not a plugin (self. is for a plugin's own steps)`;
  }
  if (!TOOL_MASK.test(mask)) return `"${text}": a tool mask is letters, digits, _ . - and *`;
  return { negate, optional, kind, source, mask };
}

const entryText = (entry: ToolEntry) => (typeof entry === "string" ? entry : entry.use);

/**
 * The problems of a `tools` list a schema cannot see: a bad entry, one listed twice, a `!*` that is not first (or on
 * the pipeline's list), a removal that removes nothing because nothing is added before it. `pipeline` is the
 * pipeline's list when `node` is a step's; the step's own entries are checked with what it inherits.
 */
export function toolListProblems(
  pipeline: ToolList | undefined,
  node: ToolList | undefined,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  const own = node ?? pipeline ?? [];
  const onStep = node !== undefined;
  const seen = new Set<string>();
  let added = onStep && entryText(own[0] ?? "") !== "!*" && (pipeline ?? []).length > 0;
  own.forEach((entry, i) => {
    const text = entryText(entry);
    if (seen.has(text)) {
      problems.push({ path: [i], message: `"${text}" is listed twice` });
      return;
    }
    seen.add(text);
    const pattern = parseToolEntry(entry);
    if (typeof pattern === "string") {
      problems.push({ path: [i], message: pattern });
      return;
    }
    if (pattern.all === true && pattern.negate) {
      if (!onStep) {
        problems.push({
          path: [i],
          message: '"!*" is for a step that starts from nothing; the pipeline\'s list starts empty',
        });
      } else if (i !== 0) {
        problems.push({ path: [i], message: '"!*" comes first: the step starts from nothing' });
      }
      return;
    }
    if (pattern.negate && !added) {
      problems.push({
        path: [i],
        message: `"${text}" removes nothing: no tool is added before it`,
      });
      return;
    }
    if (!pattern.negate) added = true;
  });
  return problems;
}

/**
 * The list one agent step works from: the pipeline's, then the step's own (unless the step starts with `"!*"`).
 * Undefined when neither names any: the step is given tools implicitly.
 */
export function stepToolList(
  pipeline: ToolList | undefined,
  node: ToolList | undefined,
): ToolList | undefined {
  if (pipeline === undefined && node === undefined) return undefined;
  if (node !== undefined && entryText(node[0] ?? "") === "!*") return node.slice(1);
  return [...(pipeline ?? []), ...(node ?? [])];
}

// ── resolution ──────────────────────────────────────────────────────────────

const kindOf = (f: ConnectorFacts): ToolSourceKind => f.kind ?? "mcp";

/** The tools of a source a scope may be given: approved, within the grant; none when it is not ready. */
function grantedTools(f: ConnectorFacts): string[] {
  if (f.grant === undefined || f.state !== "ready") return [];
  return f.grant === "all"
    ? [...f.tools]
    : f.tools.filter((t) => (f.grant as readonly string[]).some((m) => matchesMask(m, t)));
}

/**
 * The access of every source a list reaches, from the facts of the sources (one function for the start of a run,
 * the listing of a session's tools and the check of every call). `list` undefined is the implicit grant: every
 * granted source, optional, without its `explicit` tools. Entries apply in order: a reference adds what it matches,
 * a `!` takes out what it matches of what was added before, the bare `*` adds every granted tool but the `explicit`
 * ones. A source named by a reference that is not optional is required: when it is not `available`, the plan blocks.
 */
export function evaluateToolAccess(
  list: ToolList | undefined,
  facts: readonly ConnectorFacts[],
): ConnectorAccess[] {
  const byKey = new Map(facts.map((f) => [`${kindOf(f)}:${f.id}`, f]));
  const chosen = new Map<string, Set<string>>();
  /** Sources a reference matched tools of: all of them taken out by a later `!` is not `no_tools_match`. */
  const matchedAny = new Set<string>();
  const named = new Map<string, { kind: ToolSourceKind; id: string; required: boolean }>();
  const add = (key: string, tools: readonly string[]) => {
    const into = chosen.get(key) ?? new Set<string>();
    for (const t of tools) into.add(t);
    chosen.set(key, into);
  };
  const implicit = (f: ConnectorFacts) =>
    grantedTools(f).filter((t) => !(f.explicit ?? []).includes(t));
  if (list === undefined) {
    for (const f of facts) {
      if (f.grant === undefined) continue;
      named.set(`${kindOf(f)}:${f.id}`, { kind: kindOf(f), id: f.id, required: false });
      add(`${kindOf(f)}:${f.id}`, implicit(f));
    }
  }
  for (const entry of list ?? []) {
    const p = parseToolEntry(entry);
    if (typeof p === "string") continue;
    if (p.all === true) {
      if (p.negate) chosen.clear();
      else
        for (const f of facts) if (f.grant !== undefined) add(`${kindOf(f)}:${f.id}`, implicit(f));
      continue;
    }
    const key = `${p.kind}:${p.source}`;
    const f = byKey.get(key);
    const matched = f === undefined ? [] : grantedTools(f).filter((t) => matchesMask(p.mask, t));
    if (p.negate) {
      const into = chosen.get(key);
      for (const t of matched) into?.delete(t);
      continue;
    }
    const was = named.get(key);
    named.set(key, {
      kind: p.kind,
      id: p.source,
      required: (was?.required ?? false) || !p.optional,
    });
    if (matched.length > 0) matchedAny.add(key);
    add(key, matched);
  }
  // Sources the bare `*` reached and no reference named: optional, like the implicit grant.
  for (const key of chosen.keys()) {
    if (named.has(key)) continue;
    const f = byKey.get(key);
    if (f !== undefined) named.set(key, { kind: kindOf(f), id: f.id, required: false });
  }
  const out: ConnectorAccess[] = [];
  for (const [key, n] of named) {
    const f = byKey.get(key);
    const access = (status: ConnectorStatus, tools: string[] = []): ConnectorAccess => ({
      name: n.id,
      kind: n.kind,
      required: n.required,
      status,
      tools,
      ...(f?.detail === undefined || status === "available" ? {} : { detail: f.detail }),
    });
    if (f === undefined) out.push(access("not_configured"));
    else if (f.grant === undefined) out.push(access("not_granted"));
    else if (f.state !== "ready") out.push(access(f.state));
    else {
      const tools = f.tools.filter((t) => chosen.get(key)?.has(t) === true);
      if (tools.length > 0) out.push(access("available", tools));
      // Everything it matched was taken out again: the list does without it, by its own words.
      else if (!matchedAny.has(key)) out.push(access("no_tools_match"));
    }
  }
  return out;
}

/**
 * The tools a call may reach now: for each source, the union over the given lists of what each one may call (each
 * list evaluated on its own, so one step's `!` never takes from another step, nor its masks widen another's).
 */
export function allowanceOf(
  lists: readonly (ToolList | undefined)[],
  facts: readonly ConnectorFacts[],
): Map<string, string[]> {
  const allowed = new Map<string, string[]>();
  for (const list of lists) {
    for (const [id, tools] of connectorPlan(evaluateToolAccess(list, facts)).allowed) {
      const into = allowed.get(id) ?? [];
      for (const tool of tools) if (!into.includes(tool)) into.push(tool);
      allowed.set(id, into);
    }
  }
  return allowed;
}

/** The kind of a source as a source lists it: a plugin of tools, or an MCP server (`http`, `stdio`, …). */
export const toolSourceKindOf = (transport: string): ToolSourceKind =>
  transport === "plugin" ? "plugin" : "mcp";
