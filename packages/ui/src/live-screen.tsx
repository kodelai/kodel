/** @jsxImportSource preact */
/**
 * The live screen of a plugin's sidecar beside an agent (`builtin: live_screen`, docs/plugins.md, "The screen"): its
 * frames while the window is open, its pages and address, what the agent does now, and the person taking it over.
 *
 * - Frames come only while this is shown; each is acknowledged once it is drawn, so a slow link slows the source.
 * - The person's input goes to the screen only while they drive it (Take control). Text goes as text (a hidden field's
 *   `input`), so a paste, a password manager and any keyboard layout reach it; keys that edit go as keys.
 * - Give back returns it to the agent, with a note; where the agent asked for the screen, the note answers it.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { usePlatform } from "./context";
import {
  applyScreenOut,
  EMPTY_SCREEN,
  keyOf,
  type ScreenIn,
  type ScreenOut,
  type ScreenView,
  screenPoint,
} from "./live-screen-model";
import type { VoiceSocket } from "./platform";

/** How often a screen that is not there is asked for again on its own, and how long between. */
const RETRIES = 20;
const RETRY_MS = 3_000;

export interface LiveScreenProps {
  /** The node's path of the screen's WebSocket. */
  path: string;
  title: string;
  /**
   * Called when the person gives the screen back, with their note and whether the agent had asked for it (a run answers
   * the agent's request with the note).
   */
  onGiveBack?: (note: string, asked: string | null) => Promise<void>;
}

