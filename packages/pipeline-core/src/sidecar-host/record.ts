/**
 * The record of a workspace's sidecar host (`scope: "workspace"`, docs/plugins.md, "A workspace's sidecar"):
 * `<state base>/run/<uid>/sidecars/<key>.json`. Machine-local, not history: which process serves a plugin's sidecar for
 * a workspace, where its socket is and the token its clients (the workspace's sessions, the node) present. One codec:
 * `decode` ignores unknown fields of a known `v` (builds of different age read one folder) and refuses a newer `v`;
 * `encode` writes every field or refuses.
 */
import { z } from "zod/v3";

export const SIDECAR_HOST_RECORD_VERSION = 1;

export const sidecarHostRecordSchema = z
  .object({
    v: z.number().int().positive(),
    pid: z.number().int().positive(),
    /** When the host started (milliseconds). */
    started: z.number().int().nonnegative(),
    /** The connector the sidecar is of (its plugin's connector id in the project). */
    connector: z.string().min(1),
    /** The project's key under the state base (`projects/<id>`). */
    project: z.string().min(1),
    /** The workspace's working copy. */
    workspace: z.string().min(1),
    /** Its unix socket. */
    socket: z.string().min(1),
    /** What a client presents first: a secret of the state base's run folder, closed to every sandbox. */
    token: z.string().min(16),
    /** The kodel build it runs. */
    build: z.string(),
  })
  .strict();

export type SidecarHostRecord = z.infer<typeof sidecarHostRecordSchema>;

export type SidecarHostRecordDecode =
  | { ok: true; record: SidecarHostRecord }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

/** The record from the parsed file. */
export function decodeSidecarHostRecord(raw: unknown): SidecarHostRecordDecode {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  }
  if (v > SIDECAR_HOST_RECORD_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  const known = Object.keys(sidecarHostRecordSchema.shape);
  const candidate = Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([k]) => known.includes(k)),
  );
  const parsed = sidecarHostRecordSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, record: parsed.data };
  const first = parsed.error.issues[0];
  return {
    ok: false,
    code: "CANNOT_READ",
    why: `${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"}`,
  };
}

/** The text of the record as it is stored. Throws for a model with an unknown or a missing field. */
export function encodeSidecarHostRecord(record: SidecarHostRecord): string {
  return `${JSON.stringify(sidecarHostRecordSchema.parse(record), null, 2)}\n`;
}
