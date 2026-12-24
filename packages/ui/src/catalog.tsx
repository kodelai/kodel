/** @jsxImportSource preact */
/**
 * The Browse tab of Plugins (TASK-Y5R7, task 3): the plugin catalog as the node keeps it, searched and filtered in the
 * window. A card opens the plugin in the view panel beside the list (`CatalogPluginPanel`), as a task or a run opens.
 * Install opens a plaque in that panel (TASK-Y5R7, task 4): what the plugin will be able to do, the projects to add it
 * to, the settings its trust needs; installing is the person's trust in that version, one call of the node.
 */
import type {
  CatalogListView,
  CatalogPluginView,
  PluginView,
  ProjectView,
} from "@kodel-ai/node-client";
import type { CatalogPlugin, CatalogVersion } from "@kodel-ai/pipeline-core/registry";
import { useEffect, useRef, useState } from "preact/hooks";
import { PENDING_SOURCE_KEY } from "./board-model";
import {
  appearsIn,
  authorOf,
  type BrowseCard,
  BUILTIN_BROWSER,
  BUILTIN_BROWSER_CARD,
  browseList,
  type CardAction,
  type CatalogGroup,
  canLines,
  cardAction,
  catalogBanner,
  GROUP_LABELS,
  iconLetter,
  installBlocker,
  installBodyOf,
  installedFromCatalog,
  needsKodel,
  needsRiskTick,
  offlineReason,
  optionLabel,
  type PlaqueState,
  permissionRows,
  plaqueOptions,
  versionDate,
} from "./catalog-model";
import { useClient } from "./context";
import { Icon } from "./icons";
import { INSTALLED_CHANGED_EVENT, openInstalledWindow } from "./installed";
import { Markdown } from "./md";
import { openPluginWindow } from "./plugin-screen";
import { BUILTIN_GITHUB } from "./plugins-model";
import { settingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A plugin of the catalog opens in the view panel, by where it was clicked (⇧: a new tab of it). */
export const CATALOG_WINDOW_EVENT = "kodel:catalog-window";
export interface CatalogWindowDetail {
  plugin: string;
}
export function openCatalogWindow(plugin: string) {
  window.dispatchEvent(
    new CustomEvent<CatalogWindowDetail>(CATALOG_WINDOW_EVENT, { detail: { plugin } }),
  );
}

/** Browse reads the catalog again after an install: a card then says Installed. */
export const CATALOG_CHANGED_EVENT = "kodel:catalog-changed";

/** The Task sources of `project` open their form that adds a source of this kind. */
function addSource(project: string, kind: "github" | "git") {
  try {
    sessionStorage.setItem(PENDING_SOURCE_KEY, JSON.stringify({ project, kind }));
  } catch {
    // The Task sources then open on their list, without the form.
  }
  location.hash = settingsHash(project, "sources");
}

/** The pictures of the catalog, read once per page: the same icon is on a card and in the panel. */
const images = new Map<string, Promise<string>>();

export function CatalogIcon(props: { name: string; title: string; size?: "big" | "small" }) {
  const api = useClient();
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (props.name === "") return;
    let live = true;
    let pending = images.get(props.name);
    if (pending === undefined) {
      pending = api.catalogImage(props.name);
      images.set(props.name, pending);
      pending.catch(() => images.delete(props.name));
    }
    pending.then(
      (s) => live && setSrc(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [props.name]);
  const cls = `ct-icon${props.size === undefined ? "" : ` ${props.size}`}`;
  return src === undefined ? (
    <span class={`${cls} ct-letter`} aria-hidden="true">
      {iconLetter(props.title)}
    </span>
  ) : (
    <img class={cls} src={src} alt="" />
  );
}

const GH_PATH =
  "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z";

/** The plugin's code on GitHub and its website, as small icons; a click never opens the card. */
function Links(props: { repository: string; homepage?: string }) {
  const stop = (e: Event) => e.stopPropagation();
  return (
    <span class="ct-links">
      <a
        class="ct-ext"
        href={props.repository}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Source on GitHub"
        title="Source on GitHub"
        onClick={stop}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path fill="currentColor" d={GH_PATH} />
        </svg>
        <span class="ct-sr">Source on GitHub</span>
      </a>
      {props.homepage === undefined ? null : (
        <a
          class="ct-ext"
          href={props.homepage}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Website"
          title="Website"
          onClick={stop}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
            <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.4" />
            <path
              d="M1.8 8h12.4M8 1.8c2 2.3 2 10.1 0 12.4M8 1.8c-2 2.3-2 10.1 0 12.4"
              fill="none"
              stroke="currentColor"
              stroke-width="1.2"
            />
          </svg>
          <span class="ct-sr">Website</span>
        </a>
      )}
    </span>
  );
}

function ActionButton(props: { action: CardAction; onClick(): void }) {
  const a = props.action;
  if (a.kind === "installed") return <span class="ct-installed">Installed</span>;
  if (a.kind === "needs") return <span class="ct-why">{a.text}</span>;
  const disabled = "disabled" in a ? a.disabled : undefined;
  return (
    <button
      type="button"
      class="ws-btn"
      disabled={disabled !== undefined}
      title={disabled}
      onClick={(e) => {
        e.stopPropagation();
        props.onClick();
      }}
    >
      {a.text}
    </button>
  );
}

/**
 * What the node has under the browser's id: nothing, the browser that comes with Kodel, another plugin of that id, or
 * unknown while the list cannot be read (then Install waits: it would be refused or wrong).
 */
type BrowserOnNode = "unknown" | "none" | "builtin" | "other";
function useBrowserOnNode(): BrowserOnNode {
  const api = useClient();
  const [has, setHas] = useState<BrowserOnNode>("unknown");
  useEffect(() => {
    const read = () =>
      api.installedPlugins().then(
        (list) => {
          const p = list.find((x) => x.plugin === BUILTIN_BROWSER_CARD.id);
          setHas(p === undefined ? "none" : p.from === BUILTIN_BROWSER ? "builtin" : "other");
        },
        () => setHas("unknown"),
      );
    void read();
    window.addEventListener(INSTALLED_CHANGED_EVENT, read);
    return () => window.removeEventListener(INSTALLED_CHANGED_EVENT, read);
  }, []);
  return has;
}

/** Whether GitHub's task source is in the open project: its card then says Installed. */
function useGithubInProject(project: string | undefined): boolean {
  const api = useClient();
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (project === undefined) return setHas(false);
    let live = true;
    api.plugins(project).then(
      (view: { plugins: PluginView[] }) =>
        live && setHas(view.plugins.some((p) => p.from === BUILTIN_GITHUB)),
      () => live && setHas(false),
    );
    return () => {
      live = false;
    };
  }, [project]);
  return has;
}

