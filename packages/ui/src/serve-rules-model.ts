/**
 * The rules that say which pipeline takes a task when the node starts tasks on its own (`serve.start`, `docs/serve.md`,
 * "The `serve` block"), as the settings of the pipelines edit them. Pure, so a test reads it without a browser.
 */
import type { ServeStartRule } from "@kodel-ai/node-client";

/**
 * The three states of the list, which the node keeps apart: no rule written (the one-pipeline default applies),
 * `[]` (the node starts nothing on its own) and rules.
 */
export type RulesMode = "default" | "none" | "rules";

/** One rule as the form holds it. */
export interface RuleDraft {
  /** Which card the rule is in this page, kept when rules move: a moved rule takes its open folds with it. */
  uid: number;
  pipeline: string;
  /** Kept as it was read: the node keeps a rule's engine as it is sent back. */
  engine: string;
  /** The sources it takes; none: every source. */
  sources: string[];
  /** Exact status names, each whole: a name is never split. Empty: todo. */
  statuses: string[];
  /** Any of these priorities. Empty: any priority. */
  priorities: string[];
  parent: string;
  /** Also a task that waits for the person's approval. */
  anyApproval: boolean;
}

export interface RulesDraft {
  mode: RulesMode;
  rules: RuleDraft[];
}

let uids = 0;
const nextUid = (): number => {
  uids += 1;
  return uids;
};

/**
 * A list with one more value typed by the person: trimmed, not empty, not there yet. A comma is not part of a typed value
 * (it ends one, `ListInput`), but a name read with one is kept whole.
 */
export function withValue(values: readonly string[], typed: string): string[] {
  const value = typed.trim();
  return value === "" || values.includes(value) ? [...values] : [...values, value];
}

export function ruleDraftOf(rule: ServeStartRule): RuleDraft {
  const m = rule.match ?? {};
  return {
    uid: nextUid(),
    pipeline: rule.pipeline,
    engine: rule.engine ?? "",
    sources: [...(m.source ?? [])],
    statuses: [...(m.status ?? [])],
    priorities: [...(m.priority ?? [])],
    parent: m.parent ?? "",
    anyApproval: m.approval === "any",
  };
}

/** What the node read: `start` absent is no rule, `[]` starts nothing. */
export function rulesDraftOf(start: readonly ServeStartRule[] | undefined): RulesDraft {
  if (start === undefined) return { mode: "default", rules: [] };
  if (start.length === 0) return { mode: "none", rules: [] };
  return { mode: "rules", rules: start.map(ruleDraftOf) };
}

export function ruleOf(d: RuleDraft): ServeStartRule {
  const { statuses, priorities } = d;
  const parent = d.parent.trim();
  const match: NonNullable<ServeStartRule["match"]> = {
    ...(d.sources.length === 0 ? {} : { source: [...d.sources] }),
    ...(statuses.length === 0 ? {} : { status: [...statuses] }),
    ...(priorities.length === 0 ? {} : { priority: [...priorities] }),
    ...(parent === "" ? {} : { parent }),
    ...(d.anyApproval ? { approval: "any" as const } : {}),
  };
  return {
    pipeline: d.pipeline,
    ...(d.engine === "" ? {} : { engine: d.engine }),
    ...(Object.keys(match).length === 0 ? {} : { match }),
  };
}

/** What a save sends: `null` takes the key away, `[]` is written as it is. */
export function startOf(draft: RulesDraft): ServeStartRule[] | null {
  if (draft.mode === "default") return null;
  if (draft.mode === "none") return [];
  return draft.rules.map(ruleOf);
}

/** Whether two drafts send the same thing (the Save is enabled only when they do not). */
export const sameRules = (a: RulesDraft, b: RulesDraft): boolean =>
  JSON.stringify(startOf(a)) === JSON.stringify(startOf(b));

