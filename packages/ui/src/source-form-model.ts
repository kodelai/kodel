/**
 * The selection of a task source as its form edits it (TASK-NXKZ, `docs/tasks.md`, "Which tasks a source brings"):
 * filters (field · how · values) and an order (field · direction), the words the form shows for them, whether the
 * form changed, and what is wrong with it next to the control that caused it. Pure: no DOM, no client.
 */
import type {
  SelectConditionView,
  SelectSortKeyView,
  SourceCountView,
  SourceQueryFieldsView,
  SourceQueryFieldView,
  SourceSelectionView,
} from "@kodel-ai/node-client";

export const ME = "@me";
export const NONE = "@none";

/** The limits the node holds a selection to (`TASK_LIMITS`). */
export const MAX_FILTERS = 20;
export const MAX_VALUES = 50;
export const MAX_ORDER = 5;

export type Op = SelectConditionView["op"];

/** One filter of the form: the field, how it compares, the values it picked, and their names as the form saw them. */
export interface FilterRow {
  field: string;
  op: Op;
  values: string[];
  /** The names of the values, as the tracker gave them when they were picked. */
  labels: Record<string, string>;
}

export interface OrderRow {
  field: string;
  dir: "asc" | "desc";
}

export interface SelectionForm {
  filters: FilterRow[];
  order: OrderRow[];
}

/** How a filter compares, in the person's words; `is` reads "is one of" with several values. */
export function opWords(op: Op, many: boolean): string {
  return op === "none_of" ? "is none of" : op === "any_of" || many ? "is any of" : "is";
}

/** The form of a source's saved selection. */
export function formOf(select: SourceSelectionView | undefined): SelectionForm {
  return {
    filters: (select?.where ?? []).map((c) => ({
      field: c.field,
      op: c.op,
      values: [...c.values],
      labels: { ...(c.labels ?? {}) },
    })),
    order: (select?.order ?? []).map((k) => ({ field: k.field, dir: k.dir })),
  };
}

/**
 * The selection a new source starts with: the issues assigned to the signed-in user when the tracker knows one, and
 * the most recently updated first (GitHub sorts by no issue field, so a priority order is the person's own choice).
 */
export function defaultForm(fields: SourceQueryFieldsView | undefined): SelectionForm {
  if (fields === undefined) return { filters: [], order: [] };
  const assignee = fields.fields.find((f) => f.id === "assignee" && f.ops.includes("is"));
  const updated = fields.fields.find((f) => f.id === "updated" && (f.sort?.length ?? 0) > 0);
  return {
    filters:
      assignee !== undefined && fields.me !== undefined
        ? [{ field: assignee.id, op: "is", values: [ME], labels: {} }]
        : [],
    order: updated !== undefined ? [{ field: updated.id, dir: "desc" }] : [],
  };
}

/** The selection as the node keeps it, with the names of the fields and values as the form shows them now. */
export function storedOf(
  form: SelectionForm,
  fields: SourceQueryFieldsView | undefined,
): SourceSelectionView {
  const fieldOf = (id: string) => fields?.fields.find((f) => f.id === id);
  const where: SelectConditionView[] = form.filters.map((row) => {
    const field = fieldOf(row.field);
    const labels: Record<string, string> = {};
    for (const value of row.values) {
      if (value === ME || value === NONE) continue;
      const name = row.labels[value] ?? field?.values?.find((v) => v.id === value)?.name;
      if (name !== undefined && name !== value) labels[value] = name.slice(0, 100);
    }
    return {
      field: row.field,
      op: row.op,
      values: [...row.values],
      ...(field === undefined ? {} : { name: field.name.slice(0, 100) }),
      ...(Object.keys(labels).length === 0 ? {} : { labels }),
    };
  });
  const order: SelectSortKeyView[] = form.order.map((row) => {
    const field = fieldOf(row.field);
    return {
      field: row.field,
      dir: row.dir,
      ...(field === undefined ? {} : { name: field.name.slice(0, 100) }),
    };
  });
  return {
    ...(where.length === 0 ? {} : { where }),
    ...(order.length === 0 ? {} : { order }),
  };
}

/** The text two forms are compared by: values sorted, filters sorted; the order of the order keys counts. */
export function canonical(form: SelectionForm): string {
  const filters = form.filters
    .map((f) => `${f.field}\u0000${f.op}\u0000${[...f.values].sort().join("\u0001")}`)
    .sort();
  const order = form.order.map((k) => `${k.field}\u0000${k.dir}`);
  return JSON.stringify({ filters, order });
}

export const formChanged = (now: SelectionForm, was: SelectionForm): boolean =>
  canonical(now) !== canonical(was);

