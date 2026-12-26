/**
 * The records the settings module keeps on the node's machine (TASK-9W9E): a proposal a manager made and the person
 * has not decided yet (or decided, kept for a while), and one line of the history per change applied. Neither holds
 * the value of a credential: a line about one says only whether it is stored now, and both go through
 * `assertNoSecrets` when they are encoded, so a value shaped like a token is refused before anything is written.
 */
import { z } from "zod/v3";
import { KodelError } from "../errors";
import { assertNoSecrets } from "../secret-fields";
import { SETTING_SCOPES } from "./catalog";

export const SETTINGS_PROPOSAL_VERSION = 1;
export const SETTINGS_HISTORY_VERSION = 1;
export const SETTINGS_PROPOSAL_ID = /^sp_[0-9a-f]{12}$/;
/** The most lines one proposal holds: what one card shows. */
export const MAX_PROPOSAL_LINES = 40;
export const MAX_PROPOSAL_TITLE = 120;
export const MAX_PROPOSAL_SUMMARY = 4000;

const settingRef = z.string().min(1).max(200);

const lineSchema = z.discriminatedUnion("kind", [
  /** A value of the node or a project: what it was when proposed, and what is proposed. */
  z
    .object({ kind: z.literal("value"), setting: settingRef, from: z.unknown(), to: z.unknown() })
    .strict(),
  /** A credential to type in the card (`set`) or to take away (`remove`). */
  z
    .object({
      kind: z.literal("stored"),
      setting: settingRef,
      was_stored: z.boolean(),
      action: z.enum(["set", "remove"]),
    })
    .strict(),
  /** A button to a screen the person acts in themselves (a token is made there). */
  z.object({ kind: z.literal("plate"), setting: settingRef }).strict(),
  /** A setting of the window's own device: the window knows what it was and applies it. */
  z.object({ kind: z.literal("device"), setting: settingRef, to: z.unknown() }).strict(),
]);
export type ProposalLine = z.infer<typeof lineSchema>;

const appliedSchema = z
  .object({
    setting: settingRef,
    to: z.unknown().optional(),
    stored: z.enum(["set", "removed"]).optional(),
  })
  .strict();

export const settingsProposalSchema = z
  .object({
    v: z.literal(SETTINGS_PROPOSAL_VERSION),
    id: z.string().regex(SETTINGS_PROPOSAL_ID),
    scope: z.enum(SETTING_SCOPES),
    project: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(MAX_PROPOSAL_TITLE),
    summary: z.string().max(MAX_PROPOSAL_SUMMARY),
    lines: z.array(lineSchema).min(1).max(MAX_PROPOSAL_LINES),
    by: z
      .object({
        role: z.literal("manager"),
        /** The manager conversation that proposed it: the card goes back to it. */
        session: z.string().min(1).max(200).optional(),
        /**
         * The conversation it belongs to: the first session of the chain of resumes, the same across the sessions that
         * continue it (a node restarted in between). A later proposal of it over the same settings replaces this one.
         */
        conversation: z.string().min(1).max(200).optional(),
        /** The MCP access (token id) a client over HTTP proposed it with. */
        access: z.string().min(1).max(200).optional(),
      })
      .strict(),
    proposed_at: z.number().int().nonnegative(),
    decision: z
      .object({
        outcome: z.enum(["applied", "discarded", "replaced"]),
        at: z.number().int().nonnegative(),
        /** Who decided: a device's name, `local` for the node's socket, the manager for a replacement. */
        by: z.string().min(1).max(200),
        edited: z.array(settingRef),
        dropped: z.array(settingRef),
        applied: z.array(appliedSchema),
      })
      .strict()
      .optional(),
  })
  .strict();
export type SettingsProposal = z.infer<typeof settingsProposalSchema>;

export const settingsHistoryLineSchema = z
  .object({
    v: z.literal(SETTINGS_HISTORY_VERSION),
    at: z.number().int().nonnegative(),
    by: z.string().min(1).max(200),
    /** `card:<uuid>` for a card of a manager's conversation, `settings` for the window's settings. */
    via: z.string().min(1).max(64).optional(),
    proposal: z.string().regex(SETTINGS_PROPOSAL_ID).optional(),
    scope: z.enum(SETTING_SCOPES),
    project: z.string().min(1).max(64).optional(),
    outcome: z.enum(["applied", "interrupted"]),
    changes: z.array(
      z
        .object({
          setting: settingRef,
          from: z.unknown().optional(),
          to: z.unknown().optional(),
          stored: z.enum(["set", "removed"]).optional(),
          edited: z.literal(true).optional(),
          proposed: z.unknown().optional(),
        })
        .strict(),
    ),
    dropped: z.array(settingRef).optional(),
  })
  .strict();
export type SettingsHistoryLine = z.infer<typeof settingsHistoryLineSchema>;

function decode<T>(schema: z.ZodType<T>, raw: unknown, version: number, what: string): T {
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > version) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `${what} is of version ${v}, written by a newer kodel: upgrade kodel`,
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new KodelError(
      "CONFIG_INVALID",
      `${what} cannot be read${issue ? ` (${issue.path.join(".") || "record"}: ${issue.message})` : ""}`,
    );
  }
  return parsed.data;
}

export function decodeSettingsProposal(raw: unknown): SettingsProposal {
  return decode(settingsProposalSchema, raw, SETTINGS_PROPOSAL_VERSION, "a settings proposal");
}

/** The stored text of a proposal; refuses a field it does not know and anything shaped like a credential. */
export function encodeSettingsProposal(proposal: SettingsProposal): string {
  const checked = settingsProposalSchema.parse(proposal);
  assertNoSecrets(checked, "the settings proposal");
  return `${JSON.stringify(checked, null, 2)}\n`;
}

export function decodeSettingsHistoryLine(raw: unknown): SettingsHistoryLine {
  return decode(
    settingsHistoryLineSchema,
    raw,
    SETTINGS_HISTORY_VERSION,
    "a line of the settings history",
  );
}

/** One line of the history file, with its newline. */
export function encodeSettingsHistoryLine(line: SettingsHistoryLine): string {
  const checked = settingsHistoryLineSchema.parse(line);
  assertNoSecrets(checked, "the line of the settings history");
  return `${JSON.stringify(checked)}\n`;
}
