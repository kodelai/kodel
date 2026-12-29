/** @jsxImportSource preact */
/**
 * The plugins installed on the node, one record each (TASK-Y5R7, tasks 5 and 6): the Installed tab of the Plugins
 * window, grouped by where each comes from, a plugin's panel beside it (its update, what it is and may do, where it
 * works, its versions, its removal), and the row of a plugin in a project's settings (Plugins), where its parts (Tasks,
 * Tools, Steps, Code) are turned on and off there. A part turns on only as its settings were shown: the node refuses
 * one whose settings changed since. A plugin not trusted turns nothing on; its trust is read and given in the node's
 * settings (Plugins). An update is the person's: the node finds it in the background and never puts it in place itself.
 */
import type {
  InstalledPluginView,
  PluginPartName,
  SidecarJobView,
  SidecarSetupView,
} from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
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
  isBundledGithub,
  mayTurnOn,
  ownSettingsText,
  type PartCell,
  type ProjectRow,
  projectMenu,
  projectRowOf,
  projectRows,
  rowLine,
  saysWhy,
  sourceText,
  titleOf,
  updateButton,
  updateModel,
  usedIn,
  versionsNewestFirst,
} from "./installed-model";
import { Markdown } from "./md";
import { Picker } from "./picker";
import {
  Description,
  openNodePluginSettings,
  openProjectPluginSettings,
  Permissions,
} from "./plugin-screen";
import { CONNECTORS_CHANGED_EVENT } from "./plugin-screen-model";
import { summaryLines } from "./plugins-model";
import { pluginsHash, settingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tells the screens that show a plugin's parts that they changed (Task sources, Connectors, the panel). */
export const INSTALLED_CHANGED_EVENT = "kodel:installed-changed";

export function changed(plugin: string) {
  window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin } }));
  // Browse says Installed, or Update, from the same record.
  window.dispatchEvent(new CustomEvent(CATALOG_CHANGED_EVENT));
}
/** Sent when the card asks a settings screen to open at a plugin: one already showing takes it at once. */
export const PLUGIN_FOCUS_EVENT = "kodel:plugin-focus";

/** A plugin to open a settings screen at, and the project the person came from. */
export interface PluginFocus {
  plugin: string;
  project?: string;
}

/** How long a screen that opens after the click still takes the focus: the hash change that opens it is quick. */
const FOCUS_MS = 3000;
let pending: { focus: PluginFocus; until: number } | undefined;

/** Asks the settings screen the card opens next to open at this plugin. Kept in the page: nothing is stored. */
export function focusPlugin(plugin: string, project?: string) {
  pending = {
    focus: { plugin, ...(project === undefined ? {} : { project }) },
    until: Date.now() + FOCUS_MS,
  };
  setTimeout(() => window.dispatchEvent(new CustomEvent(PLUGIN_FOCUS_EVENT)), 0);
}

/** The plugin a settings screen opens at, if the card asked for one a moment ago. */
export function takeFocus(): PluginFocus | undefined {
  if (pending === undefined || pending.until < Date.now()) return undefined;
  return pending.focus;
}

/**
 * One plugin in one project's settings (Plugins): a box per part its manifest has, the reason of a part that is off,
 * and Turn on. A part whose settings here pin hosts other than the node's asks first. A plugin not trusted turns
 * nothing on: the row says where it is trusted.
 */
