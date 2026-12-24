/**
 * The screens of a workspace (`sidecar.scope: "workspace"`, docs/plugins.md, "A workspace's sidecar"): the browser
 * a workspace's sessions share, seen and started from the window without any session. The node reaches the host of the
 * workspace's sidecar through its record; a person's Start starts that host when none runs.
 */
import type { ScreenIn, ScreenOut } from "@kodel-ai/pipeline-core";
import type { ScreenLink } from "./agent";

export interface WorkspaceScreen {
  plugin: string;
  title: string;
  /** Its host runs now. */
  running: boolean;
  /** Why it cannot start for lack of its install on the node (a person downloads it in the plugin's window). */
  missing?: string;
  /**
   * What the person does first: install the plugin on the node, turn it on in this project, or download what its
   * sidecar needs. The browser that comes with Kodel is listed before either, so a workspace shows where to begin.
   */
  need?: "install" | "turn_on" | "download" | "settings";
}

/** The browser that comes with Kodel: offered in every workspace, installed or not. */
const BROWSER = { plugin: "browser", title: "Browser", from: "builtin:browser" };

export interface WorkspaceScreens {
  /** The screens the workspace's plugins have: only those of a workspace's sidecar. */
  list(ws: string): Promise<WorkspaceScreen[]>;
  /** Starts the workspace's sidecar for a person (`unknown`: no such screen here). */
  start(
    ws: string,
    plugin: string,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  /** A window's link to the screen; `undefined` while its host does not run. */
  link(ws: string, plugin: string): Promise<ScreenLink | undefined>;
}

export function workspaceScreens(o: {
  root: string;
  environment: Record<string, string | undefined>;
  /** Where a workspace works (`run:<id>`, `session:<wid>`): its folder. */
  folder(ws: string): Promise<string>;
}): WorkspaceScreens {
  const plugins = async () => {
    const { loadScreenPlugins } = await import("@kodel-ai/local");
    return (await loadScreenPlugins({ root: o.root, env: o.environment })).filter(
      (m) => m.sidecar?.scope === "workspace",
    );
  };
  const keyOf = async (ws: string, plugin: string) => {
    const [{ connectorPlace, sidecarHostKey }, { workspaceOf }] = await Promise.all([
      import("@kodel-ai/local"),
      import("../sidecar-host"),
    ]);
    const place = await connectorPlace(o.root, o.environment);
    const workspace = workspaceOf(await o.folder(ws));
    return { base: place.base, key: sidecarHostKey(place.project, workspace, plugin), workspace };
  };
  const running = async (base: string, key: string) => {
    const { readSidecarHost } = await import("@kodel-ai/local");
    const record = await readSidecarHost(base, key);
    if (record === undefined) return false;
    try {
      process.kill(record.pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const linkOf = async (ws: string, plugin: string, viewer: string) => {
    const { connectSidecarHostScreen } = await import("@kodel-ai/local");
    const { base, key } = await keyOf(ws, plugin);
    const listeners: ((msg: ScreenOut) => void)[] = [];
    const enders: (() => void)[] = [];
    let ended = false;
    const raw = await connectSidecarHostScreen({
      base,
      key,
      viewer,
      onMessage: (msg) => {
        for (const fn of listeners) fn(msg);
      },
      onClose: () => {
        if (ended) return;
        ended = true;
        for (const fn of enders.splice(0)) fn();
      },
    });
    if (raw === undefined) return undefined;
    return {
      raw,
      link: {
        send: (msg: ScreenIn) => raw.send(msg),
        onMessage: (fn: (msg: ScreenOut) => void) => void listeners.push(fn),
        onEnd: (fn: () => void) => {
          if (ended) fn();
          else enders.push(fn);
        },
        close: () => raw.close(),
      } satisfies ScreenLink,
    };
  };
  return {
    async list(ws) {
      const out: WorkspaceScreen[] = [];
      const { loadScreenPluginInstalls } = await import("@kodel-ai/local");
      const installs = await loadScreenPluginInstalls({ root: o.root, env: o.environment });
      for (const m of await plugins()) {
        const view = (m.run_sections ?? []).find((v) => v.builtin === "live_screen");
        if (view === undefined) continue;
        const { base, key } = await keyOf(ws, m.id);
        out.push({
          plugin: m.id,
          title: view.title ?? m.title ?? m.id,
          running: await running(base, key),
          ...(() => {
            const missing = installs.find((i) => i.id === m.id)?.missing;
            return missing === undefined ? {} : { missing, need: "download" as const };
          })(),
        });
      }
      if (!out.some((x) => x.plugin === BROWSER.plugin)) {
        const { connectorPlace, InstalledPlugins, recordCode, TURNED_OFF } = await import(
          "@kodel-ai/local"
        );
        const place = await connectorPlace(o.root, o.environment).catch(() => undefined);
        // A record it cannot read (damaged, a newer kodel's) is not "not installed": nothing is offered then.
        const record =
          place === undefined
            ? null
            : await new InstalledPlugins(place.base).read(BROWSER.plugin).catch(() => null);
        const base = { plugin: BROWSER.plugin, title: BROWSER.title, running: false };
        if (place !== undefined && record === undefined) {
          out.push({ ...base, missing: "it is not installed on this node", need: "install" });
        } else if (place !== undefined && record && record.source.from === BROWSER.from) {
          // Off: never turned on here, or turned off by the person; turned off for a reason, it is held back.
          const tools = record.projects[place.project]?.parts.tools;
          if (
            tools === undefined ||
            (!tools.on && (tools.reason === undefined || tools.reason === TURNED_OFF))
          ) {
            out.push({ ...base, missing: "it is not turned on in this project", need: "turn_on" });
          } else {
            // On here and still held back (its settings, a permission taken away): its window says what to do.
            const code = await recordCode(place.base, record, {
              project: place.project,
              part: "tools",
            }).catch(() => undefined);
            const reason =
              code === undefined
                ? "its record cannot be read"
                : code.ok
                  ? "its permission to show a screen is off"
                  : code.reason;
            out.push({ ...base, missing: reason, need: "settings" });
          }
        }
      }
      return out;
    },
    async start(ws, plugin) {
      const m = (await plugins()).find((p) => p.id === plugin);
      if (m === undefined) {
        return {
          ok: false,
          code: "unknown",
          message: `No screen of ${plugin} is a workspace's here.`,
        };
      }
      const { base, key, workspace } = await keyOf(ws, plugin);
      // Through the same lock as a session's first call: one host, whoever comes first.
      const [{ startSidecarHostOnce }, { spawnSidecarHost }] = await Promise.all([
        import("@kodel-ai/local"),
        import("../sidecar-host"),
      ]);
      const up = await startSidecarHostOnce({
        base,
        key,
        spawn: () =>
          spawnSidecarHost(
            {
              root: o.root,
              connector: plugin,
              workspace,
              key,
              ...(m.sidecar?.lifetime === undefined ? {} : { lifetime: m.sidecar.lifetime }),
            },
            o.environment,
          ),
      });
      if (!up) {
        return {
          ok: false,
          code: "not_started",
          message: "The workspace's browser did not start.",
        };
      }
      // The host starts its sidecar now, not at an agent's first call: the person opens a page in it.
      const opened = await linkOf(ws, plugin, `start-${process.pid}-${Date.now()}`);
      if (opened === undefined) {
        return {
          ok: false,
          code: "not_started",
          message: "The workspace's browser did not start.",
        };
      }
      const started = await opened.raw.start();
      opened.raw.close();
      if (!started.ok) {
        return {
          ok: false,
          code: "not_started",
          message: `The browser did not start: ${started.message}`,
        };
      }
      return { ok: true };
    },
    async link(ws, plugin) {
      if (!(await plugins()).some((p) => p.id === plugin)) return undefined;
      return (await linkOf(ws, plugin, `w-${process.pid}-${Date.now()}-${Math.random()}`))?.link;
    },
  };
}
