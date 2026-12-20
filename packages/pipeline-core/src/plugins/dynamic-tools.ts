/**
 * Dynamic tools (plugin api 2, part 8): the list a plugin's `host.tools.dynamic(fn)` gives, as the node takes it. The
 * list is the plugin's word, so it is read here as untrusted data: every name is brought to the rules of a tool's name
 * (`getUserById` → `get_user_by_id`), and a tool whose name collides, runs too long or does not fit, or whose
 * description or input is not what a manifest's tool would need, is not given; it is listed apart with the reason,
 * for the plugin screen and `doctor`. Pure: the process asks, the node keeps and serves.
 */
import { MANIFEST_V2_LIMITS, PLUGIN_NAME_V2 } from "./manifest-v2";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";

/** The limits of a dynamic list (section 17). They only grow. */
export const DYNAMIC_TOOLS_LIMITS = {
  /** Tools given from one list; the rest are refused. */
  tools: 128,
  /** The least time between two lists asked for by `host.tools.changed()`. */
  changedMs: 5_000,
  /** How long the node waits for the list. */
  listMs: 60_000,
  /** A tool's input schema as JSON, in characters: the agent reads all of it, and no person reviewed it. */
  inputChars: 16_000,
} as const;

/** A tool of a dynamic list as the node gives it: the description, never the plugin's `call`. */
export interface DynamicToolDecl {
  /** The name as served, after the rules. */
  name: string;
  /** The name as the plugin gave it, when the rules changed it. */
  given?: string;
  description: string;
  input: ObjectSchema;
  read_only?: boolean;
  timeout_s?: number;
}

/** A tool of the list that is not given, and why. */
export interface DynamicToolRefusal {
  /** The name as the plugin gave it (`#<index>` when it gave none). */
  name: string;
  reason: string;
}

export interface DynamicToolList {
  tools: DynamicToolDecl[];
  refused: DynamicToolRefusal[];
}

/** A dynamic tool's name brought to the rules: `getUserById` → `get_user_by_id`, `users.list` → `users_list`. */
export function normalizeDynamicToolName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "");
}

/** Control, direction and zero-width characters (a tab and a newline are let through in a description). */
const UNSAFE_CLASS =
  "\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff";
const UNSAFE_TEXT = new RegExp(`[${UNSAFE_CLASS}]`);
/** The same and every line break, for a text kept for the person on one line. */
const UNSAFE_TEXT_ALL = new RegExp(`[\\u0009\\u000a${UNSAFE_CLASS}]`, "g");

/** A text of the plugin kept for the person (a refused name, an error): one line, no control or direction marks. */
export const plainDynamicText = (text: string, max: number): string =>
  text.replace(UNSAFE_TEXT_ALL, "?").slice(0, max);

/** Every string inside a value (the texts of an input schema an agent reads: descriptions, titles, enums, …). */
function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out);
  else if (v !== null && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      stringsOf(x, out);
    }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Read the list a plugin gave: what is given, and what is refused with its reason. `fixed` are the tools of the
 * manifest, whose names a dynamic tool may not take. Throws only when the answer is not a list at all.
 */
export function readDynamicTools(
  raw: unknown,
  o: { plugin: string; fixed?: readonly string[] },
): DynamicToolList {
  if (!Array.isArray(raw)) throw new Error("host.tools.dynamic answered no list of tools");
  const fixed = new Set(o.fixed ?? []);
  const given = raw.map((t, i) => (isRecord(t) && typeof t.name === "string" ? t.name : `#${i}`));
  const names = raw.map((t) =>
    isRecord(t) && typeof t.name === "string" ? normalizeDynamicToolName(t.name) : "",
  );
  const count = new Map<string, number>();
  // Over the whole list, as the plugin's host counts: a name given twice anywhere has no call there.
  for (const n of names) if (n !== "") count.set(n, (count.get(n) ?? 0) + 1);
  const tools: DynamicToolDecl[] = [];
  const refused: DynamicToolRefusal[] = [];
  for (const [i, t] of raw.entries()) {
    const asGiven = plainDynamicText(given[i] as string, 200);
    const name = names[i] as string;
    const reason =
      i >= DYNAMIC_TOOLS_LIMITS.tools
        ? `past ${DYNAMIC_TOOLS_LIMITS.tools} tools in one list`
        : reasonOf(t, name, { plugin: o.plugin, fixed, twice: (count.get(name) ?? 0) > 1 });
    if (reason !== undefined || !isRecord(t)) {
      refused.push({ name: asGiven, reason: reason ?? "is not an object" });
      continue;
    }
    tools.push({
      name,
      ...(name === given[i] ? {} : { given: asGiven }),
      description: t.description as string,
      input: t.input as unknown as ObjectSchema,
      ...(typeof t.read_only === "boolean" ? { read_only: t.read_only } : {}),
      ...(typeof t.timeout_s === "number" ? { timeout_s: t.timeout_s } : {}),
    });
  }
  return { tools, refused };
}

/** Why one tool of the list is not given, or nothing when it is. */
function reasonOf(
  t: unknown,
  name: string,
  o: { plugin: string; fixed: ReadonlySet<string>; twice: boolean },
): string | undefined {
  if (!isRecord(t)) return "is not an object";
  if (name === "" || !PLUGIN_NAME_V2.test(name)) return "has no name made of letters, digits and _";
  const full = `${o.plugin}__${name}`;
  const limit = MANIFEST_V2_LIMITS.toolFullName;
  if (full.length > limit) return `${full} is ${full.length - limit} characters over ${limit}`;
  if (o.fixed.has(name)) return `${name} is a tool of the manifest`;
  if (o.twice) return `${name} is given twice`;
  const description = t.description;
  if (
    typeof description !== "string" ||
    description === "" ||
    description.length > MANIFEST_V2_LIMITS.toolDescription
  )
    return `has no description of at most ${MANIFEST_V2_LIMITS.toolDescription} characters`;
  if (UNSAFE_TEXT.test(description)) return "its description has control or direction characters";
  if (t.call !== true) return "has no call";
  const problems = checkOptionsSchema(t.input, { api: 2, role: "schema", at: `${name}.input` });
  if (problems.length > 0) return plainDynamicText(problems.slice(0, 3).join("; "), 500);
  if (JSON.stringify(t.input).length > DYNAMIC_TOOLS_LIMITS.inputChars)
    return `its input is over ${DYNAMIC_TOOLS_LIMITS.inputChars} characters`;
  if (stringsOf(t.input).some((text) => UNSAFE_TEXT.test(text)))
    return "its input has control or direction characters";
  if (t.read_only !== undefined && typeof t.read_only !== "boolean")
    return "read_only must be true or false";
  const timeout = t.timeout_s;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > MANIFEST_V2_LIMITS.toolTimeoutS)
  )
    return `timeout_s must be a whole number from 1 to ${MANIFEST_V2_LIMITS.toolTimeoutS}`;
  return undefined;
}

/** Whether two lists serve the same tools the same way (a change is what the agents are told of). */
export function sameDynamicTools(
  a: readonly DynamicToolDecl[],
  b: readonly DynamicToolDecl[],
): boolean {
  if (a.length !== b.length) return false;
  const key = (t: DynamicToolDecl) =>
    JSON.stringify([t.name, t.description, t.input, t.read_only ?? null, t.timeout_s ?? null]);
  const left = new Set(a.map(key));
  return b.every((t) => left.has(key(t)));
}
