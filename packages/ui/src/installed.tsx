/** @jsxImportSource preact */
/**
 * The plugins installed on the node, one record each (TASK-Y5R7, tasks 5 and 6): the Installed tab of the Plugins
 * window, grouped by where each comes from, and a plugin's panel beside it: its update, its trust, what it may do, its
 * projects (the Projects section, where its parts are turned on and off project by project, and where they show), its
 * versions, and its removal. A part turns on only as its settings were shown: the node refuses one whose settings
 * changed since. An update is the person's: the node finds it in the background and never puts it in place itself.
 */
import type { InstalledPluginView, PluginPartName } from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { CATALOG_CHANGED_EVENT, CatalogIcon } from "./catalog";
import { iconLetter, versionDate } from "./catalog-model";
import { useClient } from "./context";
import {
  groupLabel,
  groupOf,
  type InstalledAction,
  installedGroups,
  installedSource,
  installedState,
  mayTurnOn,
  ownSettingsText,
  type PartCell,
  type ProjectRow,
  projectRows,
  rowLine,
  sourceText,
  titleOf,
  updateButton,
  updateModel,
  usedIn,
  versionsNewestFirst,
} from "./installed-model";
import { Markdown } from "./md";
import { Picker } from "./picker";
import { openPluginWindow } from "./plugin-screen";
import { CONNECTORS_CHANGED_EVENT } from "./plugin-screen-model";
import { summaryLines } from "./plugins-model";
import { pluginsHash, settingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tells the screens that show a plugin's parts that they changed (Task sources, Connectors, the panel). */
export const INSTALLED_CHANGED_EVENT = "kodel:installed-changed";

function changed(plugin: string) {
  window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin } }));
  // Browse says Installed, or Update, from the same record.
  window.dispatchEvent(new CustomEvent(CATALOG_CHANGED_EVENT));
}

/** A plugin of Installed opens in the view panel, by where it was clicked. */
export const INSTALLED_WINDOW_EVENT = "kodel:installed-window";
export interface InstalledWindowDetail {
  plugin: string;
  /** What the panel scrolls to: its update, its trust, its projects. */
  focus?: InstalledAction["kind"];
}
export function openInstalledWindow(plugin: string, focus?: InstalledAction["kind"]) {
  window.dispatchEvent(
    new CustomEvent<InstalledWindowDetail>(INSTALLED_WINDOW_EVENT, {
      detail: { plugin, ...(focus === undefined ? {} : { focus }) },
    }),
  );
  if (focus !== undefined) {
    // The panel draws after the event: the section is looked for a moment later.
    setTimeout(() => {
      document.getElementById(FOCUS_IDS[focus])?.scrollIntoView({ block: "start" });
    }, 250);
  }
}
const FOCUS_IDS: Record<InstalledAction["kind"], string> = {
  update: "ip-update",
  trust: "ip-trust",
  projects: "pp-projects",
};

/** Reads one record; undefined while reading, `null` when the node has none (or no such routes). */
function useInstalled(plugin: string) {
  const api = useClient();
  const [view, setView] = useState<InstalledPluginView | null | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const load = () =>
    api.installedPlugin(plugin).then(
      (v) => {
        setView(v);
        setError(undefined);
      },
      (e) => {
        if (e instanceof ApiError && e.status === 404) setView(null);
        else setError(messageOf(e));
      },
    );
  useEffect(() => {
    setView(undefined);
    void load();
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ plugin: string }>).detail?.plugin === plugin) void load();
    };
    window.addEventListener(INSTALLED_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(INSTALLED_CHANGED_EVENT, onChanged);
  }, [plugin]);
  return { view, setView, error, setError, load };
}

/**
 * The Projects section of a plugin's panel: one row per project of the node, a box per part its manifest has. With
 * `focus`, that project's row comes first. Nothing when the node keeps no record of the plugin.
 */
