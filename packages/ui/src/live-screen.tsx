/** @jsxImportSource preact */
/**
 * The live screen of a plugin's sidecar beside an agent (`builtin: live_screen`, docs/plugins.md, "The screen").
 *
 * - `LiveScreen` is the browser itself, in a panel right of the centre: its pages as tabs, back, forward, reload and
 *   the address, a menu for the rest, the picture, and the person taking it over.
 * - `ScreenStatus` is the short line beside a session or a run: who drives, what the agent does, its request, and a
 *   press that opens the panel. It is sent the screen's state only, never a frame.
 *
 * Frames come only while the panel is open; each is acknowledged once it is drawn, so a slow link slows the source.
 * The person's input goes to the screen only while they drive it (Take control). Text goes as text (a hidden field's
 * `input`), so a paste, a password manager and any keyboard layout reach it; keys that edit go as keys. Give back
 * returns it to the agent, with a note; where the agent asked for the screen, the note answers it.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { BUILTIN_BROWSER } from "./catalog-model";
import { useClient, usePlatform } from "./context";
import { Icon } from "./icons";
import { INSTALLED_CHANGED_EVENT, openInstalledWindow } from "./installed";
import { mayTurnOn, projectRowOf } from "./installed-model";
import {
  applyScreenOut,
  EMPTY_SCREEN,
  keyOf,
  openScreenWindow,
  type ScreenIn,
  type ScreenOut,
  type ScreenRef,
  type ScreenView,
  screenAccess,
  screenPath,
  screenPoint,
  screenStatusWords,
} from "./live-screen-model";
import type { VoiceSocket } from "./platform";
import { CONNECTORS_CHANGED_EVENT } from "./plugin-screen-model";
import { usage } from "./usage";

/** How often a screen that is not there is asked for again on its own, and how long between. */
const RETRIES = 20;
const RETRY_MS = 3_000;

type Conn = "connecting" | "open" | "closed";

/** A page with nothing loaded yet: its tab says so, and its address is left for the person to type. */
const blank = (url: string | undefined): boolean =>
  url === undefined || url === "" || url === "about:blank";
interface Frame {
  url: string;
  w: number;
  h: number;
  seq: number;
}

