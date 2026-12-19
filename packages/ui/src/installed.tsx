/** @jsxImportSource preact */
/**
 * The plugins installed on the node, one record each (TASK-Y5R7, task 6): the row of a plugin in a project's settings
 * (Plugins), where its parts (Tasks, Tools, Steps, Code) are turned on and off there, and the Installed list of the
 * Plugins window. A part turns on only as its settings were shown: the node refuses one whose settings changed since.
 * A plugin not trusted turns nothing on; its trust is read and given in the node's settings (Plugins).
 */
import type { InstalledPluginView, PluginPartName } from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  installedBadge,
  installedSource,
  mayTurnOn,
  ownSettingsText,
  type PartCell,
  projectRowOf,
} from "./installed-model";
import { CONNECTORS_CHANGED_EVENT } from "./plugin-screen-model";
import { summaryLines } from "./plugins-model";
import { nodeSettingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tells the screens that show a plugin's parts that they changed (Task sources, Connectors, the panel). */
export const INSTALLED_CHANGED_EVENT = "kodel:installed-changed";

export function changed(plugin: string) {
  window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin } }));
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
      api.enableInstalled(v.plugin, props.project, { parts, shown_config: row.config }),
    );
  const toggle = (cell: PartCell) => {
    if (cell.state === "on")
      void run(() => api.disableInstalled(v.plugin, props.project, [cell.part]));
    else if (row.ownNetwork) setAsk([cell.part]);
    else turnOn([cell.part]);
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
        {row.cells.map((cell) => (
          <label class={`ip-part is-${cell.state}`} key={cell.part} title={cell.reason}>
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
      {may && row.cells.some((c) => c.state === "off") ? (
        <div class="ip-why">
          {row.cells
            .filter((c) => c.state === "off")
            .map((c) => (
              <span key={c.part}>
                {c.label}: {c.reason ?? "off"}{" "}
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

/** The Installed list of the Plugins window: every record of the node, its state, and its projects to open. */
export function InstalledList() {
  const api = useClient();
  const [list, setList] = useState<InstalledPluginView[] | null | undefined>(undefined);
  const load = () =>
    api
      .installedPlugins()
      .then(setList, (e) => setList(e instanceof ApiError && e.status === 404 ? null : []));
  useEffect(() => {
    void load();
    const onChanged = () => void load();
    window.addEventListener(INSTALLED_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(INSTALLED_CHANGED_EVENT, onChanged);
  }, []);
  if (list === null || list === undefined || list.length === 0) return null;
  return (
    <section class="pd-installed" id="pd-installed">
      <h2 class="pd-h">Installed</h2>
      {list.map((v) => {
        const badge = installedBadge(v);
        return (
          <article class="ws-cn-card" key={v.plugin} data-installed={v.plugin}>
            <div class="ws-cn-row">
              <div class="ws-cn-name">
                <b>{v.title ?? v.plugin}</b>
                {v.version ? <span class="ws-cn-id">{v.version}</span> : null}
              </div>
              <span class={`ws-cn-badge t-${badge.tone}`}>
                <span class={`ws-dot d-${badge.tone}`} />
                {badge.text}
              </span>
              <div class="ws-cn-acts">
                <a
                  class="ws-btn"
                  href={nodeSettingsHash("plugins")}
                  onClick={() => focusPlugin(v.plugin)}
                >
                  Settings
                </a>
              </div>
            </div>
            <div class="ws-cn-reach" title={v.from}>
              {installedSource(v)}
            </div>
          </article>
        );
      })}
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
