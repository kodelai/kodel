/**
 * What the window does with each message of one live frame of a plugin's page (TASK-RDET part 3), as a list of steps
 * for `plugin-frame.tsx` to carry out. Pure: the frame, the API and the clock come from outside, so every rule the
 * window holds a page to is tested without a page (the host asked for once, the kit, the links, the flapping, the
 * flood).
 */
import { checkHttpsLink } from "@kodel-ai/pipeline-core";
import type { PlaceKind, PlacePage } from "@kodel-ai/pipeline-core/plugins";
import { clampHeight, FramePace, frameTitle, KIT, readFrameMessage } from "./frames-model";
import { kodelPlace } from "./rich-text-model";

/** Hide and show closer than this to the last change are not followed. */
export const FLAP_MS = 250;

export const FRAME_NOTES = {
  flood: "Unloaded: the page sent too much.",
  newer: "This page needs a newer Kodel.",
  failed: "The page could not be loaded.",
} as const;

/** One thing the window does for a frame. */
export type FrameStep =
  /** Fetch the page through the API, then hand it to `pageLoaded`. */
  | { do: "load_page" }
  /** Post this to the frame. */
  | { do: "post"; message: Record<string, unknown> }
  /** Send the page's data now, and every 30 s from then on (`poll`, once per frame). */
  | { do: "send_data"; poll: boolean }
  /** Call the plugin's read-only tool; the answer goes back as `{ t: "result", id, answer }`. */
  | { do: "call"; id: number; tool: string; args: Record<string, unknown> }
  /** A `kodel://` place of this plugin, inside the window. */
  | { do: "kodel_link"; href: string }
  /**
   * A web address the plugin may open (`permissions.links`, which the person granted with the plugin): it opens on the
   * person's click in the page, never on the page's own.
   */
  | { do: "open_link"; href: string }
  | { do: "title"; text: string | undefined }
  | { do: "hidden"; hidden: boolean }
  | { do: "height"; h: number }
  /** Take the frame down with this note. */
  | { do: "unload"; note: string };

export interface FrameSessionOptions {
  plugin: string;
  place: PlaceKind;
  /** A panel's arguments (`app.args`). */
  args?: Record<string, string>;
  theme: () => "light" | "dark";
  now?: () => number;
}

export class FrameSession {
  private readonly pace: FramePace;
  private readonly now: () => number;
  private asked = false;
  private polling = false;
  private hiddenAt: number | undefined;
  private page: PlacePage | undefined;

  constructor(private readonly options: FrameSessionOptions) {
    this.now = options.now ?? Date.now;
    this.pace = new FramePace(this.now);
  }

  /** A message the frame sent (its source already checked to be this frame). */
  receive(data: unknown): FrameStep[] {
    if (!this.pace.ok(data)) return [{ do: "unload", note: FRAME_NOTES.flood }];
    const m = readFrameMessage(data);
    if (m === undefined) return [];
    switch (m.t) {
      case "host":
        // The host asks once for the page; a second ask is the page posing as the host.
        if (this.asked) return [];
        this.asked = true;
        return [{ do: "load_page" }];
      case "connect": {
        if (m.kit > KIT) return [{ do: "unload", note: FRAME_NOTES.newer }];
        const poll = !this.polling;
        this.polling = true;
        return [
          {
            do: "post",
            message: {
              t: "hello",
              kit: KIT,
              theme: this.options.theme(),
              args: this.options.args ?? {},
            },
          },
          { do: "send_data", poll },
        ];
      }
      case "call":
        return [{ do: "call", id: m.id, tool: m.tool, args: m.args }];
      case "open":
        return this.open(m.url);
      case "title":
        return [{ do: "title", text: frameTitle(m.text) }];
      case "hide":
      case "show": {
        // Flapping is not followed: a quarter of a second between changes at least.
        const at = this.now();
        if (this.hiddenAt !== undefined && at - this.hiddenAt < FLAP_MS) return [];
        this.hiddenAt = at;
        return [{ do: "hidden", hidden: m.t === "hide" }];
      }
      case "resize":
      case "size":
        return [{ do: "height", h: clampHeight(this.options.place, m.h) }];
    }
  }

  /** The page the API answered for `load_page`. */
  pageLoaded(page: PlacePage): FrameStep[] {
    if (page.kit > KIT) return [{ do: "unload", note: FRAME_NOTES.newer }];
    this.page = page;
    return [{ do: "post", message: { t: "page", html: page.html } }];
  }

  pageFailed(): FrameStep[] {
    return [{ do: "unload", note: FRAME_NOTES.failed }];
  }

  private open(url: string): FrameStep[] {
    if (url.startsWith("kodel:")) {
      return kodelPlace(url, this.options.plugin) === undefined
        ? []
        : [{ do: "kodel_link", href: url }];
    }
    // Before the page came, the plugin's links are not known: nothing opens.
    const checked = checkHttpsLink(url, {
      plugin: this.options.plugin,
      links: this.page?.links ?? [],
      options: this.page?.link_options ?? {},
    });
    if ("problem" in checked) return [];
    return [{ do: "open_link", href: checked.href }];
  }
}