/** The screen's socket: its state, its frames (for `full`), and what to send it. */
function useScreen(path: string, profile: "full" | "status") {
  const platform = usePlatform();
  const [view, setView] = useState<ScreenView>(EMPTY_SCREEN);
  const [conn, setConn] = useState<Conn>("connecting");
  const [frame, setFrame] = useState<Frame>();
  const [attempt, setAttempt] = useState(0);
  /** A person's Reconnect: the tries start again. */
  const [round, setRound] = useState(0);
  const socket = useRef<VoiceSocket | undefined>();

  const send = (msg: ScreenIn) => {
    const ws = socket.current;
    if (ws !== undefined && ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  useEffect(() => {
    if (platform.voiceSocket === undefined) {
      setConn("closed");
      return;
    }
    setConn("connecting");
    setView(EMPTY_SCREEN);
    const ws = platform.voiceSocket(path);
    const asked = Date.now();
    socket.current = ws;
    ws.onopen = () => {
      setConn("open");
      usage.tracker.action("plugin_screen_open", { ok: true, ms: Date.now() - asked });
      ws.send(JSON.stringify({ t: "watch", profile } satisfies ScreenIn));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let msg: ScreenOut;
      try {
        msg = JSON.parse(event.data) as ScreenOut;
      } catch {
        return;
      }
      if (msg.t === "frame") {
        if (profile === "full")
          setFrame({ url: `data:image/jpeg;base64,${msg.jpeg}`, w: msg.w, h: msg.h, seq: msg.seq });
        return;
      }
      setView((v) => applyScreenOut(v, msg));
    };
    // A screen that is not there yet (the session starts, its browser has not) is asked for again, a few times.
    let retry: ReturnType<typeof setTimeout> | undefined;
    ws.onclose = () => {
      if (socket.current === ws) socket.current = undefined;
      setConn("closed");
      if (attempt < RETRIES) retry = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS);
    };
    return () => {
      if (retry !== undefined) clearTimeout(retry);
      socket.current = undefined;
      ws.onclose = null;
      ws.close();
    };
  }, [path, profile, attempt, round]);

  const reconnect = () => {
    setAttempt(0);
    setRound((n) => n + 1);
  };
  return { view, conn, frame, send, reconnect };
}

export interface LiveScreenProps {
  screen: ScreenRef;
  /**
   * Called when the person gives the screen back, with their note and whether the agent had asked for it (a run answers
   * the agent's request with the note).
   */
  onGiveBack?: (note: string, asked: string | null, to?: string) => Promise<void>;
}

export function LiveScreen(props: LiveScreenProps) {
  const { title } = props.screen;
  const { view, conn, frame, send, reconnect } = useScreen(
    screenPath(props.screen.where, props.screen.plugin),
    "full",
  );
  const [big, setBig] = useState(false);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const typing = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [address, setAddress] = useState("");
  const [starting, setStarting] = useState(false);
  const api = useClient();
  const where = props.screen.where;

  const active = view.pages.find((p) => p.id === view.active);
  useEffect(() => {
    setAddress(blank(active?.url) ? "" : (active?.url ?? ""));
  }, [active?.url]);

  // The panel's size: the person's pages are laid out at it, so the picture fills the panel with no bars.
  useEffect(() => {
    const el = frameRef.current;
    if (el === null || conn !== "open") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = "";
    const tell = () => {
      const w = Math.min(3840, Math.max(320, Math.floor(el.clientWidth)));
      const h = Math.min(2160, Math.max(200, Math.floor(el.clientHeight)));
      if (`${w}x${h}` === last) return;
      last = `${w}x${h}`;
      send({ t: "input", e: { kind: "size", w, h } });
    };
    tell();
    const seen = new ResizeObserver(() => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(tell, 250);
    });
    seen.observe(el);
    return () => {
      seen.disconnect();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [conn]);

  useEffect(() => {
    if (!menu) return;
    const away = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);

  const open = conn === "open";
  const shared = view.shared === true;
  const { driving, agents, free } = screenAccess(view, conn);
  const usable = driving || free;
  const input = (e: Extract<ScreenIn, { t: "input" }>["e"]) => {
    if (driving) send({ t: "input", e });
    else if (free) {
      if (active !== undefined) send({ t: "take", page: active.id });
      send({ t: "input", e });
    }
  };
  const needsYou = usable ? undefined : "Take control to use the browser";
  // A workspace's browser that is not installed on the node: its Install opens the plugin's window, with Download.
  type Need = "install" | "turn_on" | "download" | "settings";
  const [need, setNeed] = useState<{ what: Need; why: string; sites?: string } | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!("workspace" in where) || conn !== "closed") return;
    let gone = false;
    const ask = () =>
      api.workspaceScreens(where.workspace, where.project).then(
        (list) => {
          if (gone) return;
          const found = list.find((s) => s.plugin === props.screen.plugin);
          if (found?.need === undefined) return setNeed(undefined);
          const what = found.need;
          setNeed({ what, why: found.missing ?? "" });
          // What turning it on gives, before the press: the sites its agents may open.
          if (what === "turn_on")
            api.installedPlugin(props.screen.plugin).then(
              (v) => {
                const hosts = v.options?.allowed_hosts;
                const sites =
                  typeof hosts === "string" && hosts.trim() !== ""
                    ? hosts.trim()
                    : "any public site";
                if (!gone) setNeed({ what, why: found.missing ?? "", sites });
              },
              () => undefined,
            );
        },
        () => undefined,
      );
    void ask();
    // a Download in the plugin's window says it is there
    window.addEventListener(INSTALLED_CHANGED_EVENT, ask);
    return () => {
      gone = true;
      window.removeEventListener(INSTALLED_CHANGED_EVENT, ask);
    };
  }, [conn, starting, props.screen.plugin]);
  // What the person does first, in the plugin's window: it is installed on the node here, then turned on or downloaded.
  const begin = async (what: Need) => {
    if (what === "install") {
      setStarting(true);
      setError(undefined);
      try {
        await api.installPlugin({ folder: BUILTIN_BROWSER });
        window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      } finally {
        setStarting(false);
      }
    }
    // Its tools turned on in this workspace's project, as the Tools box of the project's settings does; where the
    // project has network settings of its own, they are confirmed in the plugin's window instead.
    if (what === "turn_on" && "workspace" in where) {
      setStarting(true);
      setError(undefined);
      try {
        const v = await api.installedPlugin(props.screen.plugin);
        const row = projectRowOf(v, where.project);
        if (row !== undefined && !row.ownNetwork && mayTurnOn(v)) {
          await api.enableInstalled(props.screen.plugin, where.project, {
            parts: ["tools"],
            shown_config: row.config,
          });
          window.dispatchEvent(new CustomEvent(INSTALLED_CHANGED_EVENT));
          window.dispatchEvent(new CustomEvent(CONNECTORS_CHANGED_EVENT));
          return;
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      } finally {
        setStarting(false);
      }
    }
    openInstalledWindow(
      props.screen.plugin,
      what === "turn_on" || what === "settings" ? "projects" : undefined,
    );
  };
  const start = async () => {
    if (!("workspace" in where)) return;
    setStarting(true);
    setError(undefined);
    try {
      await api.startWorkspaceScreen(where.workspace, props.screen.plugin, where.project);
      reconnect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const onClick = (e: MouseEvent) => {
    typing.current?.focus();
    if (!usable || frame === undefined) return;
    const p = screenPoint(e, e.currentTarget as HTMLElement, frame);
    if (p === undefined) return;
    const button = e.button === 1 ? "middle" : e.button === 2 ? "right" : "left";
    input({ kind: "click", ...p, button, count: Math.min(3, Math.max(1, e.detail)) });
  };
  const onWheel = (e: WheelEvent) => {
    if (!usable || frame === undefined) return;
    e.preventDefault();
    const p = screenPoint(e, e.currentTarget as HTMLElement, frame);
    if (p === undefined) return;
    input({ kind: "wheel", ...p, dy: Math.round(e.deltaY) });
  };
  // A finger scrolls the page (a touch screen sends no wheel): its move goes as the wheel would, a tap stays a click.
  const swipe = useRef<{ y: number; x: number } | undefined>(undefined);
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    swipe.current =
      e.touches.length === 1 && t !== undefined ? { x: t.clientX, y: t.clientY } : undefined;
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    const from = swipe.current;
    if (!usable || frame === undefined || t === undefined || from === undefined) return;
    const dy = from.y - t.clientY;
    if (Math.abs(dy) < 8) return;
    e.preventDefault();
    const p = screenPoint(
      { clientX: from.x, clientY: from.y },
      e.currentTarget as HTMLElement,
      frame,
    );
    swipe.current = { x: t.clientX, y: t.clientY };
    if (p === undefined) return;
    input({ kind: "wheel", ...p, dy: Math.round(dy * 2) });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!usable) return;
    const key = keyOf(e);
    if (key === undefined) return;
    e.preventDefault();
    input({ kind: "key", key: key.key, mods: key.mods });
  };
  const onInput = (e: Event) => {
    const field = e.currentTarget as HTMLTextAreaElement;
    const text = field.value;
    field.value = "";
    if (usable && text !== "") input({ kind: "text", text });
  };

  /** One press: the page goes back to its agent, which is told when it asked for the person. */
  const giveBack = async () => {
    const asked = view.handoff;
    setError(undefined);
    send({ t: "give", ...(shared && active !== undefined ? { page: active.id } : {}) });
    if (props.onGiveBack !== undefined) {
      try {
        // In a workspace's screen: the session that asked, else the one whose page goes back.
        await props.onGiveBack("", asked, view.handoffSession ?? active?.owner);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const status = screenStatusWords(view, conn);
  const pick = (run: () => void) => () => {
    setMenu(false);
    run();
  };

  return (
    <div
      class={`ls ls-pane${big ? " ls-big" : ""}`}
      data-holder={view.holder}
      data-conn={conn}
      data-use={usable ? "yes" : "no"}
    >
      <div class="ls-strip">
        <div class="ls-tabs" role="tablist" aria-label={`${title}: pages`}>
          {view.pages.map((p) => (
            <div
              key={p.id}
              class={`ls-tab${p.id === view.active ? " on" : ""}`}
              title={needsYou ?? p.url ?? p.title}
            >
              <button
                type="button"
                role="tab"
                class="ls-tab-go"
                aria-selected={p.id === view.active}
                disabled={!driving && !shared}
                onClick={() =>
                  shared
                    ? send({ t: "input", e: { kind: "page", id: p.id } })
                    : input({ kind: "page", id: p.id })
                }
              >
                {p.title || (blank(p.url) ? "New page" : p.url)}
                {view.shared === true ? (
                  <span class="ls-owner" title={ownerTip(p.owner, p.held)}>
                    {ownerWord(p.owner, p.held)}
                  </span>
                ) : null}
              </button>
              {driving && (view.pages.length > 1 || (shared && p.owner === undefined)) ? (
                <button
                  type="button"
                  class="ls-tab-x"
                  aria-label={`Close ${p.title || "page"}`}
                  onClick={() => input({ kind: "close_page", id: p.id })}
                >
                  <Icon name="close" size={12} />
                </button>
              ) : null}
            </div>
          ))}
          {view.pages.length === 0 && !open ? (
            <span class="ls-tab ls-tab-none">{title}</span>
          ) : null}
          {view.pages.length > 0 ? (
            <button
              type="button"
              class="ls-icon"
              aria-label="New page"
              title={needsYou ?? "New page"}
              disabled={!usable && !(shared && open)}
              onClick={() =>
                shared ? send({ t: "input", e: { kind: "new_page" } }) : input({ kind: "new_page" })
              }
            >
              <Icon name="plus" size={15} />
            </button>
          ) : null}
        </div>
        <span class={`ls-state t-${status.tone}`}>{status.word}</span>
        {open ? (
          driving && !agents ? (
            <button
              type="button"
              class="ws-btn ls-drive"
              title="Let the agents take this page"
              onClick={() =>
                send({ t: "give", ...(active === undefined ? {} : { page: active.id }) })
              }
            >
              Release
            </button>
          ) : driving ? (
            <button
              type="button"
              class="ws-btn ls-drive primary"
              title="The agent works on in this browser and sees what the page shows"
              onClick={() => void giveBack()}
            >
              Give back
            </button>
          ) : free ? null : (
            <button
              type="button"
              class={`ws-btn ls-drive${view.handoff !== null ? " primary" : ""}`}
              onClick={() => send({ t: "take" })}
            >
              Take control
            </button>
          )
        ) : conn === "closed" && !("workspace" in where) ? (
          <button type="button" class="ws-btn ls-drive" onClick={reconnect}>
            Reconnect
          </button>
        ) : null}
      </div>
      <div class="ls-tools">
        <button
          type="button"
          class="ls-icon"
          aria-label="Back"
          title={needsYou ?? "Back"}
          disabled={!usable}
          onClick={() => input({ kind: "history", go: "back" })}
        >
          <Icon name="back" size={16} />
        </button>
        <button
          type="button"
          class="ls-icon"
          aria-label="Forward"
          title={needsYou ?? "Forward"}
          disabled={!usable}
          onClick={() => input({ kind: "history", go: "forward" })}
        >
          <Icon name="forward" size={16} />
        </button>
        <button
          type="button"
          class="ls-icon"
          aria-label="Reload"
          title={needsYou ?? "Reload"}
          disabled={!usable}
          onClick={() => input({ kind: "history", go: "reload" })}
        >
          <Icon name="reload" size={15} />
        </button>
        <form
          class="ls-address"
          onSubmit={(e) => {
            e.preventDefault();
            const raw = address.trim();
            const url = /^https?:\/\//i.test(raw) ? raw : raw === "" ? "" : `https://${raw}`;
            if (url === "") return;
            // A workspace's browser with no page yet (started from the window): the address opens its first.
            if (shared && view.pages.length === 0)
              send({ t: "input", e: { kind: "new_page", url } });
            else input({ kind: "navigate", url });
          }}
        >
          <input
            class="k-input"
            aria-label="Address"
            value={address}
            placeholder={usable ? "Enter an address" : undefined}
            readOnly={!usable}
            title={needsYou}
            onInput={(e) => setAddress((e.currentTarget as HTMLInputElement).value)}
          />
        </form>
        <div class="ls-menu-at" ref={menuRef}>
          <button
            type="button"
            class="ls-icon"
            aria-label="More"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <Icon name="more" size={16} />
          </button>
          {menu ? (
            <div class="ls-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                disabled={!usable}
                title={needsYou ?? "Keep this page's sign-in for the project's next steps"}
                onClick={pick(() => send({ t: "login" }))}
              >
                Remember sign-in
              </button>
              <button type="button" role="menuitem" onClick={pick(() => setBig(!big))}>
                {big ? "Back to the panel" : "Full window"}
              </button>
              <hr />
              <button type="button" role="menuitem" onClick={pick(reconnect)}>
                Reconnect
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {view.handoff !== null && !driving ? (
        <div class="ls-ask" role="alert">
          <strong>The agent asks:</strong> {view.handoff}
        </div>
      ) : null}
      {view.login !== undefined && driving ? (
        <div class="ls-note" role="status">
          {view.login.saved
            ? `Sign-in of ${view.login.domain} kept for this project: the next steps begin signed in.`
            : `Sign-in not kept: ${view.login.reason ?? "unknown"}`}
        </div>
      ) : null}
      {error !== undefined ? <div class="warn-line">{error}</div> : null}
      <div
        class="ls-frame"
        ref={frameRef}
        role="application"
        aria-label={`${title}: the agent's screen`}
        tabIndex={driving ? 0 : -1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => {
          if (driving) e.preventDefault();
        }}
        onClick={onClick}
        onContextMenu={(e) => {
          if (!driving) return;
          e.preventDefault();
          onClick(e);
        }}
        onWheel={onWheel}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
      >
        {conn !== "open" && "workspace" in where && need !== undefined ? (
          <div class="ls-empty" id="ls-missing" data-need={need.what}>
            <p>
              {need.what === "install"
                ? "The browser is not installed on this node."
                : need.what === "turn_on"
                  ? "The browser is off in this project."
                  : need.what === "settings"
                    ? `The browser cannot start here: ${need.why}.`
                    : "The browser needs a download (about 270 MB)."}
            </p>
            {need.what === "turn_on" ? (
              <p class="ws-faint ls-consent">
                Agents here get a browser that starts programs beside them and shows you its screen.
                Sites: {need.sites ?? "…"}.
              </p>
            ) : null}
            <button
              type="button"
              class="ws-btn primary"
              disabled={starting}
              onClick={() => void begin(need.what)}
            >
              {need.what === "install"
                ? "Install"
                : need.what === "turn_on"
                  ? "Turn on in this project"
                  : need.what === "settings"
                    ? "Open settings"
                    : "Download"}
            </button>
          </div>
        ) : conn === "closed" && "workspace" in where ? (
          <div class="ls-empty">
            <p>The browser is stopped.</p>
            <button
              type="button"
              class="ws-btn primary"
              disabled={starting}
              onClick={() => void start()}
            >
              {starting ? "Starting…" : "Start"}
            </button>
          </div>
        ) : open && view.pages.length === 0 ? (
          <div class="ls-empty">Enter an address above to open a page.</div>
        ) : frame === undefined ? (
          <div class="ls-empty">
            {conn === "closed"
              ? "No screen: the agent's session is not running, or its browser has not started."
              : "Waiting for the first picture…"}
          </div>
        ) : (
          <img
            src={frame.url}
            alt={active?.title ?? title}
            width={frame.w}
            height={frame.h}
            draggable={false}
            onLoad={() => send({ t: "ack", seq: frame.seq })}
          />
        )}
        <textarea
          ref={typing}
          class="ls-typing"
          aria-label="Type on the screen"
          tabIndex={driving ? 0 : -1}
          onKeyDown={onKeyDown}
          onInput={onInput}
        />
      </div>
      {view.dialog !== null ? (
        <div class="ls-dialog" role="dialog" aria-label="The page's dialog">
          <p>
            <strong>The page says:</strong> {view.dialog.message || "(nothing)"}
          </p>
          {view.dialog.auto ? (
            <p class="ws-faint tf-small">Accepted automatically: it held the agent's call.</p>
          ) : driving ? (
            <div class="ls-give-row">
              <button
                type="button"
                class="ws-btn"
                onClick={() =>
                  view.dialog && send({ t: "dialog", id: view.dialog.id, accept: false })
                }
              >
                Cancel
              </button>
              <button
                type="button"
                class="ws-btn primary"
                onClick={() =>
                  view.dialog && send({ t: "dialog", id: view.dialog.id, accept: true })
                }
              >
                OK
              </button>
            </div>
          ) : (
            <p class="ws-faint tf-small">Take control to answer it.</p>
          )}
        </div>
      ) : null}
      <div class="ls-foot">
        {driving && agents ? (
          <>
            Click the picture and type. The agent's browser calls wait until you give it back
            {view.idle_s !== undefined
              ? ` (or ${Math.round(view.idle_s / 60)} min without input)`
              : ""}
            .
          </>
        ) : view.busy !== null ? (
          <>
            <span class="ls-dot" aria-hidden="true" />
            Agent: {view.busy}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Whose a page of a workspace's browser is, in a word: the person's, a session's, a run's, or nobody's. */
function ownerWord(owner: string | undefined, held: true | undefined): string {
  if (held === true) return "you";
  if (owner === undefined) return "free";
  if (owner.startsWith("kw-")) return "run";
  return "agent";
}
function ownerTip(owner: string | undefined, held: true | undefined): string {
  if (held === true) return "You drive this page";
  if (owner === undefined) return "Nobody's page: an agent takes it only by asking";
  return owner.startsWith("kw-")
    ? `The page of run ${owner.slice(3)}`
    : `The page of session ${owner.slice(3)}`;
}

/** A workspace's browser opens as the workspace's: it stays when the session ends. */
function sharedRef(ref: ScreenRef, shared: boolean): ScreenRef {
  if (!shared || "workspace" in ref.where) return ref;
  const ws = "run" in ref.where ? `run:${ref.where.run}` : `session:${ref.where.worker}`;
  return { ...ref, where: { project: ref.where.project, workspace: ws } };
}

/** The short line of a screen beside a session or a run; a press opens the browser in a panel. */
export function ScreenStatus(props: { screen: ScreenRef }) {
  const { view, conn } = useScreen(screenPath(props.screen.where, props.screen.plugin), "status");
  const s = screenStatusWords(view, conn);
  const pages = view.pages.length;
  return (
    <button
      type="button"
      class={`ls-chip t-${s.tone}`}
      data-plugin={props.screen.plugin}
      title={
        s.detail === undefined
          ? `Open the ${props.screen.title.toLowerCase()}`
          : `${s.detail}. Open the ${props.screen.title.toLowerCase()}`
      }
      onClick={() => openScreenWindow(sharedRef(props.screen, view.shared === true))}
    >
      <Icon name="globe" size={13} />
      <b>{props.screen.title}</b>
      <span class={`ls-state t-${s.tone}`}>{s.word}</span>
      {s.detail !== undefined ? <span class="ls-chip-detail">{s.detail}</span> : null}
      {pages > 1 ? <span class="ws-faint">{pages} pages</span> : null}
      <span class="ls-chip-open">Open</span>
    </button>
  );
}
