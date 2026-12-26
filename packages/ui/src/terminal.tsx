/** @jsxImportSource preact */
/**
 * A person's shells in a workspace (TASK-7GGE, `docs/workspaces.md`, "Terminal"): the Terminal window of a workspace,
 * a tab per shell. A shell runs on the node, in the workspace's folder and sandbox, and outlives the window: closing
 * the panel leaves it running, and the next look shows its screen as it is. × on a tab ends it.
 */

import type { WorkspaceTerminalEnd, WorkspaceTerminalView } from "@kodel-ai/node-client";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { Icon } from "./icons";
import type { VoiceSocket } from "./platform";
import {
  EXTRA_KEYS,
  type ExtraKey,
  extraKeyBytes,
  shellStateWords,
  shellTitle,
  TERMINAL_REFRESH_MS,
  terminalErrorWords,
  withCtrl,
} from "./terminal-model";
import { useWide } from "./wide";

type Listed = WorkspaceTerminalView[] | { error: string } | undefined;

/** The body of the Terminal window of a workspace: its shells as tabs, and the one shown. */
export function TerminalPanel(props: { project: string; ws: string }) {
  const api = useClient();
  const platform = usePlatform();
  const [listed, setListed] = useState<Listed>();
  const [shown, setShown] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [unreachable, setUnreachable] = useState(false);
  const load = () =>
    api.workspaceTerminals(props.ws, props.project).then(
      (list) => {
        setUnreachable(false);
        setListed(list);
        return list;
      },
      (error: Error) => {
        // A node that does not answer for a moment (a restart) leaves the shells as they were shown: they run on.
        setListed((before) => {
          if (Array.isArray(before)) {
            setUnreachable(true);
            return before;
          }
          return { error: terminalErrorWords(error) };
        });
        return undefined;
      },
    );

  const open = async () => {
    setOpening(true);
    setProblem(undefined);
    try {
      const size = sizeGuess();
      const { terminal } = await api.openWorkspaceTerminal(props.ws, size, props.project);
      await load();
      setShown(terminal.id);
    } catch (error) {
      setProblem(terminalErrorWords(error as Error));
    } finally {
      setOpening(false);
    }
  };

  const close = async (id: string) => {
    await api.closeWorkspaceTerminal(props.ws, id, props.project).catch((error: Error) => {
      setProblem(terminalErrorWords(error));
    });
    const list = await load();
    if (shown === id) {
      setShown(list?.filter((t) => t.state === "running" || t.state === "starting").at(-1)?.id);
    }
  };

  useEffect(() => {
    let gone = false;
    setShown(undefined);
    // A shell is opened by a person's press (Terminal, New shell), never by a window that comes back with the page.
    void load().then((list) => {
      if (gone || list === undefined) return;
      const live = list.filter((t) => t.state === "running" || t.state === "starting").at(-1);
      if (live !== undefined) setShown(live.id);
    });
    // A shell ends without this window (`exit`, its folder gone): the tabs are read again now and then.
    const every = setInterval(() => void load(), TERMINAL_REFRESH_MS);
    return () => {
      gone = true;
      clearInterval(every);
    };
  }, [props.project, props.ws]);

  if (platform.voiceSocket === undefined) {
    return <p class="ws-faint tf-small">This window cannot reach a shell of the node.</p>;
  }
  if (listed === undefined) return <p class="ws-faint tf-small">Reading the shells…</p>;
  if ("error" in listed) return <p class="tm-error">{listed.error}</p>;
  const current =
    listed.find((t) => t.id === shown) ??
    listed.filter((t) => t.state === "running" || t.state === "starting").at(-1);
  return (
    <div class="tm-panel" id="tm-panel">
      <div class="tm-tabs" role="tablist">
        {listed.map((t, i) => (
          <div class={`tm-tab${t.id === current?.id ? " on" : ""}`} key={t.id} data-terminal={t.id}>
            <button
              type="button"
              role="tab"
              aria-selected={t.id === current?.id}
              class="tm-tab-name"
              title={t.name}
              onClick={() => setShown(t.id)}
            >
              {shellTitle(i)}
              {shellStateWords(t) ? <span class="tm-state">{shellStateWords(t)}</span> : null}
            </button>
            <button
              type="button"
              class="tm-tab-x"
              aria-label={`Close ${shellTitle(i)}`}
              title="End this shell"
              onClick={() => void close(t.id)}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        <button
          type="button"
          class="ws-chip tm-new"
          id="tm-new"
          disabled={opening}
          onClick={() => void open()}
        >
          <Icon name="plus" size={12} />
          {opening ? "Opening…" : "New shell"}
        </button>
      </div>
      {problem ? <p class="tm-error">{problem}</p> : null}
      {unreachable ? (
        <p class="tm-error" role="status">
          The node does not answer. The shells run on; this window reconnects when it is back.
        </p>
      ) : null}
      {current === undefined ? (
        <div class="tm-empty">
          <p>A shell runs in this workspace's folder, in its sandbox, as its agents do.</p>
          <button
            type="button"
            class="ws-btn"
            id="tm-open"
            disabled={opening}
            onClick={() => void open()}
          >
            {opening ? "Opening…" : "Open a shell"}
          </button>
        </div>
      ) : (
        <ShellView
          key={current.id}
          project={props.project}
          ws={props.ws}
          shell={current}
          onEnded={() => void load()}
        />
      )}
    </div>
  );
}

/** A shell whose socket closed with no end is reached again this often, this many times (a minute). */
const RECONNECT_MS = 2_000;
const RECONNECT_TRIES = 30;
/** The most of the keys one message carries. */
const SEND_PIECE = 64 * 1024;

/** What the window's terminal holds before it is measured: the node's first screen, set right at the first fit. */
const sizeGuess = () => ({ cols: 100, rows: 30 });

const cssVar = (name: string, fallback: string): string => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value === "" ? fallback : value;
};

/**
 * xterm.js, loaded when a shell is first shown. Its npm files are CommonJS that Node cannot import by name, so a host
 * that imports `@kodel-ai/ui` under Node (a server rendering nothing) must not load them; a bundler takes their ES
 * modules.
 */
type Xterm = {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
  WebglAddon: typeof import("@xterm/addon-webgl").WebglAddon;
};
let xtermLoad: Promise<Xterm> | undefined;
const loadXterm = (): Promise<Xterm> => {
  xtermLoad ??= Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-webgl"),
  ]).then(([x, f, w]) => ({
    Terminal: x.Terminal,
    FitAddon: f.FitAddon,
    WebglAddon: w.WebglAddon,
  }));
  return xtermLoad;
};