export function BrowseTab(props: { project?: string; selected?: string }) {
  const api = useClient();
  const [list, setList] = useState<CatalogListView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<CatalogGroup>("all");
  const github = useGithubInProject(props.project);
  const browserOnNode = useBrowserOnNode();
  const browser = browserOnNode === "builtin";
  const [installing, setInstalling] = useState(false);
  // The browser installed on the node from its card, as `kodel plugin install builtin:browser`; its window goes on.
  const installBrowser = async () => {
    setInstalling(true);
    setError(undefined);
    try {
      await api.installPlugin({ folder: BUILTIN_BROWSER });
      window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT));
      openInstalledWindow(BUILTIN_BROWSER_CARD.id);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setInstalling(false);
    }
  };
  const isBrowser = (card: BrowseCard) =>
    card.builtin === true && card.id === BUILTIN_BROWSER_CARD.id;
  useEffect(() => {
    const load = () => api.catalog().then(setList, (e) => setError(messageOf(e)));
    void load();
    window.addEventListener(CATALOG_CHANGED_EVENT, load);
    return () => window.removeEventListener(CATALOG_CHANGED_EVENT, load);
  }, []);
  const now = Date.now();
  const banner = list === undefined ? undefined : catalogBanner(list, now);
  const shown = browseList(list?.plugins ?? [], { query, group });
  const open = (card: BrowseCard) => {
    if (isBrowser(card)) {
      if (browser) openInstalledWindow(card.id);
      return;
    }
    if (card.builtin) {
      if (props.project !== undefined) openPluginWindow(props.project, "github");
      return;
    }
    openCatalogWindow(card.id);
  };
  const act = (card: BrowseCard, action: CardAction) => {
    if (isBrowser(card) && action.kind === "install") void installBrowser();
    else if (action.kind === "add" && props.project !== undefined)
      addSource(props.project, "github");
    else if (action.kind === "update") openInstalledWindow(card.id, "update");
    else open(card);
  };
  const Card = (c: BrowseCard) => {
    const given = cardAction(c, {
      kodel: list?.kodel ?? "",
      state: list?.state ?? "none",
      ...(list?.copy_at === undefined ? {} : { copyAt: list.copy_at }),
      now,
      ...((isBrowser(c) ? browser : c.builtin && github) || installedFromCatalog(c.installed)
        ? { installed: c.installed?.update === undefined ? {} : { update: true } }
        : {}),
      ...(props.project === undefined ? {} : { project: props.project }),
    });
    const action: CardAction = !isBrowser(c)
      ? given
      : browserOnNode === "other"
        ? { kind: "needs", text: "Another plugin is installed as browser" }
        : given.kind !== "install"
          ? given
          : installing
            ? { ...given, disabled: "Installing…" }
            : browserOnNode === "unknown"
              ? { ...given, disabled: "The installed plugins cannot be read now" }
              : given;
    const author = authorOf(c);
    return (
      // biome-ignore lint/a11y/useSemanticElements: a card holds links and a button, which a button may not.
      <div
        key={c.id}
        class={`ct-card${props.selected === c.id ? " sel" : ""}`}
        data-plugin={c.id}
        role="button"
        tabIndex={0}
        onClick={() => open(c)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target === e.currentTarget) open(c);
        }}
      >
        <div class="ct-top">
          {isBrowser(c) ? (
            <span class="ct-icon ct-letter ct-gh" aria-hidden="true">
              <Icon name="globe" size={20} />
            </span>
          ) : c.builtin ? (
            <span class="ct-icon ct-letter ct-gh" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true">
                <path fill="currentColor" d={GH_PATH} />
              </svg>
            </span>
          ) : (
            <CatalogIcon name={c.icon} title={c.title} />
          )}
          <div class="ct-nm">
            <b class="ct-title">{c.title}</b>
            {author === undefined ? null : <span class="ct-by">by {author}</span>}
          </div>
          {c.builtin ? null : (
            <Links
              repository={c.repository}
              {...(c.homepage === undefined ? {} : { homepage: c.homepage })}
            />
          )}
        </div>
        <p class="ct-desc">{c.description}</p>
        <div class="ct-bot">
          {shown.grouped ? null : (
            <span class={`ct-grp${c.official ? " kodel" : ""}`}>
              {c.official ? "By Kodel" : "Community"}
            </span>
          )}
          {c.builtin ? <span class="ct-why">Comes with Kodel</span> : null}
          <span class="ws-sp" />
          <ActionButton action={action} onClick={() => act(c, action)} />
        </div>
      </div>
    );
  };
  const empty =
    query.trim() === "" ? "No plugin in this group yet." : `No plugin matches “${query.trim()}”.`;
  return (
    <div class="ct-browse" id="ct-browse">
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      {banner === undefined ? null : (
        <div class={`ct-state ${banner.tone}`} role="status" id="ct-state">
          <span>{banner.text}</span>
          {list?.state === "none" && props.project !== undefined ? (
            <button
              type="button"
              class="ws-btn"
              onClick={() => addSource(props.project as string, "git")}
            >
              Add by git URL
            </button>
          ) : null}
        </div>
      )}
      <div class="ct-searchrow">
        <label class="ct-sr" for="ct-q">
          Search plugins
        </label>
        <input
          class="ws-ap-input ct-search"
          id="ct-q"
          type="search"
          placeholder="Search plugins…"
          value={query}
          onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
        />
        <fieldset class="ws-seg" aria-label="Who made it">
          {(["all", "kodel", "community"] as const).map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={group === g}
              data-group={g}
              onClick={() => setGroup(g)}
            >
              {GROUP_LABELS[g]}
            </button>
          ))}
        </fieldset>
      </div>
      {list === undefined && error === undefined ? <p class="ws-faint">Reading…</p> : null}
      {list === undefined ? null : shown.all.length === 0 ? (
        <div class="ws-cn-empty ct-empty">{empty}</div>
      ) : shown.grouped ? (
        <>
          {shown.kodel.length > 0 ? (
            <>
              <h2 class="pl-h">By Kodel</h2>
              <div class="ct-grid" id="ct-kodel">
                {shown.kodel.map(Card)}
              </div>
            </>
          ) : null}
          {shown.community.length > 0 ? (
            <>
              <h2 class="pl-h">Community</h2>
              <div class="ct-grid" id="ct-community">
                {shown.community.map(Card)}
              </div>
            </>
          ) : null}
        </>
      ) : (
        <div class="ct-grid" id="ct-found">
          {shown.all.map(Card)}
        </div>
      )}
    </div>
  );
}