/** What is wrong with the form, by the place it shows: `filter:<n>`, `order:<n>`, or `form`. */
export function formProblems(
  form: SelectionForm,
  fields: SourceQueryFieldsView | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (form.filters.length > MAX_FILTERS) out.form = `At most ${MAX_FILTERS} filters`;
  if (form.order.length > MAX_ORDER) out.form = `At most ${MAX_ORDER} sort lines`;
  const fieldOf = (id: string) => fields?.fields.find((f) => f.id === id);
  form.filters.forEach((row, n) => {
    const field = fieldOf(row.field);
    if (row.values.length === 0) out[`filter:${n}`] = "Pick at least one value";
    else if (row.values.length > MAX_VALUES) out[`filter:${n}`] = `At most ${MAX_VALUES} values`;
    else if (fields !== undefined && field === undefined) {
      out[`filter:${n}`] = "The tracker no longer has this field: remove the filter";
    } else if (row.values.includes(ME) && fields !== undefined && fields.me === undefined) {
      out[`filter:${n}`] = "Nobody is signed in to the tracker: connect it, or pick people";
    }
  });
  const sorted = new Set<string>();
  form.order.forEach((row, n) => {
    if (sorted.has(row.field)) out[`order:${n}`] = "Already sorted by this above";
    sorted.add(row.field);
    const field = fieldOf(row.field);
    if (fields !== undefined && (field?.sort?.length ?? 0) === 0) {
      out[`order:${n}`] = "The tracker cannot sort by this field";
    }
  });
  return out;
}

/** The fields that filter, by group, in the order the tracker lists them. */
export function filterGroups(
  fields: SourceQueryFieldsView,
): { id: string; name: string; fields: SourceQueryFieldView[] }[] {
  const filtering = fields.fields.filter((f) => f.ops.length > 0);
  const groups = fields.groups.map((g) => ({
    ...g,
    fields: filtering.filter((f) => f.group === g.id),
  }));
  const loose = filtering.filter((f) => !fields.groups.some((g) => g.id === f.group));
  if (loose.length > 0) groups.push({ id: "", name: "Other", fields: loose });
  return groups.filter((g) => g.fields.length > 0);
}

/** The fields an order may use. */
export const sortFields = (fields: SourceQueryFieldsView): SourceQueryFieldView[] =>
  fields.fields.filter((f) => (f.sort?.length ?? 0) > 0);

/** A new filter on a field: its first operator, no value yet. */
export function newFilter(field: SourceQueryFieldView): FilterRow {
  const op: Op = field.ops.includes("any_of") ? "any_of" : (field.ops[0] ?? "is");
  return { field: field.id, op, values: [], labels: {} };
}

/** The name of a value as the form shows it. */
export function valueWords(
  row: FilterRow,
  value: string,
  fields: SourceQueryFieldsView | undefined,
): string {
  if (value === ME) return fields?.me ? `@${fields.me.name} (you)` : "Me";
  if (value === NONE) return "No value";
  const field = fields?.fields.find((f) => f.id === row.field);
  return row.labels[value] ?? field?.values?.find((v) => v.id === value)?.name ?? value;
}

/** The name of a field, or the id the selection was saved with when the tracker cannot be asked. */
export const fieldWords = (
  id: string,
  fields: SourceQueryFieldsView | undefined,
  saved?: string,
): string => fields?.fields.find((f) => f.id === id)?.name ?? saved ?? id;

/** The words of the counter: "38 of 1,240 issues", "at least 38 of …". */
export function countWords(count: SourceCountView, noun: string): string {
  const n = (x: number) => x.toLocaleString("en-US");
  return `${count.exact ? "" : "at least "}${n(count.matched)} of ${n(count.total)} ${noun}`;
}

/** Add a value to a filter (or take it away), keeping the name the tracker gave it. */
export function toggleValue(row: FilterRow, value: { id: string; name: string }): FilterRow {
  const on = row.values.includes(value.id);
  const values = on ? row.values.filter((v) => v !== value.id) : [...row.values, value.id];
  const labels = { ...row.labels };
  if (on) delete labels[value.id];
  else labels[value.id] = value.name;
  return { ...row, values, labels };
}

/** The `owner/name` of the project's first github.com repository, which the bundled GitHub source reads; else none. */
export function githubRepoOf(
  repositories: readonly { clone_url?: string; primary?: boolean }[] | undefined,
): string | undefined {
  const ordered = [...(repositories ?? [])].sort((a, b) => Number(b.primary) - Number(a.primary));
  for (const repo of ordered) {
    const m =
      /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
        repo.clone_url ?? "",
      );
    if (m) return `${m[1]}/${m[2]}`;
  }
  return undefined;
}

/** A tracker of the picker: one kodel can read now, or one that comes later (shown, not chosen). */
export interface TrackerTile {
  id: "github" | "jira" | "gitlab";
  title: string;
  text: string;
  /** Why it cannot be chosen; absent when it can. */
  off?: string;
}

/** The trackers the picker offers, GitHub first; the others are a promise of the window, not data of the node. */
export function trackerTiles(input: {
  repo: string | undefined;
  signedIn: boolean | undefined;
  hasGithub: boolean;
}): TrackerTile[] {
  const github: TrackerTile = {
    id: "github",
    title: "GitHub",
    text:
      input.repo === undefined
        ? "The issues of the project's GitHub repository."
        : `The issues of ${input.repo}. ${
            input.signedIn === false
              ? "Connect GitHub first."
              : input.signedIn === true
                ? "The node is signed in to GitHub."
                : ""
          }`.trim(),
  };
  if (input.hasGithub) github.off = "Already a source of this project.";
  else if (input.repo === undefined) github.off = "The project has no GitHub repository.";
  return [
    github,
    { id: "jira", title: "Jira", text: "Coming later.", off: "Coming later." },
    { id: "gitlab", title: "GitLab", text: "Coming later.", off: "Coming later." },
  ];
}
