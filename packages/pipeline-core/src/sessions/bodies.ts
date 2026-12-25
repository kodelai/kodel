/**
 * The whole body of one call of an sdk session's agent (TASK-PSJR): its input and what it returned, kept beside the
 * feed as `bodies/<id>.json` in the session's folder, so the window can open a call the feed shows only cut
 * (`tool.started.input`, `tool.completed.output`). Machine-local state of its own family: `v` on every record, `decode`
 * ignores unknown optional fields of a known `v` and refuses a newer one ("upgrade kodel"), `encode` is an allow-list.
 * Every text is redacted before it is kept, and the fields of an input named for a credential are masked: no body
 * carries a credential (`secret-fields.ts`). Pure: no file is read or written here.
 */
import { z } from "zod/v3";
import { UUID_PATTERN } from "../project";
import { type RedactRule, redactText } from "../redact";
import { assertNoSecrets, isSecretFieldName } from "../secret-fields";

export const CALL_BODY_VERSION = 1;

/** The folder of the bodies in a session's folder. */
export const CALL_BODIES_DIR = "bodies";
/** The most one body keeps of its input and its output together; the input takes at most half. */
export const CALL_BODY_LIMIT = 1024 * 1024;
/** The most the bodies of one session take; past it no body is written and `body` is left off the events. */
export const CALL_BODIES_TOTAL_LIMIT = 32 * 1024 * 1024;

/** What stands for the value of a credential field of a call's input. */
export const MASKED_VALUE = "•••";

export const NEWER_BODY_TEXT = "this call was written by a newer kodel; upgrade kodel";

const label = z.string().max(512);

const bodyShape = {
  v: z.literal(CALL_BODY_VERSION),
  /** The id `tool.completed.body` names: a uuid, the file's name. */
  id: z.string().regex(UUID_PATTERN),
  /** The engine's id of the call (`tool` of its events) and its name. */
  tool: label,
  name: label,
  /** The input as JSON text (a string input as it is), masked and redacted. */
  input: z.string().optional(),
  output: z.string().optional(),
  /** A text was cut to `CALL_BODY_LIMIT`. */
  truncated: z.literal(true).optional(),
};

const writeSchema = z.object(bodyShape).strict();
const readSchema = z.object(bodyShape).strip();

export type CallBody = z.infer<typeof writeSchema>;

const bodyId = z.string().regex(UUID_PATTERN);
export const isCallBodyId = (id: string): boolean => bodyId.safeParse(id).success;

export type DecodeCallBodyResult =
  | { ok: true; body: CallBody }
  | { ok: false; code: "NEWER_FORMAT" | "CANNOT_READ"; why: string };

/** One body, from its parsed JSON. */
export function decodeCallBody(raw: unknown): DecodeCallBodyResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v === "number" && Number.isInteger(v) && v > CALL_BODY_VERSION) {
    return { ok: false, code: "NEWER_FORMAT", why: `${NEWER_BODY_TEXT} (v ${v})` };
  }
  const parsed = readSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "CANNOT_READ",
      why: `${first?.path.join(".") || "(body)"}: ${first?.message ?? "invalid"}`,
    };
  }
  return { ok: true, body: parsed.data };
}

/** The text of one body. Refuses an unknown field, a missing one and a credential. */
export function encodeCallBody(body: CallBody): string {
  const parsed = writeSchema.parse(body);
  assertNoSecrets(parsed, "the body of a call");
  return JSON.stringify(parsed);
}

const utf8 = new TextEncoder();
const byteLength = (text: string): number => utf8.encode(text).length;

/** The head of a text, at most `limit` bytes, never inside a character. */
export function headBytes(text: string, limit: number): string {
  const bytes = utf8.encode(text);
  if (bytes.length <= limit) return text;
  let end = limit;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** The tail of a text, at most `limit` bytes, never inside a character. */
export function tailBytes(text: string, limit: number): string {
  const bytes = utf8.encode(text);
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  return new TextDecoder().decode(bytes.subarray(start));
}

const MASK_DEPTH = 32;

/** A call's input with every field named for a credential (`claim_token`, `api_key`, ...) masked, at every level. */
export function maskCallInput(input: unknown, depth = 0): unknown {
  if (depth > MASK_DEPTH) return MASKED_VALUE;
  if (Array.isArray(input)) return input.map((item) => maskCallInput(item, depth + 1));
  if (typeof input === "object" && input !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      out[key] =
        isSecretFieldName(key) && value !== undefined && value !== null
          ? MASKED_VALUE
          : maskCallInput(value, depth + 1);
    }
    return out;
  }
  return input;
}

/**
 * A call's input as the text the feed and the body keep: masked, as JSON (a string as it is), redacted whole. Nothing
 * for no input (or an empty object).
 */
export function callInputText(input: unknown, rules: RedactRule[] = []): string | undefined {
  if (input === undefined || input === null) return undefined;
  let text: string;
  if (typeof input === "string") text = input;
  else {
    try {
      text = JSON.stringify(maskCallInput(input)) ?? "";
    } catch {
      return undefined;
    }
  }
  if (text === "" || text === "{}") return undefined;
  return redactText(text, rules);
}

/** A text cut for an event: the head (an input) or the tail (an output), `truncated` when it was cut. */
export function cutCallText(
  text: string,
  limit: number,
  keep: "head" | "tail",
): { text: string; truncated?: true } {
  if (byteLength(text) <= limit) return { text };
  return {
    text: keep === "head" ? headBytes(text, limit) : tailBytes(text, limit),
    truncated: true,
  };
}

/**
 * The body of a call from its redacted texts: the input takes at most half of `CALL_BODY_LIMIT`, the output what is
 * left (its head).
 */
export function callBody(fields: {
  id: string;
  tool: string;
  name: string;
  input?: string;
  output?: string;
}): CallBody {
  let truncated = false;
  let input = fields.input;
  if (input !== undefined && byteLength(input) > CALL_BODY_LIMIT / 2) {
    input = headBytes(input, CALL_BODY_LIMIT / 2);
    truncated = true;
  }
  let output = fields.output;
  const room = CALL_BODY_LIMIT - (input === undefined ? 0 : byteLength(input));
  if (output !== undefined && byteLength(output) > room) {
    output = headBytes(output, room);
    truncated = true;
  }
  return {
    v: CALL_BODY_VERSION,
    id: fields.id,
    tool: fields.tool,
    name: fields.name,
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(truncated ? { truncated: true as const } : {}),
  };
}