/** A new rule: the first pipeline of the project, every todo task the person approved. */
export const newRule = (pipelines: readonly string[]): RuleDraft => ({
  uid: nextUid(),
  pipeline: pipelines[0] ?? "",
  engine: "",
  sources: [],
  statuses: [],
  priorities: [],
  parent: "",
  anyApproval: false,
});

/** The draft with rule `i` moved by `by` places (-1 up, +1 down); out of the list, as it was. */
export function moved(rules: readonly RuleDraft[], i: number, by: -1 | 1): RuleDraft[] {
  const j = i + by;
  const next = [...rules];
  const a = next[i];
  const b = next[j];
  if (a === undefined || b === undefined) return next;
  next[i] = b;
  next[j] = a;
  return next;
}

/** Why the draft cannot be sent: a rule with no pipeline, or the list of rules left empty. */
export function rulesProblem(draft: RulesDraft): string | undefined {
  if (draft.mode !== "rules") return undefined;
  if (draft.rules.length === 0)
    return "Add a rule, or choose that the node starts nothing on its own";
  const n = draft.rules.findIndex((r) => r.pipeline === "");
  return n < 0 ? undefined : `Rule ${n + 1} names no pipeline`;
}

/** What each state means, said to the person. */
export function modeWords(mode: RulesMode, pipelines: readonly string[]): string {
  if (mode === "none") {
    return "The node starts no task on its own. It still goes on with runs after your decisions; you start tasks by hand.";
  }
  if (mode === "rules") {
    return "The first rule whose conditions fit a task decides which pipeline takes it. A task no rule fits is started by hand.";
  }
  const [one] = pipelines;
  if (pipelines.length === 1 && one !== undefined) {
    return `No rule is written, so the default applies: the project has one pipeline, and the node starts every todo task you approved with ${one}.`;
  }
  return pipelines.length === 0
    ? "No rule is written. The project has no pipeline yet, so the node starts nothing on its own."
    : `No rule is written, and the project has ${pipelines.length} pipelines: the node cannot tell which takes a task, so it starts nothing on its own. Add rules to say which.`;
}

/** One line of what a rule takes, for its card's head. */
export function ruleWords(d: RuleDraft): string {
  const { statuses, priorities } = d;
  const parts = [
    statuses.length === 0 ? "todo tasks" : `${statuses.join(" or ")} tasks`,
    d.sources.length === 0 ? "" : `from ${d.sources.join(" or ")}`,
    priorities.length === 0 ? "" : `of priority ${priorities.join(" or ")}`,
    d.parent.trim() === "" ? "" : `under ${d.parent.trim()}`,
    d.anyApproval ? "approved or not" : "that you approved",
  ];
  return `Takes ${parts.filter((p) => p !== "").join(" ")}`;
}

/** Where the node's refusal belongs: a rule's card (`serve.start.<n>…`), or the whole list. */
export interface RulesRefusal {
  rule?: number;
  /** The project's serve block is in its checkout: the window cannot change it. */
  inCheckout?: boolean;
  /** The rules changed since this page read them: read them again before a save. */
  changed?: boolean;
  text: string;
}

export function refusalOf(code: string | undefined, message: string): RulesRefusal {
  if (code === "serve_changed") {
    return {
      changed: true,
      text: "The rules changed elsewhere since this page read them (in another window or in the file). Reload them to see what they are now; your changes here are dropped then.",
    };
  }
  if (code === "config_in_checkout") {
    return {
      inCheckout: true,
      text: "This project's rules are in its checkout's .kodel/config.yaml: change them there and commit.",
    };
  }
  const at = /serve\.start\.(\d+)(?:\.[\w.]+)?: (.*)$/.exec(message);
  if (at?.[1] !== undefined && at[2] !== undefined) {
    const text = at[2].replace(/^the project has no /, "This project has no ");
    return { rule: Number(at[1]), text: /[.!?]$/.test(text) ? text : `${text}.` };
  }
  return { text: message };
}
