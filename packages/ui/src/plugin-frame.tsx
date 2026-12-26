/** @jsxImportSource preact */
/**
 * A plugin's page in a place of the window (TASK-RDET part 3). The frame is sandboxed (`allow-scripts` only: an opaque
 * origin) and loads the node's frame host, never the page by address; the page comes through the API and is handed
 * to the host. The frame loads when it comes into sight (12 at most at once) and goes when it leaves it; on WebKit
 * only when the person opens it. Every message of it is checked (`frames-model.ts`); a frame that floods is unloaded.
 * Its caption always names the plugin: the frame is the plugin's, not Kodel's.
 */
import type { RunPlaceView } from "@kodel-ai/pipeline-core/plugins";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { FrameSession, type FrameStep } from "./frame-session-model";
import { FrameBudget, framesOnlyOnOpen, MIN_HEIGHT, viewsOff } from "./frames-model";
import { confirmLinkText } from "./rich-text-model";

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

  // What changes between renders (a new `onKodelLink` each time, say) is read when it is used: the frame's session
  // lives as long as the frame, or a page could ask for the host again and a page in flight would be dropped.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    if (!live) return;
    const props = latest.current;
    const session = new FrameSession({
      plugin: place.plugin,
      place: place.place,
      ...(props.args === undefined ? {} : { args: props.args }),
      theme,
    });
    let poll: ReturnType<typeof setInterval> | undefined;
    let gone = false;
    const post = (m: unknown) => frame.current?.contentWindow?.postMessage(m, "*");
    // The page's data again every 30 s while it is shown: the journal's news and the live layer of `refresh`.
    const sendData = () =>
      api
        .placeData(props.runId, place.plugin, place.place, place.name, props.step, props.project)
        .then((data) => post({ t: "data", data }))
        .catch(() => undefined);
    const run = (steps: FrameStep[]) => {
      for (const step of steps) {
        if (gone) return;
        switch (step.do) {
          case "load_page":
            void api
              .placePage(props.runId, place.plugin, place.place, place.name, props.project)
              .then(
                (p) => run(session.pageLoaded(p)),
                () => run(session.pageFailed()),
              );
            break;
          case "post":
            post(step.message);
            break;
          case "send_data":
            void sendData();
            if (step.poll) poll = setInterval(() => void sendData(), 30_000);
            break;
          case "call":
            void api
              .placeCall(
                props.runId,
                place.plugin,
                {
                  tool: step.tool,
                  args: step.args,
                  frame: id,
                  ...(props.step === undefined ? {} : { step: props.step }),
                },
                props.project,
              )
              .then(
                (answer) => post({ t: "result", id: step.id, answer }),
                (error: unknown) =>
                  post({
                    t: "result",
                    id: step.id,
                    answer: { code: "PLUGIN_FAILED", message: String(error) },
                  }),
              );
            break;
          case "kodel_link":
            latest.current.onKodelLink?.(step.href);
            break;
          case "open_link": {
            // The address is one the person granted the plugin (`permissions.links`): no question. A click in the frame
            // activates this window too, so a page opens a link only on the person's click; where the browser cannot
            // say, the person reads the whole address first.
            const activation = (navigator as { userActivation?: { isActive: boolean } })
              .userActivation;
            if (
              activation === undefined ? confirm(confirmLinkText(step.href)) : activation.isActive
            )
              window.open(step.href, "_blank", "noopener,noreferrer");
            break;
          }
          case "title":
            setTitle(step.text);
            break;
          case "hidden":
            setHidden(step.hidden);
            break;
          case "height":
            setHeight(step.h);
            break;
          case "unload":
            gone = true;
            setNote(step.note);
            setLive(false);
            break;
        }
      }
    };
    const onMessage = (e: MessageEvent) => {
      if (frame.current === null || e.source !== frame.current.contentWindow) return;
      run(session.receive(e.data));
    };
    window.addEventListener("message", onMessage);
    return () => {
      gone = true;
      window.removeEventListener("message", onMessage);
      if (poll !== undefined) clearInterval(poll);
    };
  }, [
    live,
    api,
    place.plugin,
    place.place,
    place.name,
    id,
    props.runId,
    props.project,
    props.step,
  ]);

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
          src={platform.frameUrl ?? "/frame.html"}
          referrerpolicy="no-referrer"
          style={{ height: `${hidden ? 0 : height}px` }}
        />
      ) : (
        <div class="pf-wait" style={{ height: `${height}px` }} />
      )}
    </div>
  );
}
