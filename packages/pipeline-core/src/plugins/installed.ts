/**
 * The one record of an installed plugin (TASK-Y5R7, task 6): `<base>/plugins/installed/<id>.json`. One trust per node,
 * the permissions turned off, the node's options, how its tools are seen as a connector, and per project which parts
 * are on: `tasks` (a task source), `tools` (tools for agents), `steps` (kinds of steps and checks), `code` (the code
 * host). A part is absent (the plugin was never there), on, or off with a reason; the difference matters to the code
 * host, which never puts the bundled GitHub in place of a part turned off.
 *
 * Machine-local state with one codec, under the rules of the session and serve records: `decode` ignores unknown
 * optional fields of a known `v` and refuses a newer `v` with "upgrade kodel"; `encode` writes every field or refuses.
 * Fixtures: `fixtures/plugin-record-formats/v<N>/`.
 */
import { z } from "zod/v3";
import { CONNECTOR_ID, TOOL_MASK } from "../connectors";
import { KodelError } from "../errors";
import { MAX_OFF_KEYS } from "./grants";
import { PLUGIN_ID } from "./manifest-shared";
import { trustViaSchema } from "./trust";

export const PLUGIN_RECORD_VERSION = 1;

/** The parts of a plugin a project turns on one by one. */
export const PLUGIN_PARTS = ["tasks", "tools", "steps", "code"] as const;
export type PluginPart = (typeof PLUGIN_PARTS)[number];

/** What a stored `v` can hold; a field outside it needs a new `v`. */
export const PLUGIN_RECORD_CAPABILITIES = {
  1: { parts: PLUGIN_PARTS, connector: true, migrated: true },
} as const;

const hash = z.string().regex(/^[0-9a-f]{64}$/);
/** The longest reason a part keeps: `clipReason` cuts a longer one to it. */
export const MAX_PART_REASON = 600;
/** The most places a record's `migrated.from` names: `clipMigratedFrom` keeps the first ones. */
export const MAX_MIGRATED_FROM = 400;
const reason = z.string().min(1).max(MAX_PART_REASON);
const masks = z.array(z.string().regex(TOOL_MASK)).min(1).max(64);
/** A project's folder relative to the base: `projects/<id>` or `checkouts/<key>`. */
export const PROJECT_FOLDER = /^(?:projects|checkouts)\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;

const partSchema = z.object({ on: z.boolean(), reason: reason.optional() }).strict();
const toolsPartSchema = z
  .object({ on: z.boolean(), reason: reason.optional(), allow: masks.optional() })
  .strict();

const projectSchema = z
  .object({
    parts: z
      .object({
        tasks: partSchema.optional(),
        tools: toolsPartSchema.optional(),
        steps: partSchema.optional(),
        code: partSchema.optional(),
      })
      .strict(),
    /** The options of `scope: project`, and the values that differ from the node's. */
    options: z.record(z.unknown()).optional(),
    /** The hash of the network options in force in this project, as the person last saw them. */
    config: hash.optional(),
  })
  .strict();

export const pluginRecordSchema = z
  .object({
    v: z.number().int().positive(),
    plugin: z.string().regex(PLUGIN_ID),
    source: z
      .object({
        /** `formatFrom`: a folder, `git:<url>[//<dir>]#<commit>`, `builtin:<name>` or `plugin:<id>@v<N>`. */
        from: z.string().min(1).max(2_000),
        /** The branch, tag or `catalog:<name>` a git source follows. */
        ref: z.string().min(1).max(200).optional(),
      })
      .strict(),
    /** The person's trust; absent for a bundled plugin without options, an accepted version, or after an untrust. */
    trust: z
      .object({
        trusted_at: z.string().min(1).max(64),
        via: trustViaSchema,
        version: z.string().max(64),
        hashes: z.object({ tree: hash, manifest: hash, config: hash }).strict(),
      })
      .strict()
      .optional(),
    /** The keys of the permissions the person turned off (`grants.ts`). */
    off: z.array(z.string().min(1).max(600)).max(MAX_OFF_KEYS).optional(),
    /** The node's options, no secret among them. */
    options: z.record(z.unknown()).optional(),
    connector: z
      .object({
        /** Unique among the records and the catalog; the plugin's id by default. */
        name: z.string().regex(CONNECTOR_ID),
        title: z.string().min(1).max(200).optional(),
        timeout_s: z.number().int().min(1).max(600).optional(),
        log: z.enum(["full", "args_off"]).optional(),
        /** The node's masks: in force in every project and for the manager. */
        allow: masks.optional(),
      })
      .strict()
      .optional(),
    projects: z.record(z.string().regex(PROJECT_FOLDER), projectSchema),
    /** Where the record came from when the migration made it: `tasks:<project>`, `connector:<id>`. */
    migrated: z
      .object({
        at: z.string().min(1).max(64),
        from: z.array(z.string().min(1).max(300)).max(MAX_MIGRATED_FROM),
        /** When the secrets of the places it came from were merged into its own: never again after that. */
        secrets_merged: z.string().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PluginRecord = z.infer<typeof pluginRecordSchema>;
export type PluginRecordProject = z.infer<typeof projectSchema>;
export type PluginPartState = z.infer<typeof partSchema> & { allow?: string[] };

export type PluginRecordDecode =
  | { ok: true; record: PluginRecord }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

const at = (root: unknown, path: (string | number)[]): unknown => {
  let cursor = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string | number, unknown>)[key];
  }
  return cursor;
};

/**
 * Parse with `schema`, dropping keys it does not know at any level of a known `v` (builds of different age read one
 * file) and reading again; the first other issue is the answer.
 */
function readDroppingUnknown<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): { ok: true; value: T } | { ok: false; why: string } {
  const candidate: unknown = structuredClone(raw);
  for (let round = 0; round < 16; round++) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return { ok: true, value: parsed.data };
    let changed = false;
    for (const issue of parsed.error.issues) {
      if (issue.code !== "unrecognized_keys") continue;
      const holder = at(candidate, issue.path);
      if (holder !== null && typeof holder === "object") {
        for (const key of issue.keys) delete (holder as Record<string, unknown>)[key];
        changed = true;
      }
    }
    if (!changed) {
      const first = parsed.error.issues[0];
      return { ok: false, why: `${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"}` };
    }
  }
  return { ok: false, why: "too many unknown fields" };
}

