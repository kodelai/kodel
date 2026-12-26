/**
 * What the person does to a proposal of settings in its card (TASK-9W9E), as pure state: a value changed (and back to
 * the proposed one), a line left out (and put back), a credential typed, and the body that accepts it. A setting a
 * line requires (the image of Docker) shows only while the line's value needs it. Pure: a test reads it.
 */
import type {
  ProposalRowView,
  ProposalView,
  SettingsAcceptBody,
  SettingValue,
} from "@kodel-ai/node-client";
import { settingWidens } from "@kodel-ai/pipeline-core/settings";

export interface CardDraft {
  overrides: Readonly<Record<string, SettingValue>>;
  dropped: readonly string[];
  credentials: Readonly<Record<string, string>>;
}

export const EMPTY_DRAFT: CardDraft = { overrides: {}, dropped: [], credentials: {} };

/** Credentials one accept may carry: the body of a call has a bound. */
export const MAX_CREDENTIALS = 3;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const rowsOf = (view: ProposalView): ProposalRowView[] => view.groups.flatMap((g) => g.rows);

/** The value a row shows: the person's, else the proposed one, else (a required row) what it is now. */
export function rowValue(row: ProposalRowView, draft: CardDraft): SettingValue {
  if (Object.hasOwn(draft.overrides, row.setting))
    return draft.overrides[row.setting] as SettingValue;
  if (row.required) return (row.was as SettingValue) ?? null;
  return (row.to as SettingValue) ?? null;
}

/**
 * Whether the row, at the value it has now in the card, lets agents do more: a line left out never does, and a
 * setting that widens only at some values (an agent's policy, the sandbox `none`) does only at those.
 */
export function rowWidens(row: ProposalRowView, draft: CardDraft): boolean {
  if (row.widens !== true || row.kind !== "value" || isDropped(row, draft)) return false;
  return settingWidens(
    { widens: true, ...(row.widens_with === undefined ? {} : { widensWith: row.widens_with }) },
    rowValue(row, draft),
  );
}

/** Whether the person changed the row's value from the proposed one. */
export const isEdited = (row: ProposalRowView, draft: CardDraft): boolean =>
  !row.required &&
  Object.hasOwn(draft.overrides, row.setting) &&
  !same(draft.overrides[row.setting], row.to);

export const isDropped = (row: ProposalRowView, draft: CardDraft): boolean =>
  draft.dropped.includes(row.setting);

/** Whether a required row is shown: a line that requires it has, in the draft, the value that needs it. */
export function isNeeded(row: ProposalRowView, view: ProposalView, draft: CardDraft): boolean {
  if (!row.required) return true;
  return rowsOf(view).some(
    (other) =>
      !isDropped(other, draft) &&
      other.requires !== undefined &&
      other.requires.settings.includes(row.setting) &&
      same(rowValue(other, draft), other.requires.when),
  );
}

export const change = (draft: CardDraft, setting: string, value: SettingValue): CardDraft => ({
  ...draft,
  overrides: { ...draft.overrides, [setting]: value },
});

export function backToProposed(draft: CardDraft, setting: string): CardDraft {
  const { [setting]: _gone, ...overrides } = draft.overrides;
  return { ...draft, overrides };
}

export const toggleDropped = (draft: CardDraft, setting: string): CardDraft => ({
  ...draft,
  dropped: draft.dropped.includes(setting)
    ? draft.dropped.filter((s) => s !== setting)
    : [...draft.dropped, setting],
});

export const typeCredential = (draft: CardDraft, setting: string, value: string): CardDraft => ({
  ...draft,
  credentials: { ...draft.credentials, [setting]: value },
});

/** The lines accepting applies: not left out, no button, a required row only when it is needed and changed. */
export function appliedCount(view: ProposalView, draft: CardDraft): number {
  return rowsOf(view).filter(
    (row) =>
      row.kind !== "plate" &&
      !isDropped(row, draft) &&
      (!row.required || (isNeeded(row, view, draft) && !same(rowValue(row, draft), row.was))),
  ).length;
}

/** Why the card cannot be accepted yet, in the person's words, or undefined. */
export function acceptProblem(view: ProposalView, draft: CardDraft): string | undefined {
  if (appliedCount(view, draft) === 0) return "Every line is left out: discard it instead.";
  const typed = rowsOf(view).filter(
    (row) => row.kind === "stored" && row.action === "set" && !isDropped(row, draft),
  );
  for (const row of typed) {
    if ((draft.credentials[row.setting] ?? "").trim() === "") {
      return `Enter the ${row.label}, or leave that line out.`;
    }
  }
  if (typed.length > MAX_CREDENTIALS) {
    return `Accept at most ${MAX_CREDENTIALS} credentials at once: leave some out and accept them after.`;
  }
  for (const row of rowsOf(view)) {
    if (!row.required || !isNeeded(row, view, draft)) continue;
    if (rowValue(row, draft) === null) return `${row.label} is needed: fill it in.`;
  }
  for (const row of rowsOf(view)) {
    if (row.kind !== "value" || row.required || isDropped(row, draft)) continue;
    if (rowValue(row, draft) === null && row.optional !== true)
      return `${row.label} cannot be empty.`;
  }
  return undefined;
}

/** The body that accepts the card as the person left it. */
export function acceptBody(view: ProposalView, draft: CardDraft, via?: string): SettingsAcceptBody {
  const overrides: Record<string, SettingValue> = {};
  const seen: Record<string, SettingValue> = {};
  for (const row of rowsOf(view)) {
    if (row.kind !== "value" || row.device || isDropped(row, draft)) continue;
    if (row.required) {
      if (!isNeeded(row, view, draft)) continue;
      const value = rowValue(row, draft);
      if (same(value, row.was)) continue;
      overrides[row.setting] = value;
      seen[row.setting] = (row.was as SettingValue) ?? null;
      continue;
    }
    seen[row.setting] = (row.was as SettingValue) ?? null;
    if (isEdited(row, draft)) overrides[row.setting] = draft.overrides[row.setting] as SettingValue;
  }
  const credentials: Record<string, string> = {};
  for (const row of rowsOf(view)) {
    if (row.kind === "stored" && row.action === "set" && !isDropped(row, draft)) {
      credentials[row.setting] = draft.credentials[row.setting] ?? "";
    }
  }
  return {
    ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
    ...(draft.dropped.length === 0 ? {} : { dropped: [...draft.dropped] }),
    ...(Object.keys(credentials).length === 0 ? {} : { credentials }),
    seen,
    ...(via === undefined ? {} : { via }),
  };
}

/** The settings of this device to apply after the node accepted: not left out, as the person left them. */
export function deviceChanges(
  view: ProposalView,
  draft: CardDraft,
): { setting: string; value: SettingValue }[] {
  return rowsOf(view)
    .filter((row) => row.device && !isDropped(row, draft))
    .map((row) => ({ setting: row.setting, value: rowValue(row, draft) }));
}

/** The words of the outcome of a decided proposal. */
export function outcomeWords(view: ProposalView): string {
  if (view.state === "replaced") return "replaced by a newer proposal";
  if (view.state === "discarded") return "discarded";
  const rows = rowsOf(view);
  const edited = rows.filter((r) => r.result?.edited).length;
  const dropped = rows.filter((r) => r.result?.dropped).length;
  const parts = [
    ...(edited > 0 ? [`${edited} changed by you`] : []),
    ...(dropped > 0 ? [`${dropped} left out`] : []),
  ];
  return `accepted${parts.length === 0 ? "" : `, ${parts.join(", ")}`}`;
}
