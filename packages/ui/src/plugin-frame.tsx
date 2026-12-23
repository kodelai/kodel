/** @jsxImportSource preact */
/**
 * A plugin's page in a place of the window (TASK-RDET part 3). The frame is sandboxed (`allow-scripts` only: an opaque
 * origin) and loads the node's frame host, never the page by address; the page comes through the API and is handed
 * to the host. The frame loads when it comes into sight (12 at most at once) and goes when it leaves it; on WebKit
 * only when the person opens it. Every message of it is checked (`frames-model.ts`); a frame that floods is unloaded.
 * Its caption always names the plugin: the frame is the plugin's, not Kodel's.
 */
import { checkHttpsLink } from "@kodel-ai/pipeline-core";
import type { PlacePage, RunPlaceView } from "@kodel-ai/pipeline-core/plugins";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import {
  clampHeight,
  FrameBudget,
  FramePace,
  framesOnlyOnOpen,
  frameTitle,
  KIT,
  MIN_HEIGHT,
  readFrameMessage,
  viewsOff,
} from "./frames-model";
import { confirmLinkText, kodelPlace } from "./rich-text-model";

/** The live frames of this page. */
const budget = new FrameBudget();
let frameSeq = 0;

const storage = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

const theme = (): "light" | "dark" =>
  globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";

export function PluginFrame(props: {
  project: string;
  runId: string;
  place: Pick<RunPlaceView, "plugin" | "plugin_title" | "place" | "name" | "title">;
  step?: string;
  /** A panel's arguments (`kodel://…/panels/<name>?args`). */
  args?: Record<string, string>;
  onKodelLink?: (href: string) => void;
}) {
  const platform = usePlatform();
  const api = useClient();
  const { place } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const owner = useRef({});
  const [id] = useState(() => `f${++frameSeq}`);
  const [visible, setVisible] = useState(false);
  const [opened, setOpened] = useState(
    () => !framesOnlyOnOpen(globalThis.navigator?.userAgent ?? ""),
  );
  const [live, setLive] = useState(false);
  const [height, setHeight] = useState(MIN_HEIGHT * 4);
  const [hidden, setHidden] = useState(false);
  const [title, setTitle] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);
  const off = viewsOff(storage());

  // In sight or not: a frame out of sight goes, and gives its place back.
  useEffect(() => {
    const el = wrap.current;
    if (el === null || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => setVisible(entries.some((e) => e.isIntersecting)),
      {
        rootMargin: "200px",
      },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const me = owner.current;
    if (!visible || !opened || off || platform.pluginFrames !== true || note !== undefined) {
      budget.give(me);
      setLive(false);
      return;
    }
    if (!budget.take(me)) {
      setLive(false);
      return;
    }
    setLive(true);
    return () => budget.give(me);
  }, [visible, opened, off, platform.pluginFrames, note]);

  useEffect(() => {
    if (!live) return;
    const pace = new FramePace();
    let page: PlacePage | undefined;
    let hiddenAt = 0;
    let asked = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    // The page's data again every 30 s while it is shown: the journal's news and the live layer of `refresh`.
    const sendData = () =>
      api
        .placeData(props.runId, place.plugin, place.place, place.name, props.step, props.project)
        .then((data) => post({ t: "data", data }))
        .catch(() => undefined);
    const post = (m: unknown) => frame.current?.contentWindow?.postMessage(m, "*");
    const unload = (why: string) => {
      setNote(why);
      setLive(false);
    };
    const onMessage = (e: MessageEvent) => {
      if (frame.current === null || e.source !== frame.current.contentWindow) return;
      if (!pace.ok(e.data)) return unload("Unloaded: the page sent too much.");
      const m = readFrameMessage(e.data);
      if (m === undefined) return;
      switch (m.t) {
        case "host":
          // The host asks once for the page; a second ask is the page posing as the host.
          if (asked) return;
          asked = true;
          void api
            .placePage(props.runId, place.plugin, place.place, place.name, props.project)
            .then((p) => {
              if (p.kit > KIT) return unload("This page needs a newer Kodel.");
              page = p;
              post({ t: "page", html: p.html });
            })
            .catch(() => unload("The page could not be loaded."));
          return;
        case "connect":
          if (m.kit > KIT) return unload("This page needs a newer Kodel.");
          post({ t: "hello", kit: KIT, theme: theme(), args: props.args ?? {} });
          void sendData();
          if (poll === undefined) poll = setInterval(() => void sendData(), 30_000);
          return;
        case "call":
          void api
            .placeCall(
              props.runId,
              place.plugin,
              {
                tool: m.tool,
                args: m.args,
                frame: id,
                ...(props.step === undefined ? {} : { step: props.step }),
              },
              props.project,
            )
            .then(
              (answer) => post({ t: "result", id: m.id, answer }),
              (error: unknown) =>
                post({
                  t: "result",
                  id: m.id,
                  answer: { code: "PLUGIN_FAILED", message: String(error) },
                }),
            );
          return;
        case "open": {
          if (m.url.startsWith("kodel:")) {
            if (kodelPlace(m.url, place.plugin) !== undefined) props.onKodelLink?.(m.url);
            return;
          }
          const options: Record<string, unknown> = page?.link_options ?? {};
          const checked = checkHttpsLink(m.url, {
            plugin: place.plugin,
            links: page?.links ?? [],
            options,
          });
          if ("problem" in checked) return;
          // The person reads the whole address before a page outside opens.
          if (confirm(confirmLinkText(checked.href)))
            window.open(checked.href, "_blank", "noopener,noreferrer");
          return;
        }
        case "title":
          setTitle(frameTitle(m.text));
          return;
        case "hide":
        case "show": {
          // Flapping is not followed: a quarter of a second between changes at least.
          const now = Date.now();
          if (now - hiddenAt < 250) return;
          hiddenAt = now;
          setHidden(m.t === "hide");
          return;
        }
        case "resize":
        case "size":
          setHeight(clampHeight(place.place, m.h));
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (poll !== undefined) clearInterval(poll);
    };
  }, [live, api, props.runId, props.project, props.step, props.args, props.onKodelLink, place, id]);

  if (platform.pluginFrames !== true) return null;
  const caption = (
    <div class="pf-cap">
      <span class="pf-title">{title ?? place.title}</span>
      <span class="pf-by">{place.plugin_title}</span>
    </div>
  );
  return (
    <div ref={wrap} class={`pf pf--${place.place}${hidden ? " pf-hidden" : ""}`}>
      {caption}
      {off ? (
        <div class="pf-note">Plugin pages are off on this device.</div>
      ) : note !== undefined ? (
        <div class="pf-note">{note}</div>
      ) : !opened ? (
        <button type="button" class="pf-open" onClick={() => setOpened(true)}>
          Show the page of {place.plugin_title}
        </button>
      ) : live ? (
        <iframe
          ref={frame}
          class="pf-frame"
          title={`${place.plugin_title}: ${title ?? place.title}`}
          sandbox="allow-scripts"
          src="/frame.html"
          referrerpolicy="no-referrer"
          style={{ height: `${hidden ? 0 : height}px` }}
        />
      ) : (
        <div class="pf-wait" style={{ height: `${height}px` }} />
      )}
    </div>
  );
}