/** The record from the parsed file. */
export function decodePluginRecord(raw: unknown): PluginRecordDecode {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  }
  if (v > PLUGIN_RECORD_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  const read = readDroppingUnknown(pluginRecordSchema, raw);
  return read.ok
    ? { ok: true, record: read.value }
    : { ok: false, code: "CANNOT_READ", why: read.why };
}

/** The text of the record as it is stored. Throws for a model with an unknown or a missing field. */
export function encodePluginRecord(record: PluginRecord): string {
  const checked = pluginRecordSchema.parse(record);
  if (checked.v !== PLUGIN_RECORD_VERSION) {
    throw new Error(`a plugin record is written as v ${PLUGIN_RECORD_VERSION}, not ${checked.v}`);
  }
  return `${JSON.stringify(checked, null, 2)}\n`;
}

/** A reason as a part keeps it: a longer one (a long source, an error's text) is cut, never refused. */
export function clipReason(text: string): string {
  const t = text.trim() === "" ? "off" : text;
  return t.length <= MAX_PART_REASON ? t : `${t.slice(0, MAX_PART_REASON - 1)}…`;
}

/** The places a record came from as it keeps them: each cut to its limit, at most `MAX_MIGRATED_FROM`. */
export function clipMigratedFrom(from: readonly string[]): string[] {
  return from.slice(0, MAX_MIGRATED_FROM).map((f) => (f.length <= 300 ? f : f.slice(0, 300)));
}

/** The part of a project, absent when the plugin was never there. */
export function partOf(
  record: PluginRecord,
  project: string,
  part: PluginPart,
): PluginPartState | undefined {
  return record.projects[project]?.parts[part];
}

/** The options in force in a project: the project's value, else the node's (the manifest's default after both). */
export function effectiveOptions(record: PluginRecord, project: string): Record<string, unknown> {
  return { ...(record.options ?? {}), ...(record.projects[project]?.options ?? {}) };
}

/** The version of a line of the node's plugin audit (`<base>/plugins/installed/audit.jsonl`). */
export const PLUGIN_AUDIT_VERSION = 2;

/** What a person (or the migration) decided about a plugin: v1's actions and those of the one record. */
export const PLUGIN_AUDIT_ACTIONS = [
  "trust",
  "update",
  "grant",
  "untrust",
  "remove",
  "install",
  "enable",
  "disable",
  "migrate",
] as const;

export const pluginAuditSchema = z
  .object({
    v: z.literal(PLUGIN_AUDIT_VERSION),
    at: z.string(),
    plugin: z.string().min(1).max(40),
    action: z.enum(PLUGIN_AUDIT_ACTIONS),
    by: z.string().min(1).max(220),
    /** The project the decision is about; absent for the node's own. */
    project: z.string().regex(PROJECT_FOLDER).optional(),
    /** The parts turned on or off by `enable`, `disable` or `migrate`. */
    parts: z.array(z.enum(PLUGIN_PARTS)).max(PLUGIN_PARTS.length).optional(),
    version: z.string().max(64).optional(),
    from: z.string().max(2_000).optional(),
    tree: hash.optional(),
    off: z.array(z.string().max(600)).max(MAX_OFF_KEYS).optional(),
    allowed: z.array(z.string().max(600)).max(MAX_OFF_KEYS).optional(),
    withheld: z.array(z.string().max(600)).max(MAX_OFF_KEYS).optional(),
    /** What the line says besides: a reason, a field whose secret the migration chose (its name, never its value). */
    note: z.string().max(600).optional(),
  })
  .strict();

export type PluginAuditLine = z.infer<typeof pluginAuditSchema>;

/** The text of one line of the node's audit. Throws for a line with an unknown or a missing field. */
export function encodePluginAuditLine(line: PluginAuditLine): string {
  return JSON.stringify(pluginAuditSchema.parse(line));
}

/**
 * Read the node's audit. A line of v1 (a project's audit, `trust.ts`) is read as a line of v2 without a project; a
 * newer line says "upgrade kodel"; a line this kodel cannot read is refused with its number.
 */
export function parsePluginAudit(text: string): PluginAuditLine[] {
  const out: PluginAuditLine[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    if (line === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new KodelError("UNSUPPORTED_FORMAT", `line ${i + 1} of the plugin audit is not JSON`);
    }
    const v = (raw as { v?: unknown } | null)?.v;
    if (typeof v === "number" && v > PLUGIN_AUDIT_VERSION) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `line ${i + 1} of the plugin audit is of version ${v}: upgrade kodel`,
      );
    }
    const candidate = v === 1 ? { ...(raw as object), v: PLUGIN_AUDIT_VERSION } : raw;
    const parsed = pluginAuditSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `line ${i + 1} of the plugin audit cannot be read`,
      );
    }
    out.push(parsed.data);
  }
  return out;
}
