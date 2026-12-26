/**
 * The settings of the node and its projects (TASK-9W9E, `docs/settings.md`): read them for the window and the
 * manager, keep a manager's proposal, and apply a change the person made (in the window, or by accepting a
 * proposal in its card). There is one way a setting is written, `apply`:
 *
 *  1. every value is checked against the catalog and the requirements between settings, and the line of the
 *     history is encoded first, so a value shaped like a credential is refused before anything is written;
 *  2. the stores are written one by one, each under its own lock and against the value the change was made from
 *     (a key changed since is a conflict that names it, a change of another key of the same file is not);
 *  3. when a store fails, the ones already written are set back, key by key, the same way;
 *  4. credentials are written last: a value typed in the card cannot be taken back once stored;
 *  5. the line of the history is appended.
 *
 * Nothing here is reachable by an agent: a manager only proposes (`propose`); `accept`, `discard` and `change`
 * are the person's, behind a paired device or the node's own socket.
 */
import { randomBytes } from "node:crypto";
import { KodelError, redactDeep, redactText } from "@kodel-ai/pipeline-core";
import { TASK_SOURCE_NAME } from "@kodel-ai/pipeline-core/node";
import {
  encodeSettingsHistoryLine,
  MAX_PROPOSAL_SUMMARY,
  MAX_PROPOSAL_TITLE,
  type ProposalGroupView,
  type ProposalLine,
  type ProposalRowView,
  type ProposalView,
  resolveSetting,
  SECTION_LABELS,
  type SettingCheck,
  type SettingDef,
  type SettingParam,
  type SettingScope,
  type SettingStore,
  type SettingsHistoryLine,
  type SettingsProposal,
  type SettingValueView,
  settingId,
  settingPath,
  settingsOf,
  settingValueOf,
  settingView,
} from "@kodel-ai/pipeline-core/settings";
import { bringPipelines, pipelinePlace } from "../pipeline-store";
import { secretNameProblem } from "../project-secrets";
import { readProjectSettings } from "../project-settings";
import {
  appendHistory,
  clearPending,
  listProposals,
  MAX_WAITING_PROPOSALS,
  markPending,
  type PendingChange,
  pruneProposals,
  readPending,
  readProposal,
  withProposals,
  writeProposal,
} from "./records-file";
import {
  type CredentialStore,
  nodeSecretsStore,
  projectConfigStore,
  projectSecretsStore,
  projectSettingsStore,
  registryStore,
  type SettingsProject,
  type StoreContext,
  sameValue,
  type ValueStore,
} from "./stores";
import { taskSourcesStore } from "./task-sources";

export interface SettingsServiceDeps {
  base: string;
  now?: () => number;
  /** A project of the node by its id; undefined for one the node does not serve. */
  project(id: string): Promise<SettingsProject | undefined>;
  /** Stores made by the caller (the voice and the MCP access of the CLI), over the ones of this package. */
  values?: Partial<Record<SettingStore, ValueStore>>;
  credentials?: Partial<Record<SettingStore, CredentialStore>>;
  /** Which values a parameter may name (`any`: whatever the store takes) and which a list shows. */
  params?(
    param: SettingParam,
    ctx: StoreContext,
  ): Promise<{ valid: readonly string[] | "any"; listed: readonly string[] } | undefined>;
  /** A live hint for a line (whether Docker answers). */
  hint?(check: SettingCheck): Promise<{ ok: boolean; text: string } | undefined>;
  /**
   * Values of a setting the node does not allow now, and why (TASK-8K3T: a sandbox mode the person took off
   * `executor.sandbox.available` on the node's machine): shown locked, and a change to one is refused.
   */
  unavailable?(id: string): Promise<{ values: readonly unknown[]; why: string } | undefined>;
  /** After stores were written: the node reads what changed again (its redaction after a credential). */
  changed?(stores: readonly SettingStore[], ctx: StoreContext): Promise<void>;
}

export interface SettingsQuery {
  scope: "node" | "project";
  project?: string;
  section?: string;
  topic?: string;
  ids?: readonly string[];
  /** A connection that does not see every project reads no setting of the node (default: it may). */
  node?: boolean;
}

/** A line of a proposal as a manager gives it. */
export type ProposeLine =
  | { setting: string; to: unknown }
  | { setting: string; stored: "set" | "remove" }
  | { setting: string; plate: true };

export interface ProposeInput {
  scope: "node" | "project";
  project?: string;
  title: string;
  summary: string;
  lines: readonly ProposeLine[];
  by: { session?: string; conversation?: string; access?: string };
  /** A connection that does not see every project proposes no setting of the node (default: it may). */
  node?: boolean;
}

/** The most proposals of MCP clients (no conversation of the node) that wait at once, so they never fill the node's. */
export const MAX_WAITING_REMOTE_PROPOSALS = 5;

export interface AcceptInput {
  /** A value the person chose in place of the proposed one (`null` empties an optional one). */
  overrides?: Readonly<Record<string, unknown>>;
  /** Lines the person left out. */
  dropped?: readonly string[];
  /** The credentials the person typed, by setting. */
  credentials?: Readonly<Record<string, string>>;
  /** What the person saw each value to be: the change is made against it. */
  seen?: Readonly<Record<string, unknown>>;
  by: string;
  via?: string;
}

export interface ChangeInput {
  scope: "node" | "project";
  project?: string;
  /** At a change of where the pipelines are kept: copy them from the place left into the new one, when it has none. */
  follow?: { bring_pipelines?: boolean };
  values?: readonly { setting: string; from: unknown; to: unknown }[];
  credentials?: readonly { setting: string; action: "set" | "remove"; value?: string }[];
  by: string;
  via?: string;
}

