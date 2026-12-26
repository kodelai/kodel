/**
 * Narrow rich text in the window (TASK-RDET part 1): what a plugin's status, tool row or verdict draws, as parts the
 * component renders with its own elements. Nothing here is HTML: a text is a text node, a link is an element whose
 * address was checked by the node and is checked again here, a badge has Kodel's look for a plugin's badge (unlike
 * the badges of Kodel's own verdicts).
 */
import {
  checkKodelLink,
  parseLinkArgs,
  type RichNode,
  type RichText,
  readRich,
} from "@kodel-ai/pipeline-core";

export type RichPart =
  | { kind: "text"; text: string }
  | { kind: "mark"; mark: "b" | "i" | "code" | "muted" | "mono"; title?: string; parts: RichPart[] }
  | {
      kind: "badge";
      tone: "ok" | "bad" | "wait" | "run" | "off";
      title?: string;
      parts: RichPart[];
    }
  | { kind: "link"; target: LinkTarget; title?: string; parts: RichPart[] };

/** Where a link leads: a page outside (opened after the person confirms the full address) or a place of the window. */
export type LinkTarget = { kind: "https"; href: string } | { kind: "kodel"; href: string };

function parts(nodes: readonly RichNode[]): RichPart[] {
  return nodes.map((n): RichPart => {
    if (typeof n === "string") return { kind: "text", text: n };
    const t = n.title === undefined ? {} : { title: n.title };
    if (n.k === "badge") return { kind: "badge", tone: n.tone, parts: parts(n.c), ...t };
    if (n.k === "link")
      return {
        kind: "link",
        target: n.href.startsWith("kodel://")
          ? { kind: "kodel", href: n.href }
          : { kind: "https", href: n.href },
        parts: parts(n.c),
        ...t,
      };
    return { kind: "mark", mark: n.k, parts: parts(n.c), ...t };
  });
}

/**
 * The parts of a kept text: its tree read again as this kodel reads it (an unknown version, a broken tree: the text
 * alone). `plugin` is the plugin whose text it is: its own `kodel://plugins/<id>` links only.
 */
export function richParts(value: RichText | unknown, plugin: string): RichPart[] {
  const r = readRich(value, plugin);
  if (r === undefined) return [];
  return r.tree === undefined ? [{ kind: "text", text: r.text }] : parts(r.tree.nodes);
}

/** What the person is asked before a page outside opens: the whole address, never the text of the link. */
export const confirmLinkText = (href: string): string =>
  `Open this address in your browser?\n\n${href}`;

/** A place of the window a `kodel://` link names (of the run the text belongs to). */
export type KodelPlace =
  | { kind: "changes" }
  | { kind: "file"; path: string }
  | { kind: "check"; id: string }
  | { kind: "step"; slug: string }
  | { kind: "panel"; plugin: string; name: string; args: Record<string, string> };

/** Where a `kodel://` link of `plugin`'s text leads, or undefined when it names no place it may. */
export function kodelPlace(href: string, plugin: string): KodelPlace | undefined {
  if ("problem" in checkKodelLink(href, plugin)) return undefined;
  const rest = href.slice("kodel://".length);
  const q = rest.indexOf("?");
  const [first, ...more] = (q < 0 ? rest : rest.slice(0, q)).split("/");
  if (first === "changes") return { kind: "changes" };
  if (first === "files") return { kind: "file", path: more.join("/") };
  if (first === "checks") return { kind: "check", id: more[0] as string };
  if (first === "steps") return { kind: "step", slug: more[0] as string };
  const args = q < 0 ? { args: {} } : parseLinkArgs(rest.slice(q + 1));
  if ("problem" in args) return undefined;
  return { kind: "panel", plugin: more[0] as string, name: more[2] as string, args: args.args };
}