export function PartsRow(props: {
  view: InstalledPluginView;
  project: string;
  onView(view: InstalledPluginView): void;
  focus?: boolean;
  title?: ComponentChildren;
  trustLink?: ComponentChildren;
}) {
  const api = useClient();
  const v = props.view;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [ask, setAsk] = useState<PluginPartName[] | undefined>(undefined);
  const row = projectRowOf(v, props.project);
  if (row === undefined) return null;
  const run = async (work: () => Promise<InstalledPluginView>) => {
    setBusy(true);
    setError(undefined);
    try {
      props.onView(await work());
      changed(v.plugin);
      window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const turnOn = (parts: PluginPartName[]) =>
    void run(() =>
      api.enableInstalled(v.plugin, props.project, {
        parts,
        shown_config: row.config,
        // GitHub's one box is all of it: a list of some of its tools goes.
        ...(isBundledGithub(v) ? { allow: [] } : {}),
      }),
    );
  const toggle = (cell: PartCell) => {
    if (cell.state === "on")
      void run(() => api.disableInstalled(v.plugin, props.project, cell.parts));
    else if (row.ownNetwork) setAsk(cell.parts);
    else turnOn(cell.parts);
  };
  const may = mayTurnOn(v);
  return (
    <div
      class={`ip-row${props.focus === true ? " is-here" : ""}`}
      data-plugin={v.plugin}
      data-project={props.project}
    >
      <span class="ip-name">{props.title ?? v.title ?? v.plugin}</span>
      <span class="ip-parts">
        {row.cells
          .filter((cell) => cell.elsewhere !== true)
          .map((cell) => (
            <label
              class={`ip-part${saysWhy(cell) ? " is-why" : ""}`}
              key={cell.part}
              title={cell.reason}
            >
              <input
                type="checkbox"
                data-part={cell.part}
                checked={cell.state === "on"}
                disabled={busy || (!may && cell.state !== "on")}
                onChange={() => toggle(cell)}
              />
              {cell.label}
            </label>
          ))}
      </span>
      <span class="ip-word" data-word={row.word}>
        {row.word}
      </span>
      {!may ? <div class="ip-why">Not trusted: nothing of it runs. {props.trustLink}</div> : null}
      {may && row.cells.some(saysWhy) ? (
        <div class="ip-why">
          {row.cells.filter(saysWhy).map((c) => (
            <span key={c.part}>
              {c.label}: {c.reason ?? (c.state === "partly" ? "partly on" : "off")}{" "}
              <button type="button" class="pp-link" disabled={busy} onClick={() => toggle(c)}>
                Turn on
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {ask !== undefined ? (
        <section
          class="pp-box"
          id="pp-projects-ask"
          aria-label="Turn on with this project's settings"
        >
          <h3>Turn on in {row.name}?</h3>
          <p class="pp-lead">{ownSettingsText(row)}</p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn primary"
              id="pp-projects-ask-go"
              disabled={busy}
              onClick={() => {
                const parts = ask;
                setAsk(undefined);
                turnOn(parts);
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
    </div>
  );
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
  projects: "ip-where",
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

/** Where a project's parts show: its Task sources, its Connectors, its Pipelines (decision 12 of the plan). */
function whereLinks(row: ProjectRow): [string, string][] {
  if (row.id === undefined) return [];
  const on = new Set(row.cells.filter((c) => c.state === "on").flatMap((c) => c.parts));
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
    // Trust is given in the node's settings, where the plugin's options and secrets are too.
    if (focus === "trust") return openNodePluginSettings(id);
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
 * One installed plugin, all its projects: what the person reads and decides about it on this node. Like the card of a
 * plugin, its head leads to its settings (the node's, and each project's) and removes it; its parts are turned on in
 * a project's settings, its trust in the node's. What is its own here: the update the node found, and its versions.
 */
export function InstalledPluginPanel(props: { id: string }) {
  const api = useClient();
  const { view, error, setError, load } = useInstalled(props.id);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [ask, setAsk] = useState(false);
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    setDone(undefined);
    setAsk(false);
    setRemoved(false);
  }, [props.id]);
  // The question of Remove opens below the head: it is brought into sight.
  useEffect(() => {
    if (ask) document.getElementById("ip-ask-node")?.scrollIntoView({ block: "nearest" });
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
  const menu = projectMenu(v, "");
  const where = projectRows(v).filter(
    (r) => r.id !== undefined && r.cells.some((c) => c.state === "on"),
  );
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
      </div>
      <div class="pp-acts ip-acts" id="pp-acts">
        <button
          type="button"
          class="ws-btn"
          id="pp-node-settings"
          onClick={() => openNodePluginSettings(v.plugin)}
        >
          Settings
        </button>
        {menu.length > 0 ? (
          <Picker
            id="pp-project-settings"
            class="pp-projpick"
            label="Project settings"
            value={undefined}
            placeholder="Project settings"
            options={menu.map((m) => ({
              value: m.id,
              label: m.name,
              ...(m.on === "" ? {} : { note: m.on }),
            }))}
            onChange={(id) => openProjectPluginSettings(id, v.plugin)}
          />
        ) : null}
        {builtin ? null : (
          <button
            type="button"
            class="ws-btn danger solid"
            id="pp-remove"
            disabled={busy}
            onClick={() => setAsk(true)}
          >
            Remove
          </button>
        )}
      </div>
      {ask ? (
        <section class="pp-box ip-ask" id="ip-ask-node" aria-label="Remove from this node">
          <h3>Remove {titleOf(v)} from Kodel?</h3>
          <p class="pp-lead">
            {usedIn(v).length > 0 ? `It stops in ${usedIn(v).join(", ")}. ` : ""}
            Their tasks stay in the tracker, and its secrets stay: installing it again finds them.
          </p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn danger"
              id="ip-ask-node-go"
              disabled={busy}
              onClick={async () => {
                setAsk(false);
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
            <button type="button" class="ws-btn" disabled={busy} onClick={() => setAsk(false)}>
              Cancel
            </button>
          </div>
        </section>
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
      {v.state === "untrusted" || v.state === "changed" ? (
        <p class="ct-note ip-wait" id="ip-trust">
          {v.state === "changed"
            ? "Its code changed since it was trusted: nothing of it runs until it is trusted again."
            : group === "outside"
              ? `Added from ${installedSource(v)}: nobody but its author has looked at this code. Nothing of it runs until it is trusted.`
              : "Nothing of it runs until it is trusted."}{" "}
          <button
            type="button"
            class="pp-link"
            id="ip-trust-go"
            onClick={() => openNodePluginSettings(v.plugin)}
          >
            Review and trust in Settings
          </button>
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
      <SidecarBlock plugin={v.plugin} />
      <Description id={v.plugin} summary={v.summary} />
      <Permissions p={v} />
      <section class="pp-sec" id="ip-where">
        <h3>Where it works</h3>
        {where.length === 0 ? (
          <p class="ws-faint">
            {menu.length === 0
              ? "The node has no project yet."
              : "Not on in any project: pick one in Project settings to turn its parts on there."}
          </p>
        ) : (
          <div class="ip-wlist">
            {where.map((r) => (
              <div class="ip-wrow" key={r.key} data-project={r.id}>
                <button
                  type="button"
                  class="pp-link ip-wname"
                  onClick={() => openProjectPluginSettings(r.id as string, v.plugin)}
                >
                  {r.name}
                </button>
                <span class="ws-faint">
                  {r.cells
                    .filter((c) => c.state === "on")
                    .map((c) => c.label)
                    .join(", ")}
                </span>
                <span class="ip-wlinks">
                  {whereLinks(r).map(([label, href]) => (
                    <a key={href} class="pp-link" href={href}>
                      {label}
                    </a>
                  ))}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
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
        </div>
      </section>
    </div>
  );
}

/**
 * What the plugin's sidecar needs on this machine (a browser): what Download does, shown before it runs (the script,
 * the hosts, the files checked by sha256), then its lines while it runs, and Cancel. Nothing for a plugin with none.
 */
function SidecarBlock(props: { plugin: string }) {
  const api = useClient();
  const [state, setState] = useState<
    { sidecar: SidecarSetupView; job?: SidecarJobView } | null | undefined
  >(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const read = () =>
    api.sidecarSetup(props.plugin).then(
      (r) => live.current && setState(r),
      // a plugin with no sidecar to install shows nothing; a read that fails later keeps what was shown
      () => live.current && setState((was) => (was === undefined ? null : was)),
    );
  useEffect(() => {
    live.current = true;
    setState(undefined);
    void read();
    return () => {
      live.current = false;
    };
  }, [props.plugin]);
  const running = state?.job?.state === "running";
  // While it runs it is read again each second; then once more, so the state says it is there.
  useEffect(() => {
    if (!running) return;
    const every = setInterval(() => void read(), 1_000);
    return () => clearInterval(every);
  }, [running, props.plugin]);
  useEffect(() => {
    if (state?.job?.state === "done") changed(props.plugin);
  }, [state?.job?.state]);
  if (state === undefined || state === null) return null;
  const { sidecar, job } = state;
  const plan = sidecar.plan;
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await read();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const what = plan.kind === "pull" ? `Image ${plan.image}` : plan.label;
  return (
    <section
      class="ip-upd ip-sidecar"
      id="ip-sidecar"
      data-state={running ? "running" : sidecar.installed ? "installed" : "missing"}
    >
      <h3>{sidecar.installed && !running ? "Downloaded" : "Needs a download"}</h3>
      <p class="pp-lead">{what}</p>
      {!sidecar.installed && !running ? (
        <ul class="ip-sidecar-plan">
          {plan.kind === "pull" ? (
            <li>Pulled by its digest into the node's Docker.</li>
          ) : (
            <>
              <li>
                Runs <code>{plan.command.slice(1).join(" ")}</code> in the node's sandbox
              </li>
              <li>From {plan.hosts.join(", ")}</li>
              <li>Keeps it only if its {plan.files} files match their sha256</li>
            </>
          )}
        </ul>
      ) : null}
      {running && job !== undefined ? (
        <pre class="ip-sidecar-log" id="ip-sidecar-log" aria-live="polite">
          {job.lines.slice(-4).join("\n") || "Starting…"}
        </pre>
      ) : null}
      {job?.state === "failed" && !running ? (
        <p class="ws-bad" id="ip-sidecar-failed">
          {job.message ?? "The download failed."}
        </p>
      ) : null}
      {job?.state === "cancelled" && !running && !sidecar.installed ? (
        <p class="ws-faint">Cancelled.</p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        {running ? (
          <button
            type="button"
            class="ws-btn"
            id="ip-sidecar-cancel"
            disabled={busy}
            onClick={() => void act(() => api.cancelSidecarSetup(props.plugin))}
          >
            Cancel
          </button>
        ) : sidecar.installed ? null : (
          <button
            type="button"
            class="ws-btn primary"
            id="ip-sidecar-go"
            disabled={busy}
            onClick={() => void act(() => api.startSidecarSetup(props.plugin, plan))}
          >
            {plan.kind === "pull" ? "Pull" : "Download"}
          </button>
        )}
        {running ? <span class="ws-faint">Downloading…</span> : null}
      </div>
    </section>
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
export function InstalledTrust(props: { view: InstalledPluginView; onDone(): void }) {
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