export function InstalledProjects(props: { plugin: string; focus?: string }) {
  const api = useClient();
  const { view, setView, error, setError } = useInstalled(props.plugin);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<{ row: ProjectRow; parts: PluginPartName[] } | undefined>(
    undefined,
  );
  if (view === null) return null;
  if (view === undefined)
    return (
      <section class="pp-sec" id="pp-projects">
        <h3>Projects</h3>
        <p class="ws-faint">{error ?? "Reading…"}</p>
      </section>
    );
  const run = async (work: () => Promise<InstalledPluginView>) => {
    setBusy(true);
    setError(undefined);
    try {
      setView(await work());
      changed(props.plugin);
      window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const turnOn = (row: ProjectRow, parts: PluginPartName[]) => {
    if (row.id === undefined) return;
    const id = row.id;
    void run(() => api.enableInstalled(view.plugin, id, { parts, shown_config: row.config }));
  };
  const toggle = (row: ProjectRow, cell: PartCell) => {
    if (row.id === undefined) return;
    const id = row.id;
    if (cell.state === "on") {
      void run(() => api.disableInstalled(view.plugin, id, [cell.part]));
    } else if (row.ownNetwork) setAsk({ row, parts: [cell.part] });
    else turnOn(row, [cell.part]);
  };
  const rows = projectRows(view);
  const ordered =
    props.focus === undefined
      ? rows
      : [...rows.filter((r) => r.id === props.focus), ...rows.filter((r) => r.id !== props.focus)];
  const may = mayTurnOn(view);
  return (
    <section class="pp-sec" id="pp-projects">
      <h3>Projects</h3>
      {may ? null : (
        <p class="pp-lead" id="pp-projects-trust-first">
          Trust it first: nothing of it runs until then.
        </p>
      )}
      {ordered.length === 0 ? (
        <p class="ws-faint">The node has no project yet.</p>
      ) : (
        <div class="ip-rows" id="pp-projects-rows">
          {ordered.map((row) => (
            <div
              class={`ip-row${row.id === props.focus ? " is-here" : ""}`}
              key={row.key}
              data-project={row.id ?? row.key}
            >
              <span class="ip-name" title={row.key}>
                {row.name}
              </span>
              <span class="ip-parts">
                {row.cells.map((cell) => (
                  <label class={`ip-part is-${cell.state}`} key={cell.part} title={cell.reason}>
                    <input
                      type="checkbox"
                      data-part={cell.part}
                      checked={cell.state === "on"}
                      disabled={busy || row.id === undefined || (!may && cell.state !== "on")}
                      onChange={() => toggle(row, cell)}
                    />
                    {cell.label}
                  </label>
                ))}
              </span>
              <span class="ip-word" data-word={row.word}>
                {row.word}
              </span>
              {row.id !== undefined && row.cells.some((c) => c.state === "on") ? (
                <div class="ip-where" data-where={row.id}>
                  {whereLinks(row).map(([text, href]) => (
                    <a key={href} href={href} class="pp-link">
                      {text}
                    </a>
                  ))}
                </div>
              ) : null}
              {row.cells.some((c) => c.state === "off") ? (
                <div class="ip-why">
                  {row.cells
                    .filter((c) => c.state === "off")
                    .map((c) => (
                      <span key={c.part}>
                        {c.label}: {c.reason ?? "off"}{" "}
                        {may && row.id !== undefined ? (
                          <button
                            type="button"
                            class="pp-link"
                            disabled={busy}
                            onClick={() => toggle(row, c)}
                          >
                            Turn on
                          </button>
                        ) : null}
                      </span>
                    ))}
                </div>
              ) : null}
              {row.id === undefined ? (
                <div class="ip-why">Not in this node's projects: kodel plugin enable there.</div>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {ask !== undefined ? (
        <section
          class="pp-box"
          id="pp-projects-ask"
          aria-label="Turn on with this project's settings"
        >
          <h3>Turn on in {ask.row.name}?</h3>
          <p class="pp-lead">{ownSettingsText(ask.row)}</p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn primary"
              id="pp-projects-ask-go"
              disabled={busy}
              onClick={() => {
                const { row, parts } = ask;
                setAsk(undefined);
                turnOn(row, parts);
              }}
            >
              Turn on
            </button>
            <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsk(undefined)}>
              Cancel
            </button>
          </div>
        </section>
      ) : null}
      {error !== undefined ? (
        <p class="ws-bad" id="pp-projects-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** Where a project's parts show: its Task sources, its Connectors, its Pipelines (decision 12 of the plan). */
function whereLinks(row: ProjectRow): [string, string][] {
  if (row.id === undefined) return [];
  const on = new Set(row.cells.filter((c) => c.state === "on").map((c) => c.part));
  const out: [string, string][] = [];
  if (on.has("tasks")) out.push(["Task sources →", settingsHash(row.id, "sources")]);
  if (on.has("tools")) out.push(["Connectors →", settingsHash(row.id, "connectors")]);
  if (on.has("steps")) out.push(["Pipelines →", settingsHash(row.id, "pipelines")]);
  return out;
}

/** A plugin's icon: the catalog's picture, GitHub's mark, or its first letter. */
function InstalledIcon(props: { view: InstalledPluginView; size?: "big" | "small" }) {
  const v = props.view;
  const title = titleOf(v);
  if (v.catalog !== undefined)
    return (
      <CatalogIcon
        name={v.catalog.icon}
        title={title}
        {...(props.size === undefined ? {} : { size: props.size })}
      />
    );
  const cls = `ct-icon ct-letter${props.size === undefined ? "" : ` ${props.size}`}${v.from === "builtin:github" ? " ct-gh" : ""}`;
  return (
    <span class={cls} aria-hidden="true">
      {iconLetter(title)}
    </span>
  );
}

/**
 * The Installed tab of Plugins: every plugin of the node, grouped By Kodel (GitHub, which comes with Kodel, and ours
 * in the catalog), Community and Outside the catalog. A row says its state in a word and offers the one action that
 * moves it on; a click opens its panel.
 */
export function InstalledTab(props: { selected?: string }) {
  const api = useClient();
  const [list, setList] = useState<InstalledPluginView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState<string | undefined>(props.selected);
  useEffect(() => {
    const load = () =>
      api.installedPlugins().then(
        (l) => {
          setList(l);
          setError(undefined);
        },
        (e) => {
          if (e instanceof ApiError && e.status === 404) setList([]);
          else setError(messageOf(e));
        },
      );
    void load();
    window.addEventListener(INSTALLED_CHANGED_EVENT, load);
    return () => window.removeEventListener(INSTALLED_CHANGED_EVENT, load);
  }, []);
  const show = (id: string, focus?: InstalledAction["kind"]) => {
    setOpen(id);
    openInstalledWindow(id, focus);
  };
  if (error !== undefined && list === undefined) return <p class="ws-bad ws-cn-error">{error}</p>;
  if (list === undefined) return <p class="ws-faint">Reading…</p>;
  const groups = installedGroups(list);
  const onlyKodel = list.every((v) => v.from.startsWith("builtin:"));
  return (
    <div class="ip-list" id="ip-list">
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      {onlyKodel ? (
        <div class="ct-empty ip-empty" id="ip-empty">
          <p>
            {list.length === 0
              ? "No plugin is installed on this node."
              : "Only what comes with Kodel."}{" "}
            Plugins add tools for agents, task trackers and checks.
          </p>
          <a class="ws-btn primary" href={pluginsHash("browse")}>
            Browse plugins
          </a>
        </div>
      ) : null}
      {groups.map((g) => (
        <section key={g.key} class="ip-group" data-group={g.key}>
          <h2 class="pl-h">{g.label}</h2>
          {g.plugins.map((v) => {
            const st = installedState(v);
            const action = st.action;
            return (
              // biome-ignore lint/a11y/useSemanticElements: a row holds a button, which a button may not.
              <div
                key={v.plugin}
                class={`ip-item${open === v.plugin ? " sel" : ""}`}
                data-installed={v.plugin}
                role="button"
                tabIndex={0}
                onClick={() => show(v.plugin)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.target === e.currentTarget) show(v.plugin);
                }}
              >
                <InstalledIcon view={v} size="small" />
                <div class="ip-mid">
                  <div class="ip-l1">
                    <b class="ct-title">{titleOf(v)}</b>
                    <span class="ws-faint">
                      {v.version ?? (v.state === "bundled" ? "built in" : "")}
                    </span>
                  </div>
                  <div class="ip-l2" title={v.from}>
                    {rowLine(v)}
                  </div>
                </div>
                <span class={`ip-st t-${st.tone}`} data-state={st.tone}>
                  {st.word}
                </span>
                {action === undefined ? null : (
                  <button
                    type="button"
                    class="ws-btn primary"
                    data-action={action.kind}
                    onClick={(e) => {
                      e.stopPropagation();
                      show(v.plugin, action.kind);
                    }}
                  >
                    {action.label}
                  </button>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/**
 * One installed plugin, all its projects: what the person reads and decides about it on this node. Its settings,
 * secrets and sign-ins are per project: the project picked under the head opens them (the gear), or takes it out.
 */
export function InstalledPluginPanel(props: { id: string }) {
  const api = useClient();
  const { view, error, setError, load } = useInstalled(props.id);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [project, setProject] = useState<string | undefined>(undefined);
  const [ask, setAsk] = useState<"project" | "node" | undefined>(undefined);
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    setDone(undefined);
    setAsk(undefined);
    setRemoved(false);
  }, [props.id]);
  // The question of Remove opens below the details: it is brought into sight.
  useEffect(() => {
    if (ask !== undefined)
      document.getElementById(`ip-ask-${ask}`)?.scrollIntoView({ block: "nearest" });
  }, [ask]);
  if (removed)
    return (
      <div class="ct-pbody" id="ip-panel" data-plugin={props.id}>
        <p class="ct-note ct-done" id="ip-removed">
          {props.id} is removed from this node: nothing of it runs any more.
        </p>
      </div>
    );
  if (view === null)
    return (
      <div class="ct-pbody" id="ip-panel" data-plugin={props.id}>
        <p class="ws-faint">{props.id} is not installed on this node.</p>
      </div>
    );
  if (view === undefined)
    return (
      <div class="ct-pbody" id="ip-panel" data-plugin={props.id}>
        <p class={error === undefined ? "ws-faint" : "ws-bad"}>{error ?? "Reading…"}</p>
      </div>
    );
  const v = view;
  const st = installedState(v);
  const group = groupOf(v);
  const builtin = v.from.startsWith("builtin:");
  const run = async (work: () => Promise<unknown>, after?: string) => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      await work();
      await load();
      changed(v.plugin);
      window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
      if (after !== undefined) setDone(after);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  // The projects it is used in, with an id the window can change; the picked one, else the first.
  const used = v.projects.filter(
    (p) => p.id !== undefined && Object.values(p.parts).some((x) => x?.on === true),
  );
  const here = used.find((p) => p.id === project) ?? used[0];
  const hereName = here === undefined ? undefined : (here.name ?? here.id ?? here.project);
  const rest = usedIn(v).filter((n) => n !== hereName);
  return (
    <div class="ct-pbody" id="ip-panel" data-plugin={v.plugin} data-state={st.tone}>
      <div class="ct-hd">
        <InstalledIcon view={v} size="big" />
        <div class="ct-hnm">
          <h2>{titleOf(v)}</h2>
          <div class="ct-meta">
            <span class={`ct-grp${group === "kodel" ? " kodel" : ""}`}>{groupLabel(group)}</span>
            <span>{v.version ?? (v.state === "bundled" ? "built in" : "")}</span>
            <span class={`ip-st t-${st.tone}`} id="ip-state">
              {st.word}
            </span>
          </div>
        </div>
        {here?.id !== undefined && !builtin ? (
          <div class="ct-act">
            <button
              type="button"
              class="ws-btn ip-gear"
              id="ip-gear"
              title={`Settings, secrets and sign-ins in ${hereName}`}
              aria-label={`Settings in ${hereName}`}
              onClick={() => openPluginWindow(here.id as string, v.plugin)}
            >
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <circle
                  cx="8"
                  cy="8"
                  r="2.2"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.4"
                />
                <path
                  d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"
                  stroke="currentColor"
                  stroke-width="1.4"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
        ) : null}
      </div>
      {used.length > 1 ? (
        <div class="ip-pproj">
          <span>Project</span>
          <Picker
            id="ip-pproj"
            label="Project"
            value={here?.id}
            options={used.map((p) => ({
              value: p.id as string,
              label: p.name ?? (p.id as string),
            }))}
            onChange={setProject}
          />
        </div>
      ) : null}
      {done !== undefined ? (
        <p class="ct-note ct-done" id="ip-done" role="status">
          {done}
        </p>
      ) : null}
      {error !== undefined ? (
        <p class="ws-bad" id="ip-error">
          {error}
        </p>
      ) : null}
      {v.problem !== undefined ? <p class="ct-note ip-wait">{v.problem}</p> : null}
      {v.state === "untrusted" && group === "outside" ? (
        <p class="ct-note ip-wait">
          Added from {installedSource(v)}: nobody but its author has looked at this code. Read what
          it can do and trust it to turn it on.
        </p>
      ) : null}
      <UpdateBlock
        view={v}
        busy={busy}
        onUpdate={(allow) =>
          v.offer?.shown === undefined
            ? undefined
            : run(
                () => api.updateInstalled(v.plugin, v.offer?.shown as never, allow),
                `Updated to ${v.offer.version}.`,
              )
        }
      />
      {v.state === "untrusted" || v.state === "changed" ? (
        <div id="ip-trust">
          <InstalledTrust view={v} onDone={() => void load()} />
        </div>
      ) : null}
      {v.catalog?.description ? <p class="ct-pdesc">{v.catalog.description}</p> : null}
      <section class="ct-sec" id="ip-perms">
        <h3>What it may do</h3>
        {(v.permissions ?? []).length === 0 ? (
          <div class="ct-line">
            <i />
            <span>
              {v.permissions === undefined
                ? "Its trust covers it as a whole"
                : "No network, no secrets, no commands"}
            </span>
          </div>
        ) : (
          (v.permissions ?? []).map((l) => (
            <div key={l.key} class={`ct-line${l.risk === "high" ? " red" : ""}`}>
              <i />
              <span>
                {l.text}
                {l.off ? <span class="ws-faint"> (turned off by you)</span> : null}
              </span>
            </div>
          ))
        )}
      </section>
      <InstalledProjects plugin={v.plugin} />
      {v.catalog !== undefined && v.catalog.versions.length > 0 ? (
        <section class="ct-sec" id="ip-versions">
          <h3>Versions</h3>
          {versionsNewestFirst(v.catalog.versions).map((x) => (
            <div key={x.version} class="ct-ver">
              <b>{x.version}</b>
              <span class="ws-faint">{versionDate(x.published_at)}</span>
              {x.version === v.version ? <span class="ip-st t-done">In use</span> : null}
              {x.version === v.offer?.version && x.version !== v.version ? (
                <span class="ip-st t-run">Update</span>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      <section class="ct-sec" id="ip-details">
        <div class="ct-kv">
          <span>Source</span>
          <span class="ct-code" title={v.from}>
            {sourceText(v)}
          </span>
          <span>Id</span>
          <span class="ct-code">{v.plugin}</span>
          {here?.id !== undefined ? (
            <>
              <span>Remove</span>
              <span>
                <button
                  type="button"
                  class="pp-link"
                  id="ip-remove-project"
                  disabled={busy}
                  onClick={() => setAsk("project")}
                >
                  Remove from {hereName}…
                </button>
              </span>
            </>
          ) : null}
          {builtin ? null : (
            <>
              <span>Node</span>
              <span>
                <button
                  type="button"
                  class="pp-link"
                  id="ip-remove-node"
                  disabled={busy}
                  onClick={() => setAsk("node")}
                >
                  Remove from this node…
                </button>
              </span>
            </>
          )}
        </div>
      </section>
      {ask === "project" && here?.id !== undefined ? (
        <section class="pp-box ip-ask" id="ip-ask-project" aria-label="Remove from the project">
          <h3>
            Remove {titleOf(v)} from {hereName}?
          </h3>
          <p class="pp-lead">
            It stops working in <b>{hereName}</b>.
            {rest.length > 0 ? ` It keeps working in ${rest.join(", ")}.` : ""}
          </p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn danger"
              id="ip-ask-project-go"
              disabled={busy}
              onClick={() => {
                const id = here.id as string;
                setAsk(undefined);
                void run(() => api.disableInstalled(v.plugin, id), `Removed from ${hereName}.`);
              }}
            >
              Remove
            </button>
            <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsk(undefined)}>
              Cancel
            </button>
          </div>
        </section>
      ) : null}
      {ask === "node" ? (
        <section class="pp-box ip-ask" id="ip-ask-node" aria-label="Remove from this node">
          <h3>Remove {titleOf(v)} from this node?</h3>
          <p class="pp-lead">
            {usedIn(v).length > 0 ? `It stops working in ${usedIn(v).join(", ")}. ` : ""}
            Its secrets stay; installing it again finds them.
          </p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn danger"
              id="ip-ask-node-go"
              disabled={busy}
              onClick={async () => {
                setAsk(undefined);
                setBusy(true);
                try {
                  await api.removeInstalled(v.plugin);
                  setRemoved(true);
                  changed(v.plugin);
                  window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
                } catch (e) {
                  setError(messageOf(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Remove
            </button>
            <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsk(undefined)}>
              Cancel
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

/**
 * A newer version the node found: what it adds, each added permission with its own Allow, and What's new from the
 * catalog. The button says what the person allows with it; without Allow an added permission stays off.
 */
function UpdateBlock(props: {
  view: InstalledPluginView;
  busy: boolean;
  onUpdate(allow: string[]): unknown;
}) {
  const api = useClient();
  const u = updateModel(props.view);
  const [allow, setAllow] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<string | undefined>(undefined);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const to = u?.to;
  useEffect(() => {
    setAllow(new Set());
    setNotes(undefined);
    if (to === undefined || props.view.catalog === undefined) return;
    api.catalogText(props.view.plugin, "changelog", to).then(
      (t) => live.current && setNotes(t),
      () => undefined,
    );
  }, [props.view.plugin, to]);
  if (u === undefined) return null;
  if (u.problem !== undefined)
    return (
      <section class="ip-upd" id="ip-update">
        <h3>
          Update {u.from ?? ""} → {u.to}
        </h3>
        <p class="ws-bad">{u.problem}</p>
      </section>
    );
  const names = u.added.map((l) => l.need ?? l.text);
  return (
    <section class="ip-upd" id="ip-update" aria-label="Update">
      <h3>
        Update {u.from ?? ""} → {u.to}
      </h3>
      {u.comes.map((l) => (
        <div key={l.key} class="ip-new" data-key={l.key}>
          <span class="ip-new-t">
            <b>New:</b> {l.text}
          </span>
        </div>
      ))}
      {u.added.length === 0 ? (
        u.comes.length === 0 ? (
          <p class="ip-sub">It asks for nothing more than the version in use.</p>
        ) : null
      ) : (
        u.added.map((l) => (
          <div key={l.key} class={`ip-new${l.risk === "high" ? " red" : ""}`} data-key={l.key}>
            <span class="ip-new-t">
              <b>New permission:</b> {l.text}
              {l.need === undefined ? null : <span class="ip-sub"> · Needed by: {l.need}</span>}
            </span>
            <label class="ct-check">
              <input
                type="checkbox"
                checked={allow.has(l.key)}
                disabled={props.busy}
                onChange={(e) => {
                  const next = new Set(allow);
                  if ((e.target as HTMLInputElement).checked) next.add(l.key);
                  else next.delete(l.key);
                  setAllow(next);
                }}
              />{" "}
              Allow
            </label>
          </div>
        ))
      )}
      {notes === undefined ? null : (
        <div class="ip-cl">
          <b>What's new in {u.to}</b>
          <div class="ct-md">
            <Markdown text={notes} />
          </div>
        </div>
      )}
      <p class="ip-sub">
        {u.added.length === 0 || allow.size === u.added.length
          ? `Updating is your trust in ${u.to}${u.added.length === 0 ? "" : ", with what it adds"}.`
          : `It updates, and what is not allowed stays off: ${names.filter((_, i) => !allow.has(u.added[i]?.key ?? "")).join(", ")}.`}
      </p>
      <div class="pp-actrow">
        <button
          type="button"
          class="ws-btn primary"
          id="ip-update-go"
          disabled={props.busy}
          onClick={() => props.onUpdate([...allow])}
        >
          {props.busy ? "Checking…" : updateButton(u, allow.size)}
        </button>
      </div>
    </section>
  );
}

/** What a person reads before trusting an installed plugin, and the trust of what was shown. */
function InstalledTrust(props: { view: InstalledPluginView; onDone(): void }) {
  const api = useClient();
  const v = props.view;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  if (v.summary === undefined || v.shown === undefined) return null;
  const shown = v.shown;
  return (
    <section class="pp-box" id={`pd-trust-${v.plugin}`} aria-label="Review and trust">
      <h3>
        Trust {v.title ?? v.plugin} {v.version}?
      </h3>
      <dl class="pp-dl">
        {summaryLines(v.summary).map(([k, x]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{x}</dd>
          </div>
        ))}
      </dl>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        <button
          type="button"
          class="ws-btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              await api.trustInstalled(v.plugin, shown);
              changed(v.plugin);
              props.onDone();
            } catch (e) {
              setError(messageOf(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          Trust
        </button>
      </div>
    </section>
  );
}
