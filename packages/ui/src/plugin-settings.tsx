/** @jsxImportSource preact */
/**
 * Where a plugin is set up (TASK-Y5R7): the node's settings have a Plugins section, one card per plugin installed on
 * the node with its trust, its options, its secrets and its sign-ins; a project's settings have a Plugins section, one
 * row per plugin with the parts it has in that project. The plugin's own card (`plugin-screen.tsx`) only describes it
 * and leads here; nothing of it is set on the card.
 */
import type { InstalledPluginView } from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  changed,
  focusPlugin,
  INSTALLED_CHANGED_EVENT,
  InstalledTrust,
  PartsRow,
  PLUGIN_FOCUS_EVENT,
  type PluginFocus,
  takeFocus,
} from "./installed";
import {
  installedBadge,
  installedSource,
  projectRowOf,
  projectRows,
  switchGithub,
} from "./installed-model";
import { openPluginWindow, PluginAuth, PluginNodeSettings } from "./plugin-screen";
import { CONNECTORS_CHANGED_EVENT, GITHUB_CONNECTOR } from "./plugin-screen-model";
import { nodeSettingsHash, pluginsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The node's records of its plugins: undefined while reading, `null` from a node that keeps none. */
function useRecords() {
  const api = useClient();
  const [list, setList] = useState<InstalledPluginView[] | null | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const load = () =>
    api.installedPlugins().then(
      (l) => {
        setList(l);
        setError(undefined);
      },
      (e) => {
        if (e instanceof ApiError && e.status === 404) setList(null);
        else setError(messageOf(e));
      },
    );
  useEffect(() => {
    void load();
    const onChanged = () => void load();
    window.addEventListener(INSTALLED_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(INSTALLED_CHANGED_EVENT, onChanged);
  }, []);
  const put = (v: InstalledPluginView) =>
    setList((l) => (l ? l.map((x) => (x.plugin === v.plugin ? v : x)) : l));
  return { list, error, put, load };
}

/** The project a plugin's secrets and sign-ins are read through: the first where a part of it is on. */
const carrierOf = (v: InstalledPluginView): string | undefined =>
  projectRows(v).find((r) => r.id !== undefined && r.cells.some((c) => c.state === "on"))?.id;

/**
 * The plugin the screen was opened at, and the element to scroll to: read when it opens, and again when the card asks
 * for it while the screen already shows (another project picked, Settings clicked twice).
 */
function useFocus(onFocus?: (f: PluginFocus) => void) {
  const [focus, setFocus] = useState<PluginFocus | undefined>(takeFocus);
  const at = useRef<HTMLElement | null>(null);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onAsked = () => {
      const next = takeFocus();
      if (next === undefined) return;
      setFocus(next);
      setScrolled(false);
      onFocus?.(next);
    };
    window.addEventListener(PLUGIN_FOCUS_EVENT, onAsked);
    return () => window.removeEventListener(PLUGIN_FOCUS_EVENT, onAsked);
  }, []);
  useEffect(() => {
    if (scrolled || at.current === null) return;
    at.current.scrollIntoView({ block: "start" });
    setScrolled(true);
  });
  return { focus, at };
}

