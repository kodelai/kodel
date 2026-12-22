/**
 * The places of plugins in a run's window (TASK-RDET part 3): which entries of `step_cards`, `run_sections` and
 * `panels` a run shows, and the data a page gets (`ViewData`). Pure: the node gathers the run and the manifests.
 *
 * - A step's card shows the entries of the plugin that owns the step's kind (`<plugin>.<step>`), filtered by
 *   `when.step_kinds` and `when.facts` (the facts of that plugin only). Sections of a plugin on a step it does not own
 *   are a project's choice (later); the built-in `agent` step has no owner and shows none today.
 * - A run's side panel shows the `run_sections` of the plugins whose kinds the run uses, or of any plugin the run
 *   has when the entry names no `when`.
 * - `panels` are opened by a link (`kodel://plugins/<id>/panels/<name>`), never listed.
 */
import type { PluginManifest } from "./manifest";
import type { PlaceKind, PluginPlace } from "./manifest-v2";
import type { LinkRule } from "./patterns";

/** One entry of a place a run shows. */
export interface RunPlaceView {
  plugin: string;
  /** The plugin's own name for people, shown beside every frame (it is the plugin's, never Kodel's). */
  plugin_title: string;
  place: PlaceKind;
  name: string;
  /** The caption: the entry's title, else the plugin's. */
  title: string;
  /** The step of a step card. */
  step?: string;
  /** A page of the plugin (a frame) written for this kit; or a component of Kodel. */
  page?: { kit: number };
  builtin?: string;
}

/** The step of a run, as the places read it. */
export interface PlaceStep {
  slug: string;
  kind: string;
}

const titleOf = (m: PluginManifest) => m.title ?? m.id;

const owns = (m: PluginManifest, kind: string) => kind.startsWith(`${m.id}.`);

function view(m: PluginManifest, place: PlaceKind, e: PluginPlace, step?: string): RunPlaceView {
  return {
    plugin: m.id,
    plugin_title: titleOf(m),
    place,
    name: e.name,
    title: e.title ?? titleOf(m),
    ...(step === undefined ? {} : { step }),
    ...(e.html !== undefined ? { page: { kit: e.kit ?? 1 } } : {}),
    ...(e.builtin !== undefined ? { builtin: e.builtin } : {}),
  };
}

/**
 * The places a run shows: the step cards of each step (owner's entries, in the manifest's order) and the run's
 * sections, plugins by id. `facts` are each plugin's facts of a step, by step and plugin.
 */
export function runPlaces(
  manifests: readonly PluginManifest[],
  steps: readonly PlaceStep[],
  facts: (step: string, plugin: string) => Readonly<Record<string, unknown>> = () => ({}),
): RunPlaceView[] {
  const out: RunPlaceView[] = [];
  const sorted = [...manifests].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const kinds = steps.map((s) => s.kind);
  for (const step of steps) {
    const owner = sorted.find((m) => owns(m, step.kind));
    if (owner === undefined) continue;
    for (const e of owner.step_cards ?? []) {
      if (e.disabled !== undefined) continue;
      if (e.when?.step_kinds !== undefined && !e.when.step_kinds.includes(step.kind)) continue;
      const have = facts(step.slug, owner.id);
      if (e.when?.facts !== undefined && !e.when.facts.some((k) => have[k] !== undefined)) continue;
      out.push(view(owner, "step_cards", e, step.slug));
    }
  }
  for (const m of sorted) {
    for (const e of m.run_sections ?? []) {
      if (e.disabled !== undefined) continue;
      const wanted = e.when?.step_kinds;
      const used =
        wanted === undefined
          ? kinds.some((k) => owns(m, k))
          : wanted.some((k) => kinds.includes(k));
      if (used) out.push(view(m, "run_sections", e));
    }
  }
  return out;
}

/** The entry a place's address names, of a plugin's manifest. */
export function placeOf(
  m: PluginManifest,
  place: string,
  name: string,
): (PluginPlace & { place: PlaceKind }) | undefined {
  if (place !== "step_cards" && place !== "run_sections" && place !== "panels") return undefined;
  const e = (m[place] ?? []).find((x) => x.name === name);
  return e === undefined || e.disabled !== undefined ? undefined : { ...e, place };
}

/** A page's document as the window gets it (never by address: the frame host writes it). */
export interface PlacePage {
  html: string;
  /** Where the page's `openLink` may lead: the plugin's `permissions.links` as granted, with the values they name. */
  links: LinkRule[];
  link_options: Record<string, string>;
  kit: number;
  /** The plugin's version the page is of (a run may be older than it). */
  version: string;
  title: string;
  plugin_title: string;
}

/**
 * What a page gets (`app.onData`): the run, the step, this plugin's facts and the latest of its step, after
 * redaction; at most `VIEW_DATA_MAX_BYTES`, `visit` cut first, then `tools`.
 */
export interface ViewData {
  plugin: { id: string; version: string };
  run: {
    id: string;
    status: string;
    repos: { name: string; branch?: string; base?: string; head?: string }[];
  };
  step?: {
    slug: string;
    kind: string;
    status?: string;
    attempt?: number;
    settings?: Record<string, unknown>;
  };
  facts: Record<string, unknown>;
  /** The last attempts of the step's visit: their verdicts (part 4 fills them). */
  visit: unknown[];
  /** The plugin's options, without its secrets. */
  options: Record<string, unknown>;
  /** The latest answers of the plugin's tools on the step (part 4). */
  tools: unknown[];
  /**
   * What the plugin's `refresh` said of the step now (part 7): kept in the node's memory only, never journaled; the
   * window marks it live. `facts` are the journal's; these go over them where the page wants them.
   */
  live?: { facts: Record<string, unknown>; at: string };
}

export const VIEW_DATA_MAX_BYTES = 512 * 1024;

/** Cut a page's data to its limit: the visit first, then the tools; what is left must fit or the facts go too. */
export function boundViewData(d: ViewData): ViewData {
  const size = (x: ViewData) => new TextEncoder().encode(JSON.stringify(x)).length;
  if (size(d) <= VIEW_DATA_MAX_BYTES) return d;
  let cut: ViewData = { ...d, visit: [] };
  if (size(cut) <= VIEW_DATA_MAX_BYTES) return cut;
  cut = { ...cut, tools: [] };
  if (size(cut) <= VIEW_DATA_MAX_BYTES) return cut;
  return { ...cut, facts: {} };
}

/** A page's call of a tool (`app.callTool`). */
export interface PlaceCallBody {
  tool: string;
  args: Record<string, unknown>;
  /** The frame that calls: the lane limits each frame on its own. */
  frame: string;
  step?: string;
}

/** What a page's call gets: the tool's data, or its failure. */
export type ViewCallAnswer = { data: unknown } | { code: string; message: string };