/** The README of a plugin, read when its panel opens; nothing when it has none. */
function Readme(props: { plugin: CatalogPlugin }) {
  const api = useClient();
  const [text, setText] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (props.plugin.readme === undefined) return;
    let live = true;
    api.catalogText(props.plugin.id, "readme").then(
      (t) => live && setText(t),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [props.plugin.id]);
  if (props.plugin.readme === undefined || text === undefined) return null;
  return (
    <section class="ct-sec" id="ct-readme">
      <h3>About</h3>
      <div class="ct-md">
        <Markdown text={text} />
      </div>
    </section>
  );
}

function Screenshot(props: { name: string }) {
  const api = useClient();
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api.catalogImage(props.name).then(
      (s) => live && setSrc(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [props.name]);
  return src === undefined ? (
    <span class="ct-shot" />
  ) : (
    <img class="ct-shot" src={src} alt="A screenshot of the plugin" />
  );
}

/** The projects of the node, for the plaque's ticks. */
function useProjects(): ProjectView[] | undefined {
  const api = useClient();
  const [projects, setProjects] = useState<ProjectView[] | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api.projects().then(
      (list) => live && setProjects(list),
      () => live && setProjects([]),
    );
    return () => {
      live = false;
    };
  }, []);
  return projects;
}

/** One permission line of the plaque, red when risky. */
function PermLine(props: { text: string; risky: boolean; need?: string }) {
  return (
    <div class={`ct-line${props.risky ? " red" : ""}`}>
      <i />
      <span>
        {props.text}
        {props.need === undefined ? null : <span class="ct-need"> · {props.need}</span>}
      </span>
    </div>
  );
}