/** One shell on the screen: xterm.js over the node's WebSocket of the shell. */
function ShellView(props: {
  project: string;
  ws: string;
  shell: WorkspaceTerminalView;
  onEnded: () => void;
}) {
  const api = useClient();
  const platform = usePlatform();
  const host = useRef<HTMLDivElement>(null);
  const [conn, setConn] = useState<"connecting" | "open" | "closed">("connecting");
  const [end, setEnd] = useState<WorkspaceTerminalEnd>();
  const [round, setRound] = useState(0);
  /** The id of the shell whose terminal is made: the socket waits for it. */
  const [made, setMade] = useState<string>();
  const tries = useRef(0);
  /** The shell's state as the list read it last: a shell closed from another window is not reconnected to. */
  const stateNow = useRef(props.shell.state);
  stateNow.current = props.shell.state;
  // A shell that ends while it is shown keeps its screen until its tab is closed: its last words are read there.
  const shownLive = useRef(props.shell.state === "running" || props.shell.state === "starting");
  const live = shownLive.current;

  /** The terminal of this shell: made once and kept through every reconnect, so an outage leaves its screen. */
  const termRef = useRef<
    { term: Terminal; fit: FitAddon; send: (bytes: Uint8Array) => void } | undefined
  >(undefined);
  /** A phone has no Esc, Tab, Ctrl or arrows: a bar of them under the screen. */
  const phone = !useWide();
  /** Ctrl of the bar, held for the next key typed on the keyboard. */
  const [ctrl, setCtrl] = useState(false);
  const ctrlRef = useRef(false);
  ctrlRef.current = ctrl;
  /** The socket of this connection; keys and resizes go to whichever is open. */
  const socketRef = useRef<VoiceSocket | undefined>(undefined);

  useEffect(() => {
    const el = host.current;
    if (el === null || !live) return;
    let gone = false;
    let undo: (() => void) | undefined;
    loadXterm().then(
      (x) => {
        if (!gone) undo = makeTerminal(x, el);
      },
      () => setConn("closed"),
    );
    return () => {
      gone = true;
      undo?.();
    };
  }, [props.shell.id]);

  const makeTerminal = (
    { Terminal, FitAddon, WebglAddon }: Xterm,
    el: HTMLDivElement,
  ): (() => void) => {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: cssVar("--mono", "monospace"),
      fontSize: 13,
      scrollback: 5000,
      allowProposedApi: false,
      theme: {
        background: cssVar("--term-bg", "#111214"),
        foreground: cssVar("--term-fg", "#e6e6e6"),
        cursor: cssVar("--term-fg", "#e6e6e6"),
        selectionBackground: cssVar("--term-select", "#3a3d45"),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    // WebGL draws with no inline styles, which the page's policy refuses; where it cannot start, xterm's own DOM.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // the DOM renderer stays
    }
    try {
      fit.fit();
    } catch {
      // a hidden panel has no size yet: the observer fits it once it has one
    }
    const encoder = new TextEncoder();
    const send = (bytes: Uint8Array) => {
      const ws = socketRef.current;
      if (ws === undefined || ws.readyState !== 1) return;
      // A long paste goes in pieces: the desktop carries at most 256 KiB in one message.
      for (let at = 0; at < bytes.length; at += SEND_PIECE) {
        ws.send(bytes.slice(at, at + SEND_PIECE).buffer);
      }
    };
    termRef.current = { term, fit, send };
    const typed = term.onData((data) => {
      if (!ctrlRef.current) {
        send(encoder.encode(data));
        return;
      }
      ctrlRef.current = false;
      setCtrl(false);
      send(encoder.encode(withCtrl(data)));
    });
    const binary = term.onBinary((data) => {
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
      send(bytes);
    });
    const sized = term.onResize(() => {
      const ws = socketRef.current;
      if (ws !== undefined && ws.readyState === 1)
        ws.send(JSON.stringify({ t: "resize", cols: term.cols, rows: term.rows }));
    });
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // not laid out
      }
    });
    observer.observe(el);
    setMade(props.shell.id);
    return () => {
      observer.disconnect();
      typed.dispose();
      binary.dispose();
      sized.dispose();
      termRef.current = undefined;
      term.dispose();
    };
  };

  useEffect(() => {
    const held = termRef.current;
    const openSocket = platform.voiceSocket;
    if (held === undefined || openSocket === undefined || !live) return;
    const { term } = held;
    const ws = openSocket(
      api.workspaceTerminalPath(
        props.ws,
        props.shell.id,
        { cols: term.cols, rows: term.rows },
        props.project,
      ),
    );
    socketRef.current = ws;
    ws.binaryType = "arraybuffer";
    setConn("connecting");
    setEnd(undefined);
    let ended = false;
    let fresh = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    ws.onopen = () => {
      tries.current = 0;
      setConn("open");
      ws.send(JSON.stringify({ t: "resize", cols: term.cols, rows: term.rows }));
      term.focus();
    };
    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        // The holder sends its screen again to each new connection: what the old one showed goes first.
        if (fresh) {
          fresh = false;
          if (round > 0) term.reset();
        }
        term.write(new Uint8Array(event.data));
        return;
      }
      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as WorkspaceTerminalEnd;
        if (msg.t === "end") {
          ended = true;
          term.options.disableStdin = true;
          setEnd(msg);
          props.onEnded();
        }
      } catch {
        // not a message of the node
      }
    };
    ws.onclose = () => {
      if (socketRef.current === ws) socketRef.current = undefined;
      setConn("closed");
      // Closed with no end of the shell: the node went away (a restart). The shell runs on; the window tries again.
      const running = stateNow.current === "running" || stateNow.current === "starting";
      if (!ended && running && tries.current < RECONNECT_TRIES) {
        tries.current++;
        retry = setTimeout(() => {
          if (stateNow.current === "running" || stateNow.current === "starting")
            setRound((n) => n + 1);
        }, RECONNECT_MS);
      }
    };
    return () => {
      if (retry !== undefined) clearTimeout(retry);
      if (socketRef.current === ws) socketRef.current = undefined;
      ws.onclose = null;
      ws.close();
    };
  }, [props.project, props.ws, props.shell.id, round, made]);

  if (!live) {
    return (
      <div class="tm-empty">
        <p>{shellStateWords(props.shell) ?? "Ended"}. Its screen is gone with it.</p>
      </div>
    );
  }
  return (
    <div class="tm-shell">
      {conn === "closed" ? (
        <div class="tm-bar" role="status">
          <span>
            {end === undefined
              ? tries.current < RECONNECT_TRIES
                ? "Disconnected from the shell: connecting again."
                : "Disconnected from the shell."
              : end.exit_code === undefined
                ? "The shell ended."
                : `The shell ended with exit code ${end.exit_code}.`}
          </span>
          {end === undefined && props.shell.state === "running" ? (
            <button
              type="button"
              class="ws-chip"
              onClick={() => {
                tries.current = 0;
                setRound((n) => n + 1);
              }}
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
      <div class="tm-screen" ref={host} />
      {phone && conn === "open" ? (
        <div class="tm-keys" role="toolbar" aria-label="Keys a phone's keyboard lacks">
          {EXTRA_KEYS.map((k) => (
            <button
              key={k.key}
              type="button"
              class={k.key === "ctrl" ? (ctrl ? "tm-key ctrl on" : "tm-key ctrl") : "tm-key"}
              title={k.title}
              aria-pressed={k.key === "ctrl" ? ctrl : undefined}
              // The keyboard stays open: the press does not take the focus from the terminal.
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pressKey(k.key)}
            >
              {k.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );

  function pressKey(key: ExtraKey) {
    if (key === "ctrl") {
      setCtrl((on) => !on);
      return;
    }
    const held = termRef.current;
    if (held === undefined) return;
    const bytes = extraKeyBytes(key, {
      applicationCursor: held.term.modes.applicationCursorKeysMode,
    });
    // Ctrl held and a key of the bar: Ctrl applies to it as to a typed one (Ctrl+/ is a control code too).
    const sent = ctrlRef.current ? withCtrl(bytes) : bytes;
    if (ctrlRef.current) setCtrl(false);
    held.send(new TextEncoder().encode(sent));
  }
}