export function LiveScreen(props: LiveScreenProps) {
  const platform = usePlatform();
  const [view, setView] = useState<ScreenView>(EMPTY_SCREEN);
  const [conn, setConn] = useState<"connecting" | "open" | "closed">("connecting");
  const [frame, setFrame] = useState<{ url: string; w: number; h: number; seq: number }>();
  const [big, setBig] = useState(false);
  const [giving, setGiving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);
  /** A person's Reconnect: the tries start again. */
  const [round, setRound] = useState(0);
  const socket = useRef<VoiceSocket | undefined>();
  const typing = useRef<HTMLTextAreaElement>(null);
  const [address, setAddress] = useState("");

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
    const ws = platform.voiceSocket(props.path);
    socket.current = ws;
    ws.onopen = () => {
      setConn("open");
      ws.send(JSON.stringify({ t: "watch", profile: "full" } satisfies ScreenIn));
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
        const url = `data:image/jpeg;base64,${msg.jpeg}`;
        setFrame({ url, w: msg.w, h: msg.h, seq: msg.seq });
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
  }, [props.path, attempt, round]);

  const active = view.pages.find((p) => p.id === view.active);
  useEffect(() => {
    setAddress(active?.url ?? "");
  }, [active?.url]);

  const driving = view.holder === "person";
  const input = (e: ScreenIn) => {
    if (driving) send(e);
  };

  const onClick = (e: MouseEvent) => {
    typing.current?.focus();
    if (!driving || frame === undefined) return;
    const p = screenPoint(e, e.currentTarget as HTMLElement, frame);
    if (p === undefined) return;
    const button = e.button === 1 ? "middle" : e.button === 2 ? "right" : "left";
    input({
      t: "input",
      e: { kind: "click", ...p, button, count: Math.min(3, Math.max(1, e.detail)) },
    });
  };
  const onWheel = (e: WheelEvent) => {
    if (!driving || frame === undefined) return;
    e.preventDefault();
    const p = screenPoint(e, e.currentTarget as HTMLElement, frame);
    if (p === undefined) return;
    input({ t: "input", e: { kind: "wheel", ...p, dy: Math.round(e.deltaY) } });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!driving) return;
    const key = keyOf(e);
    if (key === undefined) return;
    e.preventDefault();
    input({ t: "input", e: { kind: "key", key: key.key, mods: key.mods } });
  };
  const onInput = (e: Event) => {
    const field = e.currentTarget as HTMLTextAreaElement;
    const text = field.value;
    field.value = "";
    if (driving && text !== "") input({ t: "input", e: { kind: "text", text } });
  };

  const giveBack = async () => {
    const note = (giving ?? "").trim();
    const asked = view.handoff;
    setError(undefined);
    send({ t: "give", ...(note === "" ? {} : { note }) });
    setGiving(undefined);
    if (props.onGiveBack !== undefined) {
      try {
        await props.onGiveBack(note, asked);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const state =
    conn === "closed"
      ? "Off"
      : conn === "connecting"
        ? "Connecting"
        : driving
          ? "You"
          : view.busy !== null
            ? "Agent"
            : "Idle";

  return (
    <div class={`ls${big ? " ls-big" : ""}`} data-holder={view.holder} data-conn={conn}>
      <div class="ls-bar">
        <span class={`ls-state t-${driving ? "you" : conn === "open" ? "on" : "off"}`}>
          {state}
        </span>
        <span class="ls-title">{props.title}</span>
        <span class="ws-sp" />
        {conn === "open" ? (
          driving ? (
            <button
              type="button"
              class={`k-btn${giving === undefined ? " k-btn-primary" : ""}`}
              onClick={() => setGiving(giving === undefined ? "" : undefined)}
            >
              {giving === undefined ? "Give back" : "Cancel"}
            </button>
          ) : (
            <button type="button" class="k-btn" onClick={() => send({ t: "take" })}>
              Take control
            </button>
          )
        ) : conn === "closed" ? (
          <button
            type="button"
            class="k-btn"
            onClick={() => {
              setAttempt(0);
              setRound((n) => n + 1);
            }}
          >
            Reconnect
          </button>
        ) : null}
        <button
          type="button"
          class="k-btn ls-expand"
          title={big ? "Smaller" : "Larger"}
          onClick={() => setBig(!big)}
        >
          {big ? "⤡" : "⤢"}
        </button>
      </div>
      {view.handoff !== null && !driving ? (
        <div class="ls-ask" role="alert">
          <strong>The agent asks:</strong> {view.handoff}
        </div>
      ) : null}
      {giving !== undefined ? (
        <div class="ls-give">
          <label class="k-label" for="ls-note">
            Note for the agent
          </label>
          <textarea
            id="ls-note"
            class="k-input"
            rows={2}
            value={giving}
            placeholder="Signed in as admin; the export page is open"
            onInput={(e) => setGiving((e.currentTarget as HTMLTextAreaElement).value)}
          />
          <div class="ls-give-row">
            <span class="ls-warn">
              The agent works on in this browser and sees what the page shows.
            </span>
            <button type="button" class="k-btn k-btn-primary" onClick={() => void giveBack()}>
              Give back
            </button>
          </div>
        </div>
      ) : null}
      {error !== undefined ? <div class="warn-line">{error}</div> : null}
      {view.pages.length > 1 ? (
        <div class="ls-tabs" role="tablist">
          {view.pages.map((p) => (
            <button
              type="button"
              role="tab"
              key={p.id}
              aria-selected={p.id === view.active}
              class={`ls-tab${p.id === view.active ? " on" : ""}`}
              disabled={!driving}
              title={p.url ?? p.title}
              onClick={() => input({ t: "input", e: { kind: "page", id: p.id } })}
            >
              {p.title || p.url || "Page"}
            </button>
          ))}
        </div>
      ) : null}
      <form
        class="ls-address"
        onSubmit={(e) => {
          e.preventDefault();
          const url = address.trim();
          if (/^https?:\/\//i.test(url)) input({ t: "input", e: { kind: "navigate", url } });
        }}
      >
        <input
          class="k-input"
          aria-label="Address"
          value={address}
          readOnly={!driving}
          onInput={(e) => setAddress((e.currentTarget as HTMLInputElement).value)}
        />
      </form>
      <div
        class="ls-frame"
        role="application"
        aria-label={`${props.title}: the agent's screen`}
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
      >
        {frame === undefined ? (
          <div class="ls-empty">
            {conn === "closed"
              ? "No screen: the agent's session is not running, or its browser has not started."
              : "Waiting for the first picture…"}
          </div>
        ) : (
          <img
            src={frame.url}
            alt={active?.title ?? props.title}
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
                class="k-btn"
                onClick={() =>
                  view.dialog && send({ t: "dialog", id: view.dialog.id, accept: false })
                }
              >
                Cancel
              </button>
              <button
                type="button"
                class="k-btn k-btn-primary"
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
      {!driving && view.busy !== null ? (
        <div class="ls-busy">
          <span class="ls-dot" aria-hidden="true" />
          Agent: {view.busy}
        </div>
      ) : null}
      {driving ? (
        <div class="ls-give-row ls-login">
          {view.login !== undefined ? (
            <span class="ls-warn">
              {view.login.saved
                ? `Sign-in of ${view.login.domain} kept for this project: the next steps begin signed in.`
                : `Not kept: ${view.login.reason ?? "unknown"}`}
            </span>
          ) : (
            <span class="ls-warn">Keep this page's sign-in for the project's next steps.</span>
          )}
          <button type="button" class="k-btn" onClick={() => send({ t: "login" })}>
            Remember sign-in
          </button>
        </div>
      ) : null}
      {driving ? (
        <div class="ls-busy">
          Click the picture and type. The agent's browser calls wait until you give it back
          {view.idle_s !== undefined
            ? ` (or ${Math.round(view.idle_s / 60)} min without input)`
            : ""}
          .
        </div>
      ) : null}
    </div>
  );
}
