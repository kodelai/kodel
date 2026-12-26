/**
 * The settings of a project's Autostart (TASK-NBWQ): whether it refills the Queue by itself, and its window: when fewer
 * than `min` tasks of the Queue can go, it puts ready tasks of the Backlog in until `size` can.
 *
 * The node keeps them in `<state base>/trust/<project>/autostart/settings.json`, in a folder of their own so the
 * daemon's `trustStamp` (the `.json` files at the top of the trust folder) does not rebuild the project on a change.
 * Machine-local state with one codec; settings that cannot be read mean Autostart is off (fail closed).
 */
import { z } from "zod/v3";

export const AUTOSTART_SETTINGS_VERSION = 1;
export const AUTOSTART_SIZE_MAX = 50;

export const autostartSettingsSchema = z
  .object({
    v: z.number().int().positive(),
    enabled: z.boolean(),
    size: z.number().int().min(1).max(AUTOSTART_SIZE_MAX),
    min: z.number().int().min(1).max(AUTOSTART_SIZE_MAX),
    changed_at: z.string().max(100).optional(),
    changed_by: z.string().max(200).optional(),
  })
  .passthrough()
  .refine((s) => s.min <= s.size, { message: "min must not be above size", path: ["min"] });

export type AutostartSettings = z.infer<typeof autostartSettingsSchema>;

export const DEFAULT_AUTOSTART_SETTINGS: AutostartSettings = {
  v: AUTOSTART_SETTINGS_VERSION,
  enabled: true,
  size: 10,
  min: 5,
};

export type AutostartSettingsDecode =
  | { ok: true; settings: AutostartSettings }
  | { ok: false; why: string };

export function decodeAutostartSettings(raw: unknown): AutostartSettingsDecode {
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > AUTOSTART_SETTINGS_VERSION) {
    return { ok: false, why: `written by a newer kodel (v ${v}); upgrade kodel` };
  }
  const parsed = autostartSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      why: `${issue?.path.join(".") || "settings"}: ${issue?.message ?? "invalid"}`,
    };
  }
  const s = parsed.data;
  return {
    ok: true,
    settings: {
      v: s.v,
      enabled: s.enabled,
      size: s.size,
      min: s.min,
      ...(s.changed_at === undefined ? {} : { changed_at: s.changed_at }),
      ...(s.changed_by === undefined ? {} : { changed_by: s.changed_by }),
    },
  };
}

export function encodeAutostartSettings(settings: AutostartSettings): string {
  const read = decodeAutostartSettings(settings);
  if (!read.ok) throw new Error(`the Autostart settings cannot be written: ${read.why}`);
  return `${JSON.stringify(read.settings, null, 2)}\n`;
}

/** A change a person (or a manager) makes; a field left out keeps its value. */
export interface AutostartSettingsPatch {
  enabled?: boolean;
  size?: number;
  min?: number;
}

export function applyAutostartSettingsPatch(
  settings: AutostartSettings,
  patch: AutostartSettingsPatch,
  by: { at: string; who: string },
): AutostartSettingsDecode {
  return decodeAutostartSettings({
    ...settings,
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.size === undefined ? {} : { size: patch.size }),
    ...(patch.min === undefined ? {} : { min: patch.min }),
    changed_at: by.at,
    changed_by: by.who,
  });
}
