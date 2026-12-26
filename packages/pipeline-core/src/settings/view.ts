/**
 * What a reader of the settings is shown (TASK-9W9E): a setting with its value and where the value comes from,
 * without its schema, so the window and the manager need no zod. A credential is never a value here: only whether
 * one is stored.
 */
import type {
  SettingControl,
  SettingDef,
  SettingEffect,
  SettingKind,
  SettingScope,
} from "./catalog";

export interface SettingValueView {
  /** The concrete id, parameters filled in. */
  id: string;
  scope: SettingScope;
  section: string;
  label: string;
  help: string;
  warning?: string;
  widens?: true;
  /** The values that widen; absent: every change does (`settingWidens`). */
  widens_with?: readonly unknown[];
  requires?: { when: unknown; settings: readonly string[]; only?: true };
  effect: SettingEffect;
  kind: SettingKind;
  control: SettingControl;
  optional?: true;
  default?: unknown;
  /** The value now; absent for a credential, a button, a device setting and an empty optional one. */
  value?: unknown;
  /** A credential: whether one is stored. */
  stored?: boolean;
  /** `file`: set in its store; `default`; `flag`: how the node was started; `device`: the window's own. */
  source: "file" | "default" | "flag" | "device";
  /** A live hint the node worked out for this line (whether Docker answers). */
  hint?: { ok: boolean; text: string };
  /**
   * Values of its choice the node does not allow now (TASK-8K3T: a sandbox mode outside `executor.sandbox.available`),
   * and why, in the person's words: the window shows them locked, and a change to one is refused.
   */
  unavailable?: { values: readonly unknown[]; why: string };
}

/** The view of a setting, given its concrete id and what the store says. */
export function settingView(
  def: SettingDef,
  id: string,
  read: { value?: unknown; stored?: boolean; source: SettingValueView["source"] },
): SettingValueView {
  return {
    id,
    scope: def.scope,
    section: def.section,
    label: def.label,
    help: def.help,
    ...(def.warning === undefined ? {} : { warning: def.warning }),
    ...(def.widens ? { widens: true as const } : {}),
    ...(def.widens && def.widensWith !== undefined ? { widens_with: def.widensWith } : {}),
    ...(def.requires === undefined ? {} : { requires: def.requires }),
    effect: def.effect,
    kind: def.kind,
    control: def.control,
    ...(def.optional ? { optional: true as const } : {}),
    ...(def.default === undefined ? {} : { default: def.default }),
    ...(read.value === undefined ? {} : { value: read.value }),
    ...(read.stored === undefined ? {} : { stored: read.stored }),
    source: read.source,
  };
}

/** One line of a proposal as the card and the window show it. */
export interface ProposalRowView {
  setting: string;
  label: string;
  help: string;
  warning?: string;
  widens?: true;
  widens_with?: readonly unknown[];
  hint?: { ok: boolean; text: string };
  effect: SettingEffect;
  kind: SettingKind;
  control: SettingControl;
  optional?: true;
  requires?: { when: unknown; settings: readonly string[]; only?: true };
  /** `device`: the window applies it on its own device and knows what it was. */
  device?: true;
  /** Not a line of the proposal: a setting another line requires; the window shows it when that line needs it. */
  required?: true;
  /** What it is now (`null`: not set); absent for a credential, a button and a device setting. */
  was?: unknown;
  /** A credential: whether one is stored now. */
  was_stored?: boolean;
  /** What is proposed. */
  to?: unknown;
  action?: "set" | "remove";
  /** After a decision: what was applied, and whether the person changed it or left it out. */
  result?: { to?: unknown; stored?: "set" | "removed"; edited?: boolean; dropped?: boolean };
}

export interface ProposalGroupView {
  scope: SettingScope;
  /** The project's id; empty for the node and the device. */
  owner: string;
  section: string;
  section_label: string;
  rows: ProposalRowView[];
}

/** A proposal of settings as the card shows it: the node builds it from the catalog and its own reads. */
export interface ProposalView {
  id: string;
  title: string;
  scope: SettingScope;
  project?: string;
  state: "waits" | "applied" | "discarded" | "replaced";
  /** Who proposed it: a manager conversation of the node, or an MCP client over HTTP. */
  by: "manager" | "mcp";
  groups: ProposalGroupView[];
  proposed_at: number;
  decided_at?: number;
}
