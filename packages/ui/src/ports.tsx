/** @jsxImportSource preact */
/**
 * The ports of a workspace (TASK-WS, `docs/workspaces.md`, "Ports"), in its Workspace window: one line per forwarded
 * port, with who may open it (the person only, or anyone with its link), Open, Copy and Close. The agent opens a port;
 * what is done with it is the person's. A workspace with no port shows no section.
 */
import { ApiError, type ForwardItemView, type ForwardVia } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { copyText } from "./github-sign-in";
import type { Platform } from "./platform";
import {
  forwardState,
  forwardsOf,
  forwardTitle,
  ownerLink,
  PORT_PREVIEW_NOTE,
} from "./ports-model";

const REFRESH_MS = 10_000;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PortsSection(props: { project: string; workspace: string | undefined }) {
  const api = useClient();
  const platform = usePlatform();
  const [list, setList] = useState<ForwardItemView[] | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let alive = true;
    setList(undefined);
    setHidden(false);
    const read = () =>
      api.forwards(props.project).then(
        (all) => {
          if (alive) setList(all);
        },
        // A node that forwards no port (an older one, the demo): no section at all. A read that failed on the way is
        // tried again at the next refresh.
        (e: unknown) => {
          if (alive && e instanceof ApiError && e.status === 404) setHidden(true);
        },
      );
    void read();
    const timer = setInterval(() => void read(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, props.project]);
  if (hidden || props.workspace === undefined) return null;
  const shown = forwardsOf(list ?? [], props.workspace);
  if (shown.length === 0) return null;
  const replace = (f: ForwardItemView) =>
    setList((old) => (old ?? []).map((x) => (x.id === f.id ? f : x)));
  const nodeAddress =
    platform.remoteNode ?? (location.protocol.startsWith("http") ? location.origin : undefined);
  return (
    <div class="wh-ports" id="wh-ports">
      <div class="wh-ports-head">
        <b>Ports</b>
        <span class="ws-faint">{shown.length}</span>
      </div>
      <div class="wh-plist">
        {shown.map((f) => (
          <PortRow
            key={f.id}
            forward={f}
            remote={platform.remoteNode}
            project={props.project}
            opener={ownerLink(nodeAddress, f)}
            openForward={platform.openForward}
            onLink={() => api.forwardLink(f.id, props.project)}
            onShare={async () => {
              const url = await api.shareForward(f.id, props.project);
              replace({ ...f, visibility: "public" });
              return url;
            }}
            onUnshare={async () => replace(await api.unshareForward(f.id, props.project))}
            onClose={async () => replace(await api.closeForward(f.id, props.project))}
          />
        ))}
      </div>
    </div>
  );
}

const ICON_OPEN = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5" />
  </svg>
);
const ICON_COPY = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
    <path d="M10.5 3.5V3H3v7.5h.5" />
  </svg>
);
const ICON_COPIED = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="m3.5 8.5 3 3 6-7" />
  </svg>
);
const ICON_CLOSE = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
);

function PortRow(props: {
  forward: ForwardItemView;
  remote: string | undefined;
  project: string;
  opener: string | undefined;
  openForward: Platform["openForward"];
  onLink(): Promise<{ url: string; local: boolean; via?: ForwardVia }>;
  onShare(): Promise<string>;
  onUnshare(): Promise<void>;
  onClose(): Promise<void>;
}) {
  const f = props.forward;
  const state = forwardState(f);
  const running = f.status === "open";
  const shared = f.visibility === "public";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [link, setLink] = useState<string | undefined>(undefined);
  const [preview, setPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState<string | undefined>(undefined);
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const open = () =>
    act(async () => {
      const { url, local, via } = await props.onLink();
      setPreview(via === "path");
      if (props.openForward !== undefined) {
        await props.openForward({ project: props.project, id: f.id, url, local });
        return;
      }
      if (!local) {
        throw new Error(
          "This port opens on the node's machine, or from the desktop app connected to this node.",
        );
      }
      // A login link is good once for a minute: opened at once, and shown in case the browser kept the tab from
      // opening. `noopener` makes `window.open` answer null even when the tab opened: the opener is cut by hand.
      const tab = window.open(url, "_blank");
      if (tab === null) setLink(url);
      else tab.opener = null;
    });
  // The person's own link is the node's opener (a paired device opens it); anyone's is the share, the same each time.
  const copyable = shared || props.opener !== undefined;
  const copy = () =>
    act(async () => {
      const text = shared ? await props.onShare() : props.opener;
      if (text === undefined) return;
      // Over plain HTTP the browser has no Clipboard API: the link is shown to copy by hand where nothing else works.
      if (!(await copyText(text))) {
        setManual(text);
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  const share = () =>
    act(async () => {
      await props.onShare();
    });
  return (
    <div class="wh-port" data-forward={f.id} data-status={f.status}>
      <div class="wh-prow">
        <span class={`ws-src-dot ${running ? "t-ok" : ""}`} title={state.tip} />
        <span class="wh-pname" title={state.tip}>
          {forwardTitle(f)}
        </span>
        <span class="wh-mono ws-faint">:{f.port}</span>
        <span class="ws-sp" />
        <fieldset class="ws-seg wh-pseg" aria-label="Who opens it" disabled={busy || !running}>
          <button
            type="button"
            aria-pressed={!shared}
            title="Only you. The link for anyone pauses; close the port to revoke it"
            data-who="me"
            onClick={() => {
              if (shared) void act(props.onUnshare);
            }}
          >
            Me
          </button>
          <button
            type="button"
            aria-pressed={shared}
            class={shared ? "wh-pub" : undefined}
            title="Anyone who has the link"
            data-who="anyone"
            onClick={() => {
              if (!shared) void share();
            }}
          >
            Anyone
          </button>
        </fieldset>
        <button
          type="button"
          class="wh-pic"
          title="Open"
          aria-label="Open"
          data-act="open"
          disabled={busy || !running}
          onClick={() => void open()}
        >
          {ICON_OPEN}
        </button>
        <button
          type="button"
          class="wh-pic"
          title={copied ? "Copied" : shared ? "Copy the link for anyone" : "Copy your link"}
          aria-label="Copy link"
          data-act="copy"
          disabled={busy || !running || !copyable}
          onClick={() => void copy()}
        >
          {copied ? ICON_COPIED : ICON_COPY}
        </button>
        <button
          type="button"
          class="wh-pic"
          title={running ? "Close the port" : "Remove"}
          aria-label="Close the port"
          data-act="close"
          disabled={busy}
          onClick={() => void act(props.onClose)}
        >
          {ICON_CLOSE}
        </button>
      </div>
      {props.remote !== undefined && props.openForward === undefined && running ? (
        <p class="ws-faint wh-note">
          It opens in a browser of the node's machine ({props.remote}).
        </p>
      ) : null}
      {problem !== undefined ? <p class="ws-bad wh-note">{problem}</p> : null}
      {preview ? (
        <p class="ws-faint wh-note" data-preview="1">
          {PORT_PREVIEW_NOTE}
        </p>
      ) : null}
      {manual !== undefined ? (
        <p class="wh-note" data-manual="1">
          Copy: <code class="wh-plink">{manual}</code>
        </p>
      ) : null}
      {link !== undefined ? (
        <p class="wh-note">
          The browser did not open a tab:{" "}
          <a href={link} target="_blank" rel="noopener noreferrer">
            open the port
          </a>{" "}
          (the link works once, for a minute).
        </p>
      ) : null}
    </div>
  );
}