export interface Applied {
  setting: string;
  from?: unknown;
  to?: unknown;
  stored?: "set" | "removed";
  edited?: true;
  proposed?: unknown;
}

const VALUE_ORDER: readonly SettingStore[] = [
  "project-config",
  "project-settings",
  "task-sources",
  "registry",
  "voice",
  "mcp-access",
  "telemetry",
];

/** The conversation a proposal came from: its chain's first session, else its own session. */
const conversationOf = (by: { session?: string; conversation?: string }): string | undefined =>
  by.conversation ?? by.session;

const nullable = (value: unknown): unknown => (value === undefined ? null : value);
const absent = (value: unknown): unknown => (value === null ? undefined : value);

interface Resolved {
  def: SettingDef;
  params: Record<string, string>;
  id: string;
}

export interface SettingsService {
  view(query: SettingsQuery): Promise<SettingValueView[]>;
  propose(input: ProposeInput): Promise<{ proposal: SettingsProposal; replaced: string[] }>;
  proposal(id: string): Promise<ProposalView | undefined>;
  proposals(): Promise<ProposalView[]>;
  record(id: string): Promise<SettingsProposal | undefined>;
  accept(
    id: string,
    input: AcceptInput,
  ): Promise<{ proposal: SettingsProposal; applied: Applied[] }>;
  discard(id: string, by: string): Promise<SettingsProposal>;
  change(input: ChangeInput): Promise<Applied[]>;
  /** A change of this place (the node, or a project) that a process left half written. */
  interrupted(where: {
    scope: "node" | "project";
    project?: string;
  }): Promise<PendingChange | undefined>;
}

