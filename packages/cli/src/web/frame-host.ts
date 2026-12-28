/**
 * The frame host of a plugin's page (TASK-RDET part 3; the spike: docs/plans/plugin_api_changes.md, section 11). The
 * window never points a frame at a plugin's page: it fetches the page through the API, as it fetches everything, and
 * hands it to this host in a sandboxed frame (`sandbox="allow-scripts"`, no `allow-same-origin`: an opaque origin).
 * The host writes the page with Kodel's styles (the kit) and the bridge (`kodel.connect`) in front of it, under its own
 * policy:
 *
 * - no network at all (`connect-src 'none'`, nothing loaded by address but the host itself), no forms, no `<base>`, no
 *   frames of its own; the window's exact `frame-src` keeps the frame from navigating itself anywhere else;
 * - the session's cookie is `SameSite=Strict`: what the frame would load by address goes without it, so a page
 *   reaches no data but what the window gives it through the bridge.
 *
 * The host also shows a document an agent wrote (`{ t: "document" }`, an HTML file of an automation's start). That one
 * runs no script at all: it goes into a frame inside the host with an empty `sandbox`, with no kit and no bridge.
 *
 * The page is one self-contained HTML file; the window checks every message of the bridge (the frame it came from, its
 * shape, its pace).
 */

/**
 * The policy of the frame: what a plugin's page may do. `ancestors` is who may frame it: the node's own page
 * (`'self'`), or the desktop's window, which serves the host on a scheme of its own (`apps/desktop/src-tauri/frame/`).
 */
export const frameCsp = (ancestors: string): string =>
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${ancestors}; sandbox allow-scripts`;

export const FRAME_CSP = frameCsp("'self'");

/** The desktop window's origin on macOS and Linux (Tauri's `tauri://localhost`): the one ancestor of its frames. */
export const DESKTOP_FRAME_CSP = frameCsp("tauri://localhost");

/** The styles a page may use (`kit: 1`): the window's look in the frame, by classes. */
export const KIT_CSS = `
:root { color-scheme: light dark; --k-text: #1c1b19; --k-muted: #8f8b84; --k-line: #e8e5e0; --k-band: #f3f1ed;
  --k-ok: #2f9e5b; --k-bad: #d8453b; --k-wait: #c9781a; --k-run: #3f7fe0;
  --k-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --k-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; }
:root[data-theme="dark"] { --k-text: #ededee; --k-muted: #86868c; --k-line: #232326; --k-band: #151517;
  --k-ok: #4cc38a; --k-bad: #ff6b5f; --k-wait: #f0a04b; --k-run: #6aa1ff; }
html, body { margin: 0; padding: 0; background: transparent; color: var(--k-text); font: 13px/1.5 var(--k-sans); }
body { padding: 8px 10px; }
a { color: var(--k-run); cursor: pointer; }
code, .k-mono { font-family: var(--k-mono); font-size: 0.92em; }
code { padding: 0 3px; border-radius: 3px; background: var(--k-band); }
.k-muted { color: var(--k-muted); }
.k-badge { display: inline-block; padding: 0 6px; border: 1px solid currentColor; border-radius: 9px; font-size: 0.85em; }
.k-badge--ok { color: var(--k-ok); } .k-badge--bad { color: var(--k-bad); } .k-badge--wait { color: var(--k-wait); }
.k-badge--run { color: var(--k-run); } .k-badge--off { color: var(--k-muted); }
.k-row { display: flex; gap: 8px; align-items: center; padding: 4px 0; border-bottom: 1px solid var(--k-line); }
.k-list { list-style: none; margin: 0; padding: 0; }
`;

/**
 * The bridge, as the page sees it: `kodel.connect({ kit })` answers the app once the window said hello. Every
 * message goes to the window and comes from it only (`event.source === parent`).
 */