/** The node's settings, Plugins: every plugin installed on the node, its trust and its settings. */
export function NodePluginsSection() {
  const api = useClient();
  const { list, error, put, load } = useRecords();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const { focus, at } = useFocus((f) => setOpen((o) => new Set([...o, f.plugin])));
  useEffect(() => {
    if (focus !== undefined) setOpen((o) => new Set([...o, focus.plugin]));
  }, []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };
  const untrust = async (v: InstalledPluginView) => {
    const name = v.title ?? v.plugin;
    if (
      !(
        globalThis.confirm?.(
          `Turn ${name} off? Its code stops at once in every project: runs that use it pause. Trust it again to turn it on.`,
        ) ?? true
      )
    )
      return;
    setBusy(true);
    setFailed(undefined);
    try {
      put(await api.untrustInstalled(v.plugin));
      changed(v.plugin);
    } catch (e) {
      setFailed(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="ws-set-sec ws-cn" id="ws-node-plugins">
      <div class="ws-cn-head">
        <div>
          <h2 class="ws-set-h">Plugins</h2>
          <p class="ws-cn-lead">
            The plugins installed on this node: their trust, options, secrets and sign-ins. Each
            project turns their parts on in its own settings.
          </p>
        </div>
        <div class="ws-cn-acts">
          <a class="ws-btn" href={pluginsHash("browse")}>
            Browse plugins
          </a>
        </div>
      </div>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {failed !== undefined ? <p class="ws-bad">{failed}</p> : null}
      {list === undefined && error === undefined ? <p class="ws-faint">Reading…</p> : null}
      {list === null || list?.length === 0 ? (
        <p class="ws-faint">No plugin is installed on this node.</p>
      ) : null}
      {(list ?? []).map((v) => {
        const badge = installedBadge(v);
        // Read through the project the person came from when it is on there; else the first where it is.
        const from =
          focus?.plugin === v.plugin && focus.project !== undefined
            ? projectRows(v).find(
                (r) => r.id === focus.project && r.cells.some((c) => c.state === "on"),
              )?.id
            : undefined;
        const carrier = from ?? carrierOf(v);
        const card = carrier ?? projectRows(v).find((r) => r.id !== undefined)?.id;
        const builtin = v.from.startsWith("builtin:");
        const isOpen = open.has(v.plugin);
        return (
          <article
            class={`ws-cn-card${v.plugin === focus?.plugin ? " is-here" : ""}`}
            key={v.plugin}
            data-node-plugin={v.plugin}
            ref={(el) => {
              if (v.plugin === focus?.plugin) at.current = el;
            }}
          >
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
                {card !== undefined ? (
                  <button
                    type="button"
                    class="ws-btn quiet"
                    onClick={() => openPluginWindow(card, v.plugin)}
                  >
                    Plugin page
                  </button>
                ) : null}
                <button
                  type="button"
                  class="ws-btn"
                  aria-expanded={isOpen}
                  data-node-plugin-open={v.plugin}
                  onClick={() => toggle(v.plugin)}
                >
                  {isOpen ? "Less" : "Settings"}
                </button>
              </div>
            </div>
            <div class="ws-cn-reach" title={v.from}>
              {installedSource(v)}
            </div>
            {isOpen ? (
              <div class="pn-open">
                {v.state === "untrusted" || v.state === "changed" ? (
                  <InstalledTrust view={v} onDone={() => void load()} />
                ) : null}
                {v.state === "broken" ? (
                  <p class="ws-bad">{v.problem ?? "Kodel cannot read this plugin."}</p>
                ) : (
                  <PluginNodeSettings
                    record={v}
                    carrier={v.state === "trusted" || v.state === "bundled" ? carrier : undefined}
                    onChanged={(n) => {
                      put(n);
                      changed(n.plugin);
                    }}
                  />
                )}
                {v.state === "trusted" && !builtin ? (
                  <div class="pp-actrow">
                    <button
                      type="button"
                      class="ws-btn quiet"
                      disabled={busy}
                      onClick={() => void untrust(v)}
                    >
                      Turn off everywhere
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

/** The GitHub that comes with kodel while the node has no record of it: its row, with its one switch off (G-26). */
function GithubOffer(props: { project: string }) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const turnOn = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await switchGithub(api, props.project, true);
      changed(GITHUB_CONNECTOR);
      window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="ip-row" data-plugin={GITHUB_CONNECTOR} data-project={props.project}>
      <span class="ip-name">
        <button
          type="button"
          class="pp-link ip-open"
          onClick={() => openPluginWindow(props.project, GITHUB_CONNECTOR)}
        >
          GitHub
        </button>
      </span>
      <span class="ip-parts">
        <label class="ip-part">
          <input
            type="checkbox"
            data-part="tools"
            checked={false}
            disabled={busy}
            onChange={() => void turnOn()}
          />
          Pull requests
        </label>
      </span>
      <span class="ip-word" data-word="Off">
        Off
      </span>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </div>
  );
}

/** A project's settings, Plugins: every plugin installed on the node and the parts it has in this project. */
export function ProjectPluginsSection(props: { project: string }) {
  const { list, error, put } = useRecords();
  const { focus, at } = useFocus();
  const { project } = props;
  return (
    <section class="ws-set-sec ws-cn" id="ws-project-plugins">
      <div class="ws-cn-head">
        <div>
          <h2 class="ws-set-h">Plugins</h2>
          <p class="ws-cn-lead">
            What each plugin of the node does in {project}. Its trust and settings are the node's.
          </p>
        </div>
        <div class="ws-cn-acts">
          <a class="ws-btn" href={nodeSettingsHash("plugins")}>
            Node's plugins
          </a>
        </div>
      </div>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {list === undefined && error === undefined ? <p class="ws-faint">Reading…</p> : null}
      {list !== undefined && !(list ?? []).some((v) => v.plugin === GITHUB_CONNECTOR) ? (
        <div class="ip-rows">
          <GithubOffer project={project} />
        </div>
      ) : null}
      {list === null || list?.length === 0 ? (
        <p class="ws-faint">
          No other plugin is installed on this node.{" "}
          <a href={pluginsHash("browse")}>Browse plugins</a>
        </p>
      ) : null}
      <div class="ip-rows" id="pp-projects-rows">
        {(list ?? []).map((v) => (
          <div
            key={`${project}:${v.plugin}`}
            ref={(el) => {
              if (v.plugin === focus?.plugin) at.current = el;
            }}
          >
            <PartsRow
              view={v}
              project={project}
              focus={v.plugin === focus?.plugin}
              onView={put}
              title={
                <button
                  type="button"
                  class="pp-link ip-open"
                  onClick={() => openPluginWindow(project, v.plugin)}
                >
                  {v.title ?? v.plugin}
                </button>
              }
              trustLink={
                <a
                  href={nodeSettingsHash("plugins")}
                  onClick={() => focusPlugin(v.plugin, project)}
                >
                  Trust it in the node's settings
                </a>
              }
            />
            {(v.state === "trusted" || v.state === "bundled") &&
            projectRowOf(v, project)?.cells.some((c) => c.state === "on") ? (
              <PluginAuth project={project} plugin={v.plugin} scope="project" />
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}