/**
 * The plaque of Install: what the plugin will be able to do, the projects to add it to, the settings its trust needs
 * (the node's once, a project's under it), Replace when the node has the plugin from elsewhere, and "I understand…"
 * for a Community plugin with permissions in red. Install is the person's trust in this version: one call of the node,
 * which checks the code against the catalog before it writes anything.
 */
function InstallPlaque(props: {
  view: CatalogPluginView;
  version: CatalogVersion;
  project?: string;
  onCancel(): void;
  onDone(project: string | undefined): void;
}) {
  const api = useClient();
  const p = props.view.plugin;
  const v = props.version;
  const projects = useProjects();
  const [state, setState] = useState<PlaqueState>({
    projects: props.project === undefined ? [] : [props.project],
    node: {},
    project: {},
    replace: false,
    risk: false,
  });
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const fields = plaqueOptions(v);
  const risky = needsRiskTick(p, v);
  const installed = props.view.installed;
  const ids = (projects ?? []).map((x) => x.id);
  const why =
    projects === undefined
      ? "Reading the projects…"
      : installBlocker(
          p,
          v,
          { ...(installed ? { installed } : {}), hasProjects: ids.length > 0 },
          state,
        );
  const tick = (project: string, on: boolean) =>
    setState({
      ...state,
      projects: on
        ? ids.filter((x) => x === project || state.projects.includes(x))
        : state.projects.filter((x) => x !== project),
    });
  const all = ids.length > 0 && ids.every((x) => state.projects.includes(x));
  const install = async () => {
    setError(undefined);
    setBusy("Fetching…");
    // One call: the node fetches the code, then checks it against the catalog. The words follow what it does.
    const later = setTimeout(() => setBusy("Checking…"), 1500);
    try {
      await api.installFromCatalog(p.id, installBodyOf(p, v, state));
      window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin: p.id } }));
      window.dispatchEvent(new CustomEvent(CATALOG_CHANGED_EVENT));
      props.onDone(state.projects[0]);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      clearTimeout(later);
      setBusy(undefined);
    }
  };
  const perms = permissionRows(v.permissions);
  const where = appearsIn(v.can);
  return (
    <section
      class={`ct-install${risky ? " risky" : ""}`}
      id="ct-plaque"
      aria-labelledby="ct-plaque-h"
    >
      <h3 id="ct-plaque-h">
        Install {p.title} {v.version}?
      </h3>
      <p>It will be able to:</p>
      {perms.length === 0 ? (
        <PermLine text="No network, no secrets, no commands" risky={false} />
      ) : (
        perms.map((line) => <PermLine key={line.text} {...line} />)
      )}
      {risky ? (
        <label class="ct-tick" id="ct-risk">
          <input
            type="checkbox"
            checked={state.risk}
            onChange={(e) => setState({ ...state, risk: (e.target as HTMLInputElement).checked })}
          />
          <span>I understand that {p.title} can do what is in red.</span>
        </label>
      ) : null}
      {where.length > 0 ? (
        <p class="ct-where">
          It will appear in: <b>{where.join(", ")}</b>
        </p>
      ) : null}
      {fields.node.map((o) => (
        <div class="ct-field" key={o.name}>
          <label for={`ct-opt-${o.name}`}>
            {optionLabel(o)}
            {o.required ? null : <span class="ws-faint"> (optional)</span>}
          </label>
          <input
            id={`ct-opt-${o.name}`}
            class="ws-ap-input"
            value={state.node[o.name] ?? ""}
            onInput={(e) =>
              setState({
                ...state,
                node: { ...state.node, [o.name]: (e.target as HTMLInputElement).value },
              })
            }
          />
          {o.network ? (
            <span class="ct-sub">
              Part of your trust: {p.title} talks only to this address. Tokens come next.
            </span>
          ) : null}
        </div>
      ))}
      <fieldset class="ct-projs">
        <legend>Add it to</legend>
        {projects === undefined ? (
          <span class="ws-faint">Reading…</span>
        ) : projects.length === 0 ? (
          <span class="ws-faint">
            No project yet: it is installed on the node, and turned on in a project later.
          </span>
        ) : (
          <>
            {projects.length > 1 ? (
              <label class="ct-check">
                <input
                  type="checkbox"
                  checked={all}
                  onChange={(e) =>
                    setState({
                      ...state,
                      projects: (e.target as HTMLInputElement).checked ? [...ids] : [],
                    })
                  }
                />
                All projects
              </label>
            ) : null}
            {projects.map((x) => (
              <label class="ct-check" key={x.id} data-project={x.id}>
                <input
                  type="checkbox"
                  checked={state.projects.includes(x.id)}
                  onChange={(e) => tick(x.id, (e.target as HTMLInputElement).checked)}
                />
                {x.id}
              </label>
            ))}
          </>
        )}
      </fieldset>
      {fields.project.length === 0
        ? null
        : state.projects.map((project) => (
            <div class="ct-pfields" key={project}>
              {fields.project.map((o) => (
                <div class="ct-field" key={o.name}>
                  <label for={`ct-opt-${project}-${o.name}`}>
                    {optionLabel(o)} in {project}
                    {o.required ? null : <span class="ws-faint"> (optional)</span>}
                  </label>
                  <input
                    id={`ct-opt-${project}-${o.name}`}
                    class="ws-ap-input"
                    value={state.project[project]?.[o.name] ?? ""}
                    onInput={(e) =>
                      setState({
                        ...state,
                        project: {
                          ...state.project,
                          [project]: {
                            ...(state.project[project] ?? {}),
                            [o.name]: (e.target as HTMLInputElement).value,
                          },
                        },
                      })
                    }
                  />
                </div>
              ))}
            </div>
          ))}
      {installed !== undefined && !installed.catalog ? (
        <label class="ct-check ct-replace" id="ct-replace">
          <input
            type="checkbox"
            checked={state.replace}
            onChange={(e) =>
              setState({ ...state, replace: (e.target as HTMLInputElement).checked })
            }
          />
          <span>
            Replace {p.title} from <span class="ct-code">{installed.from}</span>
          </span>
        </label>
      ) : null}
      <p>Installing is your trust in this version. You can turn any of this off later.</p>
      <div class="ct-actrow">
        <button
          type="button"
          class="ws-btn primary"
          id="ct-do-install"
          disabled={why !== undefined || busy !== undefined}
          title={why}
          onClick={() => void install()}
        >
          {busy ?? "Install"}
        </button>
        <button type="button" class="ws-btn" disabled={busy !== undefined} onClick={props.onCancel}>
          Cancel
        </button>
        {why !== undefined && busy === undefined ? <span class="ct-sub">{why}</span> : null}
      </div>
      {error === undefined ? null : (
        <p class="ws-bad ct-install-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** One plugin of the catalog, from what it gives to how it is made: the panel beside Browse. */
export function CatalogPluginPanel(props: { id: string; project?: string }) {
  const api = useClient();
  const [view, setView] = useState<CatalogPluginView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [plaque, setPlaque] = useState(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const load = () =>
    api.catalogPlugin(props.id).then(
      (v) => live.current && setView(v),
      (e) => live.current && setError(messageOf(e)),
    );
  useEffect(() => {
    setPlaque(false);
    void load();
  }, [props.id]);
  if (error !== undefined) {
    return (
      <div class="ct-pbody">
        <p class="ws-bad ws-cn-error">{error}</p>
      </div>
    );
  }
  if (view === undefined) {
    return (
      <div class="ct-pbody">
        <p class="ws-faint">Reading…</p>
      </div>
    );
  }
  const p = view.plugin;
  const latest = p.versions.find((v) => v.version === p.latest) ?? p.versions[0];
  const needs = needsKodel(
    {
      ...p,
      can: latest?.can ?? {},
      published_at: "",
      ...(latest?.requires_kodel === undefined ? {} : { requires_kodel: latest.requires_kodel }),
    },
    view.kodel,
  );
  const offline = offlineReason(view.state, view.copy_at, Date.now());
  const done = installedFromCatalog(view.installed);
  const why =
    needs !== undefined
      ? `This version needs Kodel ${needs}; this node runs ${view.kodel}.`
      : offline !== undefined
        ? `${offline}.`
        : undefined;
  const author = p.official ? undefined : p.author;
  const can = latest === undefined ? [] : canLines(p.id, latest.can);
  const perms = latest === undefined ? [] : permissionRows(latest.permissions);
  const openInstalled = (project: string | undefined) => {
    if (project !== undefined) openPluginWindow(project, p.id);
  };
  return (
    <div class="ct-pbody" id="ct-panel" data-plugin={p.id}>
      <div class="ct-hd">
        <CatalogIcon name={p.icon} title={p.title} size="big" />
        <div class="ct-hnm">
          <h2>{p.title}</h2>
          <div class="ct-meta">
            <span class={`ct-grp${p.official ? " kodel" : ""}`}>
              {p.official ? "By Kodel" : "Community"}
            </span>
            {author === undefined ? null : <span>by {author}</span>}
            <span>{p.latest}</span>
            <Links
              repository={p.repository}
              {...(p.homepage === undefined ? {} : { homepage: p.homepage })}
            />
          </div>
        </div>
        <div class="ct-act">
          {done && view.installed?.update !== undefined ? (
            <button
              type="button"
              class="ws-btn primary"
              id="ct-install"
              onClick={() => openInstalledWindow(p.id, "update")}
            >
              Update to {view.installed.update}
            </button>
          ) : done ? (
            <span class="ct-installed" id="ct-install">
              Installed{view.installed?.version ? ` ${view.installed.version}` : ""}
            </span>
          ) : (
            <button
              type="button"
              class="ws-btn primary"
              disabled={why !== undefined || plaque || latest === undefined}
              title={why}
              id="ct-install"
              onClick={() => setPlaque(true)}
            >
              {needs === undefined ? "Install" : `Needs Kodel ${needs}`}
            </button>
          )}
        </div>
      </div>
      {why === undefined ? null : (
        <p class="ct-note" id="ct-install-why">
          {why}
        </p>
      )}
      {done ? (
        <div class="ct-note ct-done" id="ct-install-why">
          <span>Installed from the catalog and trusted.</span>
          <button type="button" class="ws-btn" onClick={() => openInstalledWindow(p.id)}>
            Open in Installed
          </button>
        </div>
      ) : null}
      {plaque && latest !== undefined && why === undefined && !done ? (
        <InstallPlaque
          view={view}
          version={latest}
          {...(props.project === undefined ? {} : { project: props.project })}
          onCancel={() => setPlaque(false)}
          onDone={(project) => {
            setPlaque(false);
            void load();
            openInstalled(project);
          }}
        />
      ) : null}
      <p class="ct-pdesc">{p.description}</p>
      {p.screenshots.length > 0 ? (
        <div class="ct-shots">
          {p.screenshots.map((s) => (
            <Screenshot key={s} name={s} />
          ))}
        </div>
      ) : null}
      <Readme plugin={p} />
      {can.length > 0 ? (
        <section class="ct-sec" id="ct-can">
          <h3>What it can do</h3>
          {can.map((line) => (
            <div key={line} class="ct-line">
              <i />
              <span>{line}</span>
            </div>
          ))}
        </section>
      ) : null}
      <section class="ct-sec" id="ct-perms">
        <h3>Permissions</h3>
        {perms.length === 0 ? (
          <div class="ct-line">
            <i />
            <span>No network, no secrets, no commands</span>
          </div>
        ) : (
          perms.map((line) => (
            <div key={line.text} class={`ct-line${line.risky ? " red" : ""}`}>
              <i />
              <span>
                {line.text}
                {line.need === undefined ? null : <span class="ct-need"> · {line.need}</span>}
              </span>
            </div>
          ))
        )}
      </section>
      <section class="ct-sec" id="ct-versions">
        <h3>Versions</h3>
        {p.versions.map((v) => (
          <div key={v.version} class="ct-ver">
            <b>{v.version}</b>
            <span class="ws-faint">{versionDate(v.published_at)}</span>
            {v.requires_kodel === undefined ? null : (
              <span class="ws-faint">Kodel {v.requires_kodel}+</span>
            )}
          </div>
        ))}
      </section>
      <section class="ct-sec">
        <div class="ct-kv">
          <span>License</span>
          <span>{p.license}</span>
          <span>Id</span>
          <span class="ct-code">{p.id}</span>
          {latest === undefined ? null : (
            <>
              <span>Commit</span>
              <span class="ct-code" title={latest.commit}>
                {latest.commit.slice(0, 12)}
              </span>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