const BRIDGE = `(() => {
  const P = window.parent;
  let seq = 0;
  const waiting = new Map();
  const onData = [];
  const onTheme = [];
  let hello;
  const ready = new Promise((r) => { hello = r; });
  let last;
  addEventListener("message", (e) => {
    if (e.source !== P || typeof e.data !== "object" || e.data === null) return;
    const m = e.data;
    if (m.t === "hello") hello(m);
    else if (m.t === "data") { last = m.data; for (const f of onData) try { f(m.data); } catch (x) { console.error(x); } }
    else if (m.t === "theme") { document.documentElement.dataset.theme = m.theme; for (const f of onTheme) try { f(m.theme); } catch (x) { console.error(x); } }
    else if (m.t === "result" && waiting.has(m.id)) { waiting.get(m.id)(m.answer); waiting.delete(m.id); }
  });
  const send = (m) => P.postMessage(m, "*");
  const kodel = Object.freeze({
    async connect(o) {
      send({ t: "connect", kit: Number(o && o.kit) || 1 });
      const h = await ready;
      document.documentElement.dataset.theme = h.theme;
      return Object.freeze({
        kit: h.kit,
        args: Object.freeze({ ...(h.args || {}) }),
        theme: h.theme,
        onData(f) { onData.push(f); if (last !== undefined) f(last); },
        onTheme(f) { onTheme.push(f); },
        callTool(name, args) {
          const id = ++seq;
          return new Promise((r) => { waiting.set(id, r); send({ t: "call", id, tool: String(name), args: args || {} }); });
        },
        openLink(url) { send({ t: "open", url: String(url) }); },
        setTitle(text) { send({ t: "title", text: String(text) }); },
        hide() { send({ t: "hide" }); },
        show() { send({ t: "show" }); },
        resize(h) { send({ t: "resize", h: Number(h) }); },
      });
    },
  });
  Object.defineProperty(window, "kodel", { value: kodel, writable: false, configurable: false });
  new ResizeObserver(() => send({ t: "size", h: document.documentElement.scrollHeight })).observe(document.documentElement);
})();`;

/** What stands before a document: its own `<!doctype>` comes too late to count, so this one does. */
const DOCUMENT_HEAD = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:">`;

/**
 * The host: asks the window for the page (again every 200 ms for 10 s, until it comes), takes it once, and writes it
 * with the kit and the bridge in its head. What
 * it writes runs under this document's policy (`FRAME_CSP`), which a `<meta>` of the page can only narrow.
 */
export const FRAME_HOST_JS = `(() => {
  let done = false;
  addEventListener("message", (e) => {
    if (done || e.source !== window.parent || typeof e.data !== "object" || e.data === null) return;
    if ((e.data.t !== "page" && e.data.t !== "document") || typeof e.data.html !== "string") return;
    done = true;
    clearInterval(ask);
    if (e.data.t === "document") {
      const inner = document.createElement("iframe");
      inner.setAttribute("sandbox", "");
      inner.referrerPolicy = "no-referrer";
      inner.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;color-scheme:light";
      // The sandbox alone stops scripts; the policy says it a second time, before anything of the document.
      // A link away would leave an error in place of the document; as a new window the sandbox refuses it quietly.
      // The parser runs nothing.
      const doc = new DOMParser().parseFromString(e.data.html, "text/html");
      for (const a of doc.querySelectorAll("a[href], area[href]")) {
        const to = a.getAttribute("href");
        // A place in the document itself: by its full address, as "#x" alone is read against the host's.
        if (to.startsWith("#")) { a.setAttribute("href", "about:srcdoc" + to); a.removeAttribute("target"); }
        else a.setAttribute("target", "_blank");
      }
      inner.srcdoc = ${JSON.stringify(DOCUMENT_HEAD)} + doc.documentElement.outerHTML;
      document.body.append(inner);
      return;
    }
    const head = "<style>" + ${JSON.stringify(KIT_CSS)} + "</style><script>" + ${JSON.stringify(BRIDGE)} + "<\\/script>";
    const html = e.data.html;
    const m = /<head[^>]*>/i.exec(html);
    const page = m ? html.slice(0, m.index + m[0].length) + head + html.slice(m.index + m[0].length) : "<!doctype html><html><head>" + head + "</head><body>" + html + "</body></html>";
    document.open();
    document.write(page);
    document.close();
  });
  // Asked again until the page comes: the window may not listen yet when this runs (the script is inline). It takes
  // the first ask only.
  const hello = () => window.parent.postMessage({ t: "host" }, "*");
  let tries = 0;
  const ask = setInterval(() => (++tries > 50 ? clearInterval(ask) : hello()), 200);
  hello();
})();`;

/**
 * The host's document: its script inline, as nothing else may run in it. WebKit takes `'self'` of a sandboxed
 * document for its opaque origin, so a script loaded by address from the host itself would not run there.
 */
export const FRAME_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><script>${FRAME_HOST_JS}</script></head><body></body></html>
`;
