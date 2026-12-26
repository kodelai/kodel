/** @jsxImportSource preact */
/**
 * An HTML file an agent wrote, shown as a page. Nobody watched it being written, so it gets no more than a picture
 * does: the frame host (`packages/cli/src/web/frame-host.ts`) puts it in a frame of its own with an empty `sandbox`,
 * where the browser runs no script, sends no form and opens no window, under a policy with no network.
 */
import { useEffect, useRef } from "preact/hooks";
import { usePlatform } from "./context";

export function HtmlPreview(props: { html: string; name: string }) {
  const platform = usePlatform();
  const frame = useRef<HTMLIFrameElement>(null);
  const { html } = props;
  useEffect(() => {
    // The host asks until it is answered; it takes one page, so another file is another frame (`key`).
    const onMessage = (e: MessageEvent) => {
      const to = frame.current?.contentWindow;
      if (to === null || to === undefined || e.source !== to) return;
      if ((e.data as { t?: unknown } | null)?.t !== "host") return;
      to.postMessage({ t: "document", html }, "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html]);
  return (
    <iframe
      ref={frame}
      class="au-page"
      id="ws-artifact-page"
      title={props.name}
      sandbox="allow-scripts"
      src={platform.frameUrl ?? "/frame.html"}
      referrerpolicy="no-referrer"
    />
  );
}