export function createSettingsService(deps: SettingsServiceDeps): SettingsService {
  const now = deps.now ?? Date.now;
  const values: Partial<Record<SettingStore, ValueStore>> = {
    "project-config": projectConfigStore,
    "project-settings": projectSettingsStore,
    registry: registryStore,
    "task-sources": taskSourcesStore,
    ...deps.values,
  };
  const credentials: Partial<Record<SettingStore, CredentialStore>> = {
    "project-secrets": projectSecretsStore,
    "node-secrets": nodeSecretsStore,
    ...deps.credentials,
  };

  async function contextOf(
    scope: "node" | "project",
    project: string | undefined,
  ): Promise<StoreContext> {
    if (scope === "node") return { base: deps.base };
    if (project === undefined) throw new KodelError("INVALID_ARGUMENTS", "name the project");
    const found = await deps.project(project);
    if (found === undefined) {
      throw new KodelError(
        "SETTINGS_NOT_ON_NODE",
        `${project} is not a project of this node; its settings are changed in its own config`,
      );
    }
    return { base: deps.base, project: found };
  }

  /** The place a setting's parameters are of: a node's setting lists the node's, also in a project's view. */
  const scoped = (def: SettingDef, ctx: StoreContext): StoreContext =>
    def.scope === "node" ? { base: ctx.base } : ctx;

  async function paramsOf(param: SettingParam, ctx: StoreContext) {
    const given = await deps.params?.(param, ctx);
    if (given !== undefined) return given;
    if (param === "repository" && ctx.project !== undefined) {
      const names = ((await readProjectSettings(ctx.project.home)).project?.repositories ?? []).map(
        (r) => r.name,
      );
      return { valid: names, listed: names };
    }
    if (param === "secret") return { valid: "any" as const, listed: [] };
    if (param === "source" && ctx.project !== undefined) {
      const names = (await readProjectSettings(ctx.project.home)).tasks.sources.map((s) => s.name);
      // A new source is named by the proposal that adds it.
      return { valid: "any" as const, listed: names };
    }
    return { valid: [] as string[], listed: [] as string[] };
  }

  /** The setting an id names, checked: in the catalog, of a scope this change may touch, its parameters known. */
  async function resolve(
    id: string,
    scopes: readonly SettingScope[],
    ctx: StoreContext,
  ): Promise<Resolved> {
    const found = resolveSetting(id);
    if (found === undefined)
      throw new KodelError("INVALID_ARGUMENTS", `${id}: there is no such setting`);
    if (!scopes.includes(found.def.scope)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${id}: a setting of the ${found.def.scope}, not of this change`,
      );
    }
    for (const param of found.def.params ?? []) {
      const value = found.params[param] ?? "";
      if (param === "secret") {
        const problem = secretNameProblem(value);
        if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", `${id}: ${problem}`);
      }
      if (param === "source" && !TASK_SOURCE_NAME.test(value)) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `${id}: a task source is named in lowercase, like local or github`,
        );
      }
      const known = await paramsOf(param, scoped(found.def, ctx));
      if (known.valid !== "any" && !known.valid.includes(value)) {
        throw new KodelError("INVALID_ARGUMENTS", `${id}: there is no ${param} ${value}`);
      }
    }
    return { def: found.def, params: found.params, id };
  }

  async function readValues(
    ctx: StoreContext,
    items: readonly Resolved[],
  ): Promise<Map<string, unknown>> {
    const read = new Map<string, unknown>();
    const byStore = new Map<SettingStore, Resolved[]>();
    for (const item of items) {
      if (item.def.kind !== "value" || item.def.store === "device") continue;
      byStore.set(item.def.store, [...(byStore.get(item.def.store) ?? []), item]);
    }
    for (const [store, list] of byStore) {
      const adapter = values[store];
      if (adapter === undefined) continue;
      const got = await adapter.read(
        ctx,
        list.map((i) => settingPath(i.def, i.params)),
      );
      for (const [n, item] of list.entries()) read.set(item.id, got[n]);
    }
    return read;
  }

  async function readStored(
    ctx: StoreContext,
    items: readonly Resolved[],
  ): Promise<Map<string, boolean>> {
    const read = new Map<string, boolean>();
    const byStore = new Map<SettingStore, Resolved[]>();
    for (const item of items) {
      if (item.def.kind !== "stored") continue;
      byStore.set(item.def.store, [...(byStore.get(item.def.store) ?? []), item]);
    }
    for (const [store, list] of byStore) {
      const adapter = credentials[store];
      if (adapter === undefined) continue;
      const got = await adapter.stored(
        ctx,
        list.map((i) => settingPath(i.def, i.params)[0] ?? ""),
      );
      for (const [n, item] of list.entries()) read.set(item.id, got[n] === true);
    }
    return read;
  }

  async function expand(defs: readonly SettingDef[], ctx: StoreContext): Promise<Resolved[]> {
    const out: Resolved[] = [];
    for (const def of defs) {
      const params = def.params ?? [];
      if (params.length === 0) {
        out.push({ def, params: {}, id: def.id });
        continue;
      }
      const param = params[0] as SettingParam;
      for (const value of (await paramsOf(param, scoped(def, ctx))).listed) {
        const filled = { [param]: value };
        out.push({ def, params: filled, id: settingId(def, filled) });
      }
    }
    return out;
  }

  async function viewsOf(
    ctx: StoreContext,
    items: readonly Resolved[],
  ): Promise<SettingValueView[]> {
    const read = await readValues(ctx, items);
    const stored = await readStored(ctx, items);
    const views: SettingValueView[] = [];
    for (const item of items) {
      const { def } = item;
      if (def.kind === "stored") {
        views.push(
          settingView(def, item.id, { stored: stored.get(item.id) === true, source: "file" }),
        );
        continue;
      }
      if (def.kind === "plate") {
        const plate = settingView(def, item.id, { source: "default" });
        const check = def.check === undefined ? undefined : await deps.hint?.(def.check);
        if (check !== undefined) plate.hint = check;
        views.push(plate);
        continue;
      }
      const value = read.get(item.id);
      const fallback =
        value === undefined
          ? await values[def.store]?.fallback?.(ctx, settingPath(def, item.params))
          : undefined;
      const view =
        value !== undefined
          ? settingView(def, item.id, { value, source: "file" })
          : fallback !== undefined
            ? settingView(def, item.id, { value: fallback.value, source: fallback.source })
            : settingView(def, item.id, {
                ...(def.default === undefined ? {} : { value: def.default }),
                source: "default",
              });
      const check = def.check === undefined ? undefined : await deps.hint?.(def.check);
      if (check !== undefined) view.hint = check;
      const locked = await deps.unavailable?.(item.id);
      if (locked !== undefined && locked.values.length > 0) view.unavailable = locked;
      views.push(view);
    }
    return views;
  }

  /** What a setting is now: its stored value, or its default. */
  const effective = (def: SettingDef, stored: unknown): unknown => stored ?? def.default;

  /** What is in force: the stored value, else the store's fallback (the node's flag), else the default. */
  async function inForce(ctx: StoreContext, item: Resolved, stored: unknown): Promise<unknown> {
    if (stored !== undefined) return stored;
    const fallback = await values[item.def.store]?.fallback?.(
      ctx,
      settingPath(item.def, item.params),
    );
    return fallback !== undefined ? fallback.value : item.def.default;
  }

  /** The settings a value requires that have none, given the other values of the change. */
  async function missingRequired(
    ctx: StoreContext,
    finals: ReadonlyMap<string, unknown>,
    scopes: readonly SettingScope[],
  ): Promise<string[]> {
    const missing: string[] = [];
    for (const [id, value] of finals) {
      const found = resolveSetting(id);
      const requires = found?.def.requires;
      if (requires === undefined || !sameValue(value, requires.when)) continue;
      for (const need of requires.settings) {
        if (finals.has(need)) {
          if (absent(finals.get(need)) === undefined) missing.push(need);
          continue;
        }
        const resolved = await resolve(need, scopes, ctx);
        const now = (await readValues(ctx, [resolved])).get(need);
        if (now === undefined) missing.push(need);
      }
    }
    return missing;
  }

  async function apply(
    ctx: StoreContext,
    scope: SettingScope,
    given: readonly {
      item: Resolved;
      from: unknown;
      to: unknown;
      edited?: true;
      proposed?: unknown;
    }[],
    stored: readonly { item: Resolved; action: "set" | "remove"; value?: string }[],
    meta: { by: string; via?: string; proposal?: string; dropped?: readonly string[] },
  ): Promise<Applied[]> {
    // A store that records who changed it (the policies of a task source) is told who did.
    ctx = { ...ctx, by: meta.by };
    let changes = given;
    // What the person saw is the value in force: a default they saw is "not stored" to the store.
    const raw = await readValues(
      ctx,
      changes.map((c) => c.item),
    );
    const normalized: (typeof changes)[number][] = [];
    for (const c of changes) {
      if (raw.get(c.item.id) !== undefined) {
        normalized.push(c);
        continue;
      }
      // Not stored: in force is the store's fallback (the node's flag) or the catalog's default.
      const fallback = await values[c.item.def.store]?.fallback?.(
        ctx,
        settingPath(c.item.def, c.item.params),
      );
      const inForce = fallback !== undefined ? fallback.value : effective(c.item.def, undefined);
      normalized.push(sameValue(inForce, c.from) ? { ...c, from: undefined } : c);
    }
    changes = normalized;
    // 1. Checked whole, and the history's line encoded, before anything is written; a value is kept as its schema
    // reads it (a line trimmed).
    changes = changes.map((change) => {
      const checked = settingValueOf(change.item.def, nullable(change.to));
      if (!checked.ok)
        throw new KodelError("SETTINGS_INVALID", `${change.item.def.label}: ${checked.problem}`);
      return { ...change, to: absent(checked.value) };
    });
    // A value the node does not allow now (a sandbox mode taken off `available`) is refused, whatever asks for it.
    for (const change of changes) {
      const locked = await deps.unavailable?.(change.item.id);
      const to = nullable(change.to);
      if (locked !== undefined && locked.values.some((v) => sameValue(v, to))) {
        throw new KodelError("SETTINGS_INVALID", `${change.item.def.label}: ${locked.why}`);
      }
    }
    for (const s of stored) {
      if (s.action !== "set") continue;
      if (s.value === undefined || s.value === "") {
        throw new KodelError("SETTINGS_INVALID", `${s.item.def.label}: type its value`);
      }
      const name = settingPath(s.item.def, s.item.params)[0] ?? "";
      const problem = credentials[s.item.def.store]?.problem?.(name, s.value);
      if (problem !== undefined)
        throw new KodelError("SETTINGS_INVALID", `${s.item.def.label}: ${problem}`);
    }
    // A value the redaction would change looks like a credential: it is not kept as a setting, nor in the history.
    for (const change of changes) {
      const to = nullable(change.to);
      if (JSON.stringify(redactDeep(to)) !== JSON.stringify(to)) {
        throw new KodelError(
          "SETTINGS_INVALID",
          `${change.item.def.label}: the value looks like a credential and is not kept as a setting; a credential goes in a secret`,
        );
      }
    }
    const scopes: SettingScope[] = ["node", "project"];
    const finals = new Map(changes.map((c) => [c.item.id, nullable(c.to)]));
    const missing = await missingRequired(ctx, finals, scopes);
    if (missing.length > 0) {
      throw new KodelError(
        "SETTINGS_INVALID",
        `this change needs a value for ${missing.join(", ")} too`,
      );
    }
    const applied: Applied[] = [
      ...changes.map(
        (c): Applied => ({
          setting: c.item.id,
          from: nullable(c.from),
          to: nullable(c.to),
          ...(c.edited ? { edited: true as const } : {}),
          ...(c.edited ? { proposed: nullable(c.proposed) } : {}),
        }),
      ),
      ...stored.map(
        (s): Applied => ({ setting: s.item.id, stored: s.action === "set" ? "set" : "removed" }),
      ),
    ];
    const line: SettingsHistoryLine = redactDeep({
      v: 1,
      at: now(),
      by: meta.by,
      ...(meta.via === undefined ? {} : { via: meta.via }),
      ...(meta.proposal === undefined ? {} : { proposal: meta.proposal }),
      scope,
      ...(ctx.project === undefined ? {} : { project: ctx.project.id }),
      outcome: "applied",
      changes: applied,
      ...(meta.dropped && meta.dropped.length > 0 ? { dropped: [...meta.dropped] } : {}),
    } as SettingsHistoryLine);
    try {
      encodeSettingsHistoryLine(line);
    } catch (error) {
      throw new KodelError(
        "SETTINGS_INVALID",
        `a value looks like a credential and is not kept as a setting (${error instanceof Error ? error.message : String(error)}); a credential goes in a secret`,
      );
    }

    // Every store takes its part, parsed whole, before anything is written or marked.
    for (const store of VALUE_ORDER) {
      const mine = changes
        .filter((c) => c.item.def.store === store)
        .map((c) => ({
          setting: c.item.id,
          path: settingPath(c.item.def, c.item.params),
          from: absent(c.from),
          to: absent(c.to),
        }));
      if (mine.length > 0) await values[store]?.check?.(ctx, mine);
    }

    // 2. The stores one by one, each against what the change was made from.
    await markPending(deps.base, {
      at: line.at,
      scope,
      ...(ctx.project === undefined ? {} : { project: ctx.project.id }),
      settings: applied.map((a) => a.setting),
    });
    const written: {
      store: SettingStore;
      changes: { setting: string; path: string[]; from: unknown; to: unknown }[];
      undo?: () => Promise<void>;
    }[] = [];
    const touched: SettingStore[] = [];
    const writeStored = async (list: typeof stored) => {
      for (const s of list) {
        const adapter = credentials[s.item.def.store];
        if (adapter === undefined) {
          throw new KodelError("SETTINGS_INVALID", `this node does not keep ${s.item.def.store}`);
        }
        await adapter.store(ctx, storedChange(s));
        if (!touched.includes(s.item.def.store)) touched.push(s.item.def.store);
      }
    };
    const storedChange = (s: (typeof stored)[number]) => ({
      setting: s.item.id,
      name: settingPath(s.item.def, s.item.params)[0] ?? "",
      action: s.action,
      ...(s.value === undefined ? {} : { value: s.value }),
      by: meta.by,
      at: line.at,
    });
    // A credential written through a value store goes with that store's values (a voice provider's key).
    const through = (store: SettingStore) =>
      stored.filter((s) => credentials[s.item.def.store]?.via === store);
    const late = stored.filter((s) => credentials[s.item.def.store]?.via === undefined);
    try {
      for (const store of VALUE_ORDER) {
        const mine = changes
          .filter((c) => c.item.def.store === store)
          .map((c) => ({
            setting: c.item.id,
            path: settingPath(c.item.def, c.item.params),
            from: absent(c.from),
            to: absent(c.to),
          }));
        const withThem = through(store);
        if (mine.length === 0 && withThem.length === 0) continue;
        const adapter = values[store];
        if (adapter === undefined)
          throw new KodelError("SETTINGS_INVALID", `this node does not keep ${store}`);
        const undo = await adapter.write(ctx, mine, withThem.map(storedChange));
        written.push({ store, changes: mine, ...(typeof undo === "function" ? { undo } : {}) });
        touched.push(store);
        for (const s of withThem)
          if (!touched.includes(s.item.def.store)) touched.push(s.item.def.store);
      }
      // 4. Credentials last: a value typed in the card is not taken back once stored.
      await writeStored(late);
    } catch (error) {
      // 3. Set back what was written, newest first; a store that cannot be set back leaves the mark of the change.
      // A store that failed and could not set its own part back says so (`partial`): the mark stays for it too.
      let undone = !(error instanceof KodelError && error.details?.partial === true);
      for (const done of [...written].reverse()) {
        try {
          if (done.undo !== undefined) await done.undo();
          else
            await values[done.store]?.write(
              ctx,
              done.changes.map((c) => ({ ...c, from: c.to, to: c.from })),
            );
        } catch {
          undone = false;
        }
      }
      if (undone)
        await clearPending(deps.base, {
          scope,
          ...(ctx.project === undefined ? {} : { project: ctx.project.id }),
        });
      if (written.length > 0 && touched.length > 0)
        await deps.changed?.(touched, ctx).catch(() => undefined);
      if (
        error instanceof KodelError &&
        (written.length === 0 || error.code === "SETTINGS_CHANGED")
      )
        throw error;
      throw new KodelError(
        "SETTINGS_WRITE_FAILED",
        `${error instanceof Error ? error.message : String(error)}${undone ? "; what was written before it was set back" : "; some of it may be written: see the settings"}`,
      );
    }
    await clearPending(deps.base, {
      scope,
      ...(ctx.project === undefined ? {} : { project: ctx.project.id }),
    });
    await deps.changed?.(touched, ctx).catch(() => undefined);
    // 5. The history; the change stands even when its line cannot be appended.
    await appendHistory(deps.base, line).catch(() => undefined);
    return applied;
  }

  async function rowsOf(
    proposal: SettingsProposal,
    ctx: StoreContext,
    reads = true,
  ): Promise<ProposalGroupView[]> {
    const waiting = proposal.decision === undefined;
    const items: { line: ProposalLine; item: Resolved }[] = [];
    for (const line of proposal.lines) {
      const found = resolveSetting(line.setting);
      // A line the catalog does not know (a file edited by hand) is not shown and never applied.
      if (found === undefined) continue;
      if (line.kind === "stored" && found.def.kind !== "stored") continue;
      if (line.kind === "plate" && found.def.kind !== "plate") continue;
      if (line.kind === "device" && found.def.store !== "device") continue;
      if (line.kind === "value" && (found.def.kind !== "value" || found.def.store === "device"))
        continue;
      items.push({ line, item: { def: found.def, params: found.params, id: line.setting } });
    }
    const now =
      waiting && reads
        ? await readValues(
            ctx,
            items.map((i) => i.item),
          )
        : new Map<string, unknown>();
    const storedNow =
      waiting && reads
        ? await readStored(
            ctx,
            items.map((i) => i.item),
          )
        : new Map<string, boolean>();
    const result = new Map((proposal.decision?.applied ?? []).map((a) => [a.setting, a]));
    const groups: ProposalGroupView[] = [];
    for (const { line, item } of items) {
      const { def } = item;
      const row: ProposalRowView = {
        setting: item.id,
        label: def.label,
        help: def.help,
        ...(def.warning === undefined ? {} : { warning: def.warning }),
        ...(def.widens ? { widens: true as const } : {}),
        ...(def.widens && def.widensWith !== undefined ? { widens_with: def.widensWith } : {}),
        effect: def.effect,
        kind: def.kind,
        control: def.control,
        ...(def.optional ? { optional: true as const } : {}),
        ...(def.requires === undefined ? {} : { requires: def.requires }),
      };
      if (line.kind === "value") {
        row.was = nullable(
          waiting && reads
            ? await inForce(ctx, item, now.get(item.id))
            : effective(def, absent(line.from)),
        );
        row.to = nullable(line.to);
      } else if (line.kind === "stored") {
        row.was_stored = waiting && reads ? storedNow.get(item.id) === true : line.was_stored;
        row.action = line.action;
      } else if (line.kind === "device") {
        row.device = true;
        row.to = nullable(line.to);
      }
      if (def.check !== undefined && waiting) {
        const hint = await deps.hint?.(def.check);
        if (hint !== undefined) row.hint = hint;
      }
      if (proposal.decision !== undefined) {
        const done = result.get(item.id);
        const dropped = proposal.decision.dropped.includes(item.id);
        row.result = {
          ...(done?.to === undefined ? {} : { to: done.to }),
          ...(done?.stored === undefined ? {} : { stored: done.stored }),
          ...(proposal.decision.edited.includes(item.id) ? { edited: true } : {}),
          ...(dropped ? { dropped: true } : {}),
        };
      }
      const owner = def.scope === "project" ? (proposal.project ?? "") : "";
      let group = groups.find(
        (g) => g.scope === def.scope && g.owner === owner && g.section === def.section,
      );
      if (group === undefined) {
        group = {
          scope: def.scope,
          owner,
          section: def.section,
          section_label: SECTION_LABELS[def.section] ?? def.section,
          rows: [],
        };
        groups.push(group);
      }
      group.rows.push(row);
    }
    // The settings a line requires that the proposal does not name: shown when the person's choice needs them.
    if (waiting && reads) {
      const named = new Set(items.map((i) => i.item.id));
      for (const { item } of items) {
        for (const need of item.def.requires?.settings ?? []) {
          if (named.has(need)) continue;
          const found = resolveSetting(need);
          if (found === undefined || found.def.kind !== "value") continue;
          named.add(need);
          const required: Resolved = { def: found.def, params: found.params, id: need };
          const now = (await readValues(ctx, [required])).get(need);
          const row: ProposalRowView = {
            setting: need,
            label: found.def.label,
            help: found.def.help,
            effect: found.def.effect,
            kind: found.def.kind,
            control: found.def.control,
            ...(found.def.optional ? { optional: true as const } : {}),
            required: true,
            was: nullable(effective(found.def, now)),
          };
          const owner = found.def.scope === "project" ? (proposal.project ?? "") : "";
          const group = groups.find(
            (g) =>
              g.scope === found.def.scope && g.owner === owner && g.section === found.def.section,
          );
          if (group !== undefined) group.rows.push(row);
          else {
            groups.push({
              scope: found.def.scope,
              owner,
              section: found.def.section,
              section_label: SECTION_LABELS[found.def.section] ?? found.def.section,
              rows: [row],
            });
          }
        }
      }
    }
    return groups;
  }

  async function viewOf(proposal: SettingsProposal): Promise<ProposalView> {
    // A proposal of a project the node no longer serves is shown as it was proposed, without reads.
    let reads = true;
    const ctx = await contextOf(
      proposal.scope === "app" ? "node" : proposal.scope,
      proposal.project,
    ).catch(() => {
      reads = false;
      return { base: deps.base } as StoreContext;
    });
    return {
      id: proposal.id,
      title: proposal.title,
      scope: proposal.scope,
      ...(proposal.project === undefined ? {} : { project: proposal.project }),
      state: proposal.decision?.outcome ?? "waits",
      by: proposal.by.session === undefined && proposal.by.access !== undefined ? "mcp" : "manager",
      groups: await rowsOf(proposal, ctx, reads),
      proposed_at: proposal.proposed_at,
      ...(proposal.decision === undefined ? {} : { decided_at: proposal.decision.at }),
    } as ProposalView;
  }

  async function waiting(id: string): Promise<SettingsProposal> {
    const proposal = await readProposal(deps.base, id);
    if (proposal === undefined)
      throw new KodelError("INVALID_ARGUMENTS", `there is no settings proposal ${id}`);
    if (proposal.decision !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the settings proposal ${id} was ${proposal.decision.outcome} already`,
      );
    }
    return proposal;
  }

  async function acceptOne(
    id: string,
    input: AcceptInput,
  ): Promise<{ proposal: SettingsProposal; applied: Applied[] }> {
    const proposal = await waiting(id);
    const ctx = await contextOf(
      proposal.scope === "app" ? "node" : proposal.scope,
      proposal.project,
    );
    const scopes: SettingScope[] = ["project", "node"];
    const dropped = new Set(input.dropped ?? []);
    const overrides = input.overrides ?? {};
    const changes: {
      item: Resolved;
      from: unknown;
      to: unknown;
      edited?: true;
      proposed?: unknown;
    }[] = [];
    const stored: { item: Resolved; action: "set" | "remove"; value?: string }[] = [];
    const decided: SettingsProposal["lines"] = [];
    const named = new Set<string>();
    for (const line of proposal.lines) {
      named.add(line.setting);
      if (dropped.has(line.setting) || line.kind === "plate" || line.kind === "device") continue;
      // Untrusted: the file is checked against the catalog again; a line it does not take is not applied.
      const found = resolveSetting(line.setting);
      if (found === undefined) continue;
      const item = await resolve(line.setting, scopes, ctx);
      if (line.kind === "stored") {
        if (item.def.kind !== "stored") continue;
        const value = input.credentials?.[line.setting];
        stored.push({ item, action: line.action, ...(value === undefined ? {} : { value }) });
        decided.push(line);
        continue;
      }
      if (item.def.kind !== "value" || item.def.store === "device") continue;
      const edited =
        Object.hasOwn(overrides, line.setting) && !sameValue(overrides[line.setting], line.to);
      const to = edited ? overrides[line.setting] : line.to;
      const from = Object.hasOwn(input.seen ?? {}, line.setting)
        ? input.seen?.[line.setting]
        : line.from;
      changes.push({
        item,
        from,
        to,
        ...(edited ? { edited: true as const, proposed: line.to } : {}),
      });
    }
    // A value the card asked for because a line requires it (the image of Docker) comes as an override too.
    for (const [setting, to] of Object.entries(overrides)) {
      if (named.has(setting)) continue;
      const required = proposal.lines.some((l) =>
        resolveSetting(l.setting)?.def.requires?.settings.includes(setting),
      );
      if (!required)
        throw new KodelError("INVALID_ARGUMENTS", `${setting} is not a line of this proposal`);
      const item = await resolve(setting, scopes, ctx);
      const from = Object.hasOwn(input.seen ?? {}, setting)
        ? input.seen?.[setting]
        : (await readValues(ctx, [item])).get(setting);
      changes.push({ item, from, to, edited: true });
    }
    const applied =
      changes.length + stored.length === 0
        ? []
        : await apply(
            ctx,
            proposal.scope,
            changes.map((c) => ({ ...c, from: absent(c.from) })),
            stored,
            {
              by: input.by,
              ...(input.via === undefined ? {} : { via: input.via }),
              proposal: proposal.id,
              dropped: [...dropped],
            },
          );
    const device = proposal.lines.filter((l) => l.kind === "device" && !dropped.has(l.setting));
    const next: SettingsProposal = {
      ...proposal,
      decision: {
        outcome: "applied",
        at: now(),
        by: input.by,
        edited: applied.filter((a) => a.edited).map((a) => a.setting),
        dropped: [...dropped].filter((d) => named.has(d)),
        applied: [
          ...applied.map((a) => ({
            setting: a.setting,
            ...(a.to === undefined ? {} : { to: a.to }),
            ...(a.stored === undefined ? {} : { stored: a.stored }),
          })),
          ...device.map((l) => ({
            setting: l.setting,
            ...(l.kind === "device" ? { to: l.to } : {}),
          })),
        ],
      },
    };
    await withProposals(deps.base, () => writeProposal(deps.base, next));
    return { proposal: next, applied };
  }

  /** The proposals being accepted now: a second accept of one waits for nothing and is refused. */
  const accepting = new Set<string>();

  return {
    async view(query) {
      const ctx = await contextOf(query.scope, query.project);
      let defs = settingsOf({
        scope: query.scope,
        ...(query.section === undefined ? {} : { section: query.section }),
        ...(query.topic === undefined ? {} : { topic: query.topic }),
      });
      if (query.topic !== undefined && query.scope === "project" && query.node !== false) {
        // A topic spans the node too (the sandbox of isolation): its node settings come with it.
        defs = [...defs, ...settingsOf({ scope: "node", topic: query.topic })];
      }
      let items = await expand(defs, ctx);
      if (query.ids !== undefined) {
        const wanted = new Set(query.ids);
        const scopes: SettingScope[] =
          query.scope === "project"
            ? query.node === false
              ? ["project"]
              : ["project", "node"]
            : ["node"];
        items = [];
        for (const id of wanted) items.push(await resolve(id, scopes, ctx));
      }
      return viewsOf(ctx, items);
    },

    async propose(input) {
      const ctx = await contextOf(input.scope, input.project);
      const scopes: SettingScope[] =
        input.scope === "project"
          ? input.node === false
            ? ["project", "app"]
            : ["project", "node", "app"]
          : ["node", "app"];
      const title = redactText(input.title.trim()).slice(0, MAX_PROPOSAL_TITLE);
      if (title === "") throw new KodelError("INVALID_ARGUMENTS", "give the proposal a title");
      const summary = redactText(input.summary.trim()).slice(0, MAX_PROPOSAL_SUMMARY);
      const seen = new Set<string>();
      const items: { item: Resolved; given: ProposeLine }[] = [];
      for (const given of input.lines) {
        if (seen.has(given.setting)) {
          throw new KodelError("INVALID_ARGUMENTS", `${given.setting} is named twice`);
        }
        seen.add(given.setting);
        const item = await resolve(given.setting, scopes, ctx);
        const { def } = item;
        if ("plate" in given) {
          if (def.kind !== "plate")
            throw new KodelError("INVALID_ARGUMENTS", `${item.id} is not a button to a screen`);
        } else if ("stored" in given) {
          if (def.kind !== "stored")
            throw new KodelError("INVALID_ARGUMENTS", `${item.id} is not a credential`);
        } else {
          if (def.kind !== "value") {
            throw new KodelError(
              "INVALID_ARGUMENTS",
              `${item.id} is ${def.kind === "stored" ? 'a credential: propose { setting, stored: "set" } and the person types it in the card' : "a button: propose { setting, plate: true }"}`,
            );
          }
          const checked = settingValueOf(def, given.to);
          if (!checked.ok)
            throw new KodelError("INVALID_ARGUMENTS", `${item.id}: ${checked.problem}`);
          items.push({ item, given: { setting: given.setting, to: checked.value } });
          continue;
        }
        items.push({ item, given });
      }
      // A consent is asked for on its own: accepted among other changes it would not be one.
      const consents = items.filter((i) => i.item.def.section === "usage").length;
      if (consents > 0 && consents < items.length) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          "propose usage data on its own: it is the person's consent, not one line among other settings",
        );
      }
      const current = await readValues(
        ctx,
        items.map((i) => i.item),
      );
      const stored = await readStored(
        ctx,
        items.map((i) => i.item),
      );
      const lines: ProposalLine[] = [];
      const finals = new Map<string, unknown>();
      for (const { item, given } of items) {
        if ("plate" in given) lines.push({ kind: "plate", setting: item.id });
        else if ("stored" in given) {
          lines.push({
            kind: "stored",
            setting: item.id,
            was_stored: stored.get(item.id) === true,
            action: given.stored,
          });
        } else if (item.def.store === "device") {
          lines.push({ kind: "device", setting: item.id, to: given.to });
        } else {
          const from = current.get(item.id);
          finals.set(item.id, given.to);
          // Already so: the same value stored, or the default asked for where none is stored.
          if (sameValue(from, absent(given.to)) || sameValue(effective(item.def, from), given.to))
            continue;
          lines.push({ kind: "value", setting: item.id, from: nullable(from), to: given.to });
        }
      }
      // A value the redaction would change is one that looks like a credential: it is never kept as a setting.
      if (JSON.stringify(redactDeep(lines)) !== JSON.stringify(lines)) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          'a value looks like a credential: propose a credential\'s line ({ setting, stored: "set" }) and the person types it in the card',
        );
      }
      if (lines.length === 0)
        throw new KodelError("NOTHING_TO_CHANGE", "every value is already what you propose");
      const missing = await missingRequired(ctx, finals, scopes);
      if (missing.length > 0) {
        throw new KodelError(
          "SETTINGS_INVALID",
          `this proposal needs ${missing.join(", ")} too: propose it in the same call`,
        );
      }
      return withProposals(deps.base, async () => {
        const all = await listProposals(deps.base);
        const mine = new Set(lines.map((l) => l.setting));
        const replaced: SettingsProposal[] = all.filter(
          (p) =>
            p.decision === undefined &&
            !accepting.has(p.id) &&
            conversationOf(input.by) !== undefined &&
            conversationOf(p.by) === conversationOf(input.by) &&
            // the ids of a project's settings name no project: the same line for another project is another change
            p.scope === input.scope &&
            p.project === input.project &&
            p.lines.some((l) => mine.has(l.setting)),
        );
        const waitingNow = all.filter((p) => p.decision === undefined).length - replaced.length;
        if (input.by.session === undefined) {
          const remote = all.filter(
            (p) => p.decision === undefined && p.by.session === undefined,
          ).length;
          if (remote >= MAX_WAITING_REMOTE_PROPOSALS) {
            throw new KodelError(
              "INVALID_ARGUMENTS",
              `${MAX_WAITING_REMOTE_PROPOSALS} proposals of MCP clients already wait for the person; ask them to decide those first`,
            );
          }
        }
        if (waitingNow >= MAX_WAITING_PROPOSALS) {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `${MAX_WAITING_PROPOSALS} settings proposals already wait for the person; ask them to decide those first`,
          );
        }
        const at = now();
        for (const old of replaced) {
          await writeProposal(deps.base, {
            ...old,
            decision: {
              outcome: "replaced",
              at,
              by: "manager",
              edited: [],
              dropped: [],
              applied: [],
            },
          });
        }
        const proposal: SettingsProposal = {
          v: 1,
          id: `sp_${randomBytes(6).toString("hex")}`,
          scope: input.scope,
          ...(input.project === undefined ? {} : { project: input.project }),
          title,
          summary,
          lines,
          by: {
            role: "manager",
            ...(input.by.session === undefined ? {} : { session: input.by.session }),
            ...(input.by.conversation === undefined ? {} : { conversation: input.by.conversation }),
            ...(input.by.access === undefined ? {} : { access: input.by.access }),
          },
          proposed_at: at,
        };
        try {
          await writeProposal(deps.base, proposal);
        } catch (error) {
          if (error instanceof KodelError && error.code === "SECRET_IN_RECORD") {
            throw new KodelError(
              "INVALID_ARGUMENTS",
              'a value looks like a credential: propose a credential\'s line ({ setting, stored: "set" }) and the person types it in the card',
            );
          }
          throw error;
        }
        await pruneProposals(deps.base, at).catch(() => undefined);
        return { proposal, replaced: replaced.map((p) => p.id) };
      });
    },

    async proposal(id) {
      const proposal = await readProposal(deps.base, id).catch(() => undefined);
      return proposal === undefined ? undefined : viewOf(proposal);
    },

    async proposals() {
      const all = await listProposals(deps.base);
      return Promise.all(all.filter((p) => p.decision === undefined).map(viewOf));
    },

    async record(id) {
      return readProposal(deps.base, id).catch(() => undefined);
    },

    async accept(id, input) {
      if (accepting.has(id)) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the settings proposal ${id} is being accepted already`,
        );
      }
      accepting.add(id);
      try {
        return await acceptOne(id, input);
      } finally {
        accepting.delete(id);
      }
    },

    async discard(id, by) {
      if (accepting.has(id)) {
        throw new KodelError("INVALID_ARGUMENTS", `the settings proposal ${id} is being accepted`);
      }
      const proposal = await waiting(id);
      const next: SettingsProposal = {
        ...proposal,
        decision: { outcome: "discarded", at: now(), by, edited: [], dropped: [], applied: [] },
      };
      await withProposals(deps.base, () => writeProposal(deps.base, next));
      return next;
    },
    async change(input) {
      const ctx = await contextOf(input.scope, input.project);
      const scopes: SettingScope[] = input.scope === "project" ? ["project"] : ["node"];
      const changes: { item: Resolved; from: unknown; to: unknown }[] = [];
      for (const given of input.values ?? []) {
        const item = await resolve(given.setting, scopes, ctx);
        if (item.def.kind !== "value" || item.def.store === "device") {
          throw new KodelError("INVALID_ARGUMENTS", `${item.id} is not a value of the node`);
        }
        changes.push({ item, from: absent(given.from), to: given.to });
      }
      const stored: { item: Resolved; action: "set" | "remove"; value?: string }[] = [];
      for (const given of input.credentials ?? []) {
        const item = await resolve(given.setting, scopes, ctx);
        if (item.def.kind !== "stored")
          throw new KodelError("INVALID_ARGUMENTS", `${item.id} is not a credential`);
        stored.push({
          item,
          action: given.action,
          ...(given.value === undefined ? {} : { value: given.value }),
        });
      }
      if (changes.length + stored.length === 0)
        throw new KodelError("NOTHING_TO_CHANGE", "nothing to change");
      const moving = changes.find((c) => c.item.id === "project.pipelines.store");
      const before =
        input.follow?.bring_pipelines === true && moving !== undefined && ctx.project !== undefined
          ? await pipelinePlace(ctx.project.home.root, { home: ctx.project.home })
          : undefined;
      const applied = await apply(ctx, input.scope, changes, stored, {
        by: input.by,
        ...(input.via === undefined ? {} : { via: input.via }),
      });
      const to = moving?.to;
      if (before !== undefined && (to === "home" || to === "project") && to !== before.store) {
        await bringPipelines(
          before.store === "home" ? before.homeDir : before.projectDir,
          to === "home" ? before.homeDir : before.projectDir,
        );
      }
      return applied;
    },

    interrupted: (where) => readPending(deps.base, where),
  };
}
