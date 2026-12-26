/**
 * What a machine keeps of the usage data (`docs/telemetry.md`): `<state base>/telemetry/state.json`, the person's answer,
 * the random id the data is kept under and what is still to be deleted. Machine-local, not history. `decode` ignores
 * fields it does not know of a known `v` and refuses a newer one; `encode` writes every field or refuses.
 */
import { z } from "zod/v3";

export const TELEMETRY_STATE_VERSION = 1;

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a uuid");
const time = z.number().int().nonnegative();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a day");

const schema = z.object({
  v: z.literal(TELEMETRY_STATE_VERSION),
  /** The person's answer; absent: not asked yet. */
  consent: z.enum(["on", "off"]).optional(),
  /** The version of the text they answered. */
  consent_v: z.number().int().nonnegative().optional(),
  decided: z.object({ at: time, by: z.string().max(200) }).optional(),
  /** Since when it is on: a run started before is in no summary. */
  since: time.optional(),
  /** Only while it is on. */
  install_id: uuid.optional(),
  /** Ids whose data is asked to be deleted, until the receiver confirms it. */
  deletes: z.array(z.object({ install_id: uuid, asked_at: time })).max(1000),
  /** The last day a summary was sent for (UTC). */
  summary_day: day.optional(),
  /** `waiting`: the node had no run when the person agreed, and none has ended since. */
  first_run: z.enum(["waiting", "done"]).optional(),
  /** Until when the receiver's word holds that nothing is collected here. */
  region_until: time.optional(),
  /** The address the receiver named last, and until when it holds. */
  receiver: z.object({ endpoint: z.string().max(200), until: time }).optional(),
  /** The last event sent about the runs, shown to the person as it went. */
  last: z.object({ at: time, event: z.record(z.unknown()) }).optional(),
});

export type TelemetryState = z.infer<typeof schema>;

export const emptyTelemetryState = (): TelemetryState => ({
  v: TELEMETRY_STATE_VERSION,
  deletes: [],
});

export type TelemetryStateDecode =
  | { ok: true; state: TelemetryState }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

export function decodeTelemetryState(raw: unknown): TelemetryStateDecode {
  const v = (raw as { v?: unknown } | null | undefined)?.v;
  if (typeof v === "number" && v > TELEMETRY_STATE_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, state: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    code: "CANNOT_READ",
    why: `${issue?.path.join(".") || "the file"}: ${issue?.message ?? "cannot read"}`,
  };
}

export const encodeTelemetryState = (state: TelemetryState): string =>
  `${JSON.stringify(schema.strict().parse(state), null, 2)}\n`;
