/**
 * The memory of the host's drive (decision V13): how many turns the node gave for each attempt of a step, by
 * `turnKey`, kept in `drive.json` in the project's folder under the node's state base. Machine-local, not history: it
 * keeps a node that restarts from giving an agent the turns of a step it already gave (`HOST_TURNS_PER_ATTEMPT`, an
 * intervention given once). One codec: `decode` ignores unknown optional fields of a known `v` (builds of different
 * age read one file) and refuses a newer `v`; `encode` is strict and writes every field or refuses.
 */
import { z } from "zod/v3";

export const DRIVE_MEMORY_VERSION = 1;

export const driveMemorySchema = z
  .object({
    v: z.number().int().positive(),
    /** Turns given, by `turnKey`; the keys of a run are dropped when its agent is let go. */
    given: z.record(z.string().min(1), z.number().int().positive()),
  })
  .strict();

export type DriveMemory = z.infer<typeof driveMemorySchema>;

export type DriveMemoryDecode =
  | { ok: true; memory: DriveMemory }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

/** What a stored `v` can hold; a field outside it needs a new `v`. */
export const DRIVE_MEMORY_CAPABILITIES = {
  1: { given: true },
} as const;

/** The memory from the parsed file. */
export function decodeDriveMemory(raw: unknown): DriveMemoryDecode {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  }
  if (v > DRIVE_MEMORY_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  // The unknown fields of a known `v` are left out: only those this build knows are read.
  const { given } = raw as { given?: unknown };
  const parsed = driveMemorySchema.safeParse({ v, given });
  if (parsed.success) return { ok: true, memory: parsed.data };
  const first = parsed.error.issues[0];
  return {
    ok: false,
    code: "CANNOT_READ",
    why: `${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"}`,
  };
}

/** The text of the memory as it is stored. Throws for a model with an unknown or a missing field. */
export function encodeDriveMemory(memory: DriveMemory): string {
  return `${JSON.stringify(driveMemorySchema.parse(memory), null, 2)}\n`;
}
