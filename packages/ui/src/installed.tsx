/** @jsxImportSource preact */
/**
 * The plugins installed on the node, one record each (TASK-Y5R7, task 6): the Projects section of a plugin's panel,
 * where its parts (Tasks, Tools, Steps, Code) are turned on and off project by project, and the Installed list of the
 * Plugins window. A part turns on only as its settings were shown: the node refuses one whose settings changed since.
 * A plugin not trusted turns nothing on; its trust is read and given here too.
 */
import type { InstalledPluginView, PluginPartName } from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  installedBadge,
  installedSource,
  mayTurnOn,
  ownSettingsText,
  type PartCell,
  type ProjectRow,
  projectRows,
} from "./installed-model";
import { CONNECTORS_CHANGED_EVENT } from "./plugin-screen-model";
import { summaryLines } from "./plugins-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tells the screens that show a plugin's parts that they changed (Task sources, Connectors, the panel). */
export const INSTALLED_CHANGED_EVENT = "kodel:installed-changed";

function changed(plugin: string) {
  window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin } }));
}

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

/** The Installed list of the Plugins window: every record of the node, its state, and its projects to open. */
export function InstalledList() {
  const api = useClient();
  const [list, setList] = useState<InstalledPluginView[] | null | undefined>(undefined);
  const [open, setOpen] = useState<string | undefined>(undefined);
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
                <button
                  type="button"
                  class="ws-btn"
                  aria-expanded={open === v.plugin}
                  onClick={() => setOpen(open === v.plugin ? undefined : v.plugin)}
                >
                  {open === v.plugin ? "Less" : "Projects"}
                </button>
              </div>
            </div>
            <div class="ws-cn-reach" title={v.from}>
              {installedSource(v)}
            </div>
            {open === v.plugin ? (
              <>
                {v.state === "untrusted" || v.state === "changed" ? (
                  <InstalledTrust view={v} onDone={() => void load()} />
                ) : null}
                <InstalledProjects plugin={v.plugin} />
              </>
            ) : null}
          </article>
        );
      })}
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
