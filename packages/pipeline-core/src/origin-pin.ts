/**
 * The `origin` of a project's main checkout as the node recorded it with the project's identity (`origin-pin.json` in
 * the project's folder under the state base): the remote the node fetches from, pushes to and tells a plugin of when
 * the catalog names no clone URL. Written once, when the identity is made, and never from what git's configuration
 * says later: a run's worktree shares `.git/config` with the main checkout (F18).
 *
 * Pure: the shape and its codec. Where it is kept and when it is written is an adapter's (`@kodel-ai/local`).
 */
import { z } from "zod/v3";
import { KodelError } from "./errors";

export const ORIGIN_PIN_VERSION = 1;

export interface OriginPin {
  v: typeof ORIGIN_PIN_VERSION;
  /** `remote.origin.url` as written in the checkout's configuration, no `insteadOf` applied. */
  url: string;
  /** `remote.origin.pushurl`, when the checkout has one that differs from `url`. */
  push_url?: string;
  pinned_at: string;
}

const url = z
  .string()
  .min(1)
  .max(4_096)
  .refine((u) => !/[\s\0]/.test(u), "has a space or a NUL in it");

const pin = z
  .object({
    v: z.literal(ORIGIN_PIN_VERSION),
    url,
    push_url: url.optional(),
    pinned_at: z.string().datetime(),
  })
  .strict();

export const encodeOriginPin = (value: OriginPin): string =>
  `${JSON.stringify(pin.parse(value), null, 2)}\n`;

/**
 * A pin from its text. One of a newer format is refused with `UNSUPPORTED_FORMAT` ("upgrade kodel"); one that is not
 * a pin of this format with `CONFIG_INVALID` ("cannot read"). Neither is ever taken for "no pin": the caller would then
 * fall back on nothing, and say why.
 */
export function decodeOriginPin(text: string, where = "the pinned origin"): OriginPin {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw unreadable(where, "it is not JSON");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && Number.isInteger(v) && v > ORIGIN_PIN_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `${where} is of format ${v}, written by a newer kodel (this one reads ${ORIGIN_PIN_VERSION}); upgrade kodel`,
    );
  }
  const parsed = pin.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw unreadable(
      where,
      first === undefined ? "it is not a pin" : `${first.path.join(".") || "it"} ${first.message}`,
    );
  }
  return parsed.data as OriginPin;
}

const unreadable = (where: string, why: string) =>
  new KodelError(
    "CONFIG_INVALID",
    `cannot read ${where} (${why}): the person gives the project's repository a clone URL in its settings`,
  );
