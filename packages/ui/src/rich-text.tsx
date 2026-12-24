/** @jsxImportSource preact */
/**
 * Draws narrow rich text (`rich-text-model.ts`) with the window's own elements. A link to a page outside opens only
 * after the person confirms its whole address; a `kodel://` link is handed to `onKodelLink` (navigation inside the
 * window), or shown as text where the screen has none.
 */
import type { RichText as Kept } from "@kodel-ai/pipeline-core";
import type { JSX } from "preact";
import { type RichPart, richParts } from "./rich-text-model";

export function RichText(props: {
  /** As kept: the tree is checked again here (a source may be older or newer than this window). */
  value: Kept | { tree?: unknown; text: string } | undefined;
  /** The plugin whose text it is. */
  plugin: string;
  onKodelLink?: (href: string) => void;
  class?: string;
}) {
  if (props.value === undefined) return null;
  const list = richParts(props.value, props.plugin);
  if (list.length === 0) return null;
  return (
    <span class={`rt ${props.class ?? ""}`}>
      {list.map((p, i) => part(p, i, props.onKodelLink))}
    </span>
  );
}

function part(p: RichPart, key: number, onKodel?: (href: string) => void): JSX.Element | string {
  if (p.kind === "text") return p.text;
  const inner = p.parts.map((c, i) => part(c, i, onKodel));
  if (p.kind === "badge")
    return (
      <span key={key} class={`rt-badge rt-badge--${p.tone}`} title={p.title}>
        {inner}
      </span>
    );
  if (p.kind === "link") {
    if (p.target.kind === "kodel") {
      const href = p.target.href;
      return onKodel === undefined ? (
        <span key={key}>{inner}</span>
      ) : (
        <button
          key={key}
          type="button"
          class="rt-link rt-button"
          title={p.title}
          onClick={(e) => {
            e.stopPropagation();
            onKodel(href);
          }}
        >
          {inner}
        </button>
      );
    }
    const href = p.target.href;
    return (
      <a
        key={key}
        class="rt-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={p.title ?? href}
        onClick={(e) => {
          // A link inside a card's header is no click on the header: it does not fold the card. Its address is one the
          // person granted the plugin (`permissions.links`, checked when the text was read): it opens with no question.
          e.stopPropagation();
        }}
      >
        {inner}
      </a>
    );
  }
  const cls = { b: "rt-b", i: "rt-i", code: "rt-code", muted: "rt-muted", mono: "rt-mono" }[p.mark];
  return (
    <span key={key} class={cls} title={p.title}>
      {inner}
    </span>
  );
}
