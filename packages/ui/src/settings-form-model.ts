/**
 * The form of a settings section drawn from the catalog (TASK-9W9E): what the person changed, and the change the
 * node is sent, each value with the one the window showed (`from`), so a value changed elsewhere since is a conflict
 * the node names instead of a silent overwrite. Pure: a test reads it without a browser.
 */
import type { SettingValue, SettingValueView } from "@kodel-ai/node-client";

export type FormDraft = Readonly<Record<string, SettingValue>>;

/** What a row shows now: the draft's value, else the node's. */
export const shownValue = (view: SettingValueView, draft: FormDraft): SettingValue =>
  Object.hasOwn(draft, view.id)
    ? (draft[view.id] as SettingValue)
    : ((view.value as SettingValue) ?? null);

/** The rows whose value the person changed, and to what. */
export function changesOf(
  views: readonly SettingValueView[],
  draft: FormDraft,
): { setting: string; from: SettingValue; to: SettingValue }[] {
  const out: { setting: string; from: SettingValue; to: SettingValue }[] = [];
  for (const view of views) {
    if (!Object.hasOwn(draft, view.id)) continue;
    const from = (view.value as SettingValue) ?? null;
    const to = draft[view.id] as SettingValue;
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    out.push({ setting: view.id, from, to });
  }
  return out;
}

/**
 * Whether a row is shown: a setting another one requires `only` when it has a value (the range of ports of the mode
 * Ports) is left out while that one has another value.
 */
export function rowShown(
  view: SettingValueView,
  views: readonly SettingValueView[],
  draft: FormDraft,
): boolean {
  for (const other of views) {
    const req = other.requires;
    if (req?.only !== true || !req.settings.includes(view.id)) continue;
    if (JSON.stringify(shownValue(other, draft)) !== JSON.stringify(req.when)) return false;
  }
  return true;
}

/** The id of a setting's field in the page: the setting's id, made safe for a selector. */
export const fieldId = (setting: string): string =>
  `ws-set-${setting.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** Why the form cannot be saved yet, or undefined: a required value left empty, a number out of its bounds. */
export function formProblem(
  views: readonly SettingValueView[],
  draft: FormDraft,
): string | undefined {
  for (const view of views) {
    const value = shownValue(view, draft);
    if (value === null && view.optional !== true && Object.hasOwn(draft, view.id)) {
      return `${view.label} cannot be empty.`;
    }
    const control = view.control;
    if (control.kind === "number" && typeof value === "number") {
      const low = control.min ?? Number.NEGATIVE_INFINITY;
      const high = control.max ?? Number.POSITIVE_INFINITY;
      if (value < low || value > high) {
        return `${view.label} is ${control.min ?? "…"} to ${control.max ?? "…"}.`;
      }
    }
    const requires = view.requires;
    if (requires !== undefined && JSON.stringify(value) === JSON.stringify(requires.when)) {
      for (const need of requires.settings) {
        const other = views.find((v) => v.id === need);
        if (other !== undefined && shownValue(other, draft) === null) {
          return `${view.label} needs ${other.label}.`;
        }
      }
    }
  }
  return undefined;
}

/** The words of where a value comes from, shown beside it when it is not the person's own. */
export function sourceWords(view: SettingValueView): string | undefined {
  if (view.source === "default") return "default";
  if (view.source === "flag") return "as the node was started";
  return undefined;
}
