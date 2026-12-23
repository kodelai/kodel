/**
 * Narrow rich text (TASK-RDET part 1): the one filter of every text a plugin shows in the window — a step's status,
 * a tool's row in the feed, a check's verdict and what it waits for, the live status. A plugin builds a tree with the
 * `html` template of `@kodel-ai/plugin-api`; the node only checks it here, keeps the checked tree and its plain text in
 * the run's journal, and the window draws the tree with its own components (never as HTML). Terminals and agents get
 * the text.
 *
 * The tree `{ v: 1, nodes }` has its own version: a record whose tree has a `v` this kodel does not know is read as its
 * text. Pure: no DOM, no I/O.
 */
import type { LinkRule } from "./plugins/patterns";

export const RICH_VERSION = 1;

export const RICH_LIMITS = {
  /** Visible text, in graphemes; cut with "…". */
  graphemes: 300,
  /** The JSON of the tree; a larger one is dropped and the text stays. */
  treeBytes: 4 * 1024,
  /** Nested marks; deeper ones become their text. */
  depth: 4,
  links: 8,
  title: 200,
  href: 2048,
  /** The query of a `kodel://plugins/<id>/panels/<name>?…` link (a panel's `args`). */
  args: 2048,
} as const;

/** The tones of a badge. */
export const BADGE_TONES = ["ok", "bad", "wait", "run", "off"] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

/** Marks that hold text only. */
export const RICH_MARKS = ["b", "i", "code", "muted", "mono"] as const;
export type RichMark = (typeof RICH_MARKS)[number];

export type RichNode =
  | string
  | { k: RichMark; c: RichNode[]; title?: string }
  | { k: "badge"; tone: BadgeTone; c: RichNode[]; title?: string }
  | { k: "link"; href: string; c: RichNode[]; title?: string };

export interface RichTree {
  v: 1;
  nodes: RichNode[];
}

/** What is kept and drawn: the tree (absent when only the text may be shown) and its plain text. */
export interface RichText {
  tree?: RichTree;
  text: string;
}

/** Where the links of a plugin's text may lead. */
export interface LinkPolicy {
  /** The plugin whose text it is: `kodel://plugins/<its id>/…` only. */
  plugin: string;
  /** `permissions.links` as the person granted them. */
  links?: readonly LinkRule[];
  /** The plugin's options, for `{ option }` entries. */
  options?: Readonly<Record<string, unknown>>;
  /**
   * A text read back from the journal: its https links were checked when it was written, so any well-formed https
   * address stands (the plugin's permissions may have changed since, or be unknown to the reader).
   */
  stored?: true;
}

/** The result of a check: the text, or nothing to show; what was cut out, for the node's log. */
export interface RichCheck {
  rich?: RichText;
  /** Set when the input is not narrow rich text at all (a wrong type): the field is passed over. */
  invalid?: string;
  /** What was taken out (an unknown mark, a link that may not be, a cut). */
  dropped: string[];
}

// ------------------------------------------------------------------------------------------------- text

/**
 * Signs never shown: C0 and C1 controls, bidi controls and isolates, zero-width signs (ZWJ and ZWNJ are judged apart),
 * the BOM, the line and paragraph separators, and the tag block.
 */
const STRIP =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\udb40[\udc00-\udc7f]/g;
const JOINERS = /[\u200c\u200d]/;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * A text as the window may show it: no control, bidi or invisible sign; line breaks (and the separators) become spaces.
 * ZWJ and ZWNJ stay only inside a grapheme (an emoji sequence, a script that needs them), never on their own.
 */
export function cleanRichText(text: string): string {
  const spaced = text.replace(/[\t\n\r\u2028\u2029\u0085]/g, " ").replace(STRIP, "");
  if (!JOINERS.test(spaced)) return spaced;
  let out = "";
  for (const { segment } of segmenter.segment(spaced)) {
    // A joiner that ends its grapheme (or is one) joins nothing: it only hides a seam.
    out += segment.replace(/[\u200c\u200d]+$/, "");
  }
  return out;
}

const graphemes = (text: string): string[] => [...segmenter.segment(text)].map((s) => s.segment);

// ------------------------------------------------------------------------------------------------- links

const KODEL_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const SHORT_NAME = /^[a-z](?:[a-z0-9]|_(?!_)){0,31}$/;
const ARG_KEY = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * A `kodel://` link of a plugin's text, or why not. Only navigation inside the window, and only to: `changes`,
 * `files/<path>`, `checks/<id>`, `steps/<slug>` (of the run the text belongs to: the window resolves them there) and
 * `plugins/<this plugin>/panels/<name>?<args>`. Nothing is decoded: `%`, `\`, `.` and `..` segments, an empty segment
 * and any sign out of the plain set are refused, so no spelling reaches another place.
 */
export function checkKodelLink(
  href: string,
  plugin: string,
): { href: string } | { problem: string } {
  if (!href.startsWith("kodel://")) return { problem: "not a kodel:// link" };
  const rest = href.slice("kodel://".length);
  const q = rest.indexOf("?");
  const path = q < 0 ? rest : rest.slice(0, q);
  const query = q < 0 ? undefined : rest.slice(q + 1);
  const parts = path.split("/");
  if (!parts.every((p) => KODEL_SEGMENT.test(p) && p !== "." && p !== ".."))
    return { problem: "a kodel:// link of plain names only" };
  const [first, ...more] = parts;
  const ok =
    (first === "changes" && more.length === 0) ||
    (first === "files" && more.length >= 1) ||
    (first === "checks" && more.length === 1) ||
    (first === "steps" && more.length === 1) ||
    (first === "plugins" &&
      more.length === 3 &&
      more[0] === plugin &&
      more[1] === "panels" &&
      SHORT_NAME.test(more[2] ?? ""));
  if (!ok) return { problem: `kodel://${path} is not a place a plugin may link to` };
  if (query !== undefined) {
    if (first !== "plugins") return { problem: "only a panel takes arguments" };
    const args = parseLinkArgs(query);
    if ("problem" in args) return args;
  }
  return { href };
}

/** The arguments of a panel's link (`?check=lint&since=10`): names once each, values of plain text, 2 KB at most. */
export function parseLinkArgs(
  query: string,
): { args: Record<string, string> } | { problem: string } {
  if (query.length > RICH_LIMITS.args)
    return { problem: `the arguments are over ${RICH_LIMITS.args} bytes` };
  const args = new Map<string, string>();
  if (query === "") return { args: {} };
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    const key = eq < 0 ? pair : pair.slice(0, eq);
    if (!ARG_KEY.test(key)) return { problem: `${JSON.stringify(key)} is not an argument's name` };
    if (args.has(key)) return { problem: `the argument ${key} is given twice` };
    let value = "";
    try {
      value = decodeURIComponent((eq < 0 ? "" : pair.slice(eq + 1)).replace(/\+/g, " "));
    } catch {
      return { problem: `the argument ${key} is not encoded right` };
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
    if (/[\u0000-\u001f\u007f]/.test(value))
      return { problem: `the argument ${key} holds a control sign` };
    args.set(key, value);
  }
  return { args: Object.fromEntries(args) };
}

/** The host and path prefix an option's value names (`github.example.com`, `https://git.example.com/team/`). */
function optionTarget(value: unknown): { host: string; path?: string } | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "")
    return undefined;
  const path = url.pathname === "/" ? undefined : url.pathname;
  return path === undefined ? { host: url.hostname } : { host: url.hostname, path };
}

/**
 * An https link of a plugin's text, rebuilt, or why not. Read as a browser reads it (WHATWG `URL`): https only, no
 * user or password, the default port, a host without a trailing dot (after IDNA and lower case), at most 2048 signs,
 * no white space or backslash anywhere; then allowed only by `permissions.links` (exact host, path prefix).
 */
export function checkHttpsLink(
  href: string,
  policy: LinkPolicy,
): { href: string } | { problem: string } {
  if (href.length > RICH_LIMITS.href) return { problem: "the link is too long" };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused here.
  if (/[\s\u0000-\u001f\u007f\\]/.test(href))
    return { problem: "the link holds white space or a backslash" };
  if (!/^https:\/\//i.test(href)) return { problem: "only https links" };
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { problem: "not an address" };
  }
  if (url.protocol !== "https:") return { problem: "only https links" };
  if (url.username !== "" || url.password !== "")
    return { problem: "a link with a user or a password" };
  if (url.port !== "") return { problem: "a link to another port" };
  if (url.hostname === "" || url.hostname.endsWith(".")) return { problem: "not a host name" };
  if (policy.stored === true) return { href: url.toString() };
  const allowed = (policy.links ?? []).some((rule) => {
    if ("option" in rule) {
      const t = optionTarget(policy.options?.[rule.option]);
      return (
        t !== undefined &&
        t.host === url.hostname &&
        (t.path === undefined || url.pathname.startsWith(t.path))
      );
    }
    if (rule.host !== url.hostname) return false;
    return "any_path" in rule || url.pathname.startsWith(rule.path);
  });
  if (!allowed)
    return { problem: `${url.hostname} is not a host the plugin may link to (permissions.links)` };
  return { href: url.toString() };
}

/** A link of a plugin's text, checked: `kodel://` or https by its permissions. */
export function checkRichLink(
  href: string,
  policy: LinkPolicy,
): { href: string } | { problem: string } {
  if (href.startsWith("kodel:") || /^kodel:/i.test(href))
    return checkKodelLink(href, policy.plugin);
  return checkHttpsLink(href, policy);
}

/** A text that reads as an address: the window shows the link's own host instead when they differ. */
const LOOKS_LIKE_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/:?#]|$)/i;

function addressHost(text: string): string | undefined {
  const t = text.trim();
  if (!LOOKS_LIKE_ADDRESS.test(t)) return undefined;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------------------------------------- the tree

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The plain text of a tree (what terminals and agents get). */
export function richPlainText(nodes: readonly RichNode[]): string {
  let out = "";
  for (const n of nodes) out += typeof n === "string" ? n : richPlainText(n.c);
  return out;
}

interface Walk {
  policy: LinkPolicy;
  dropped: string[];
  links: number;
  /** Nodes visited: a pathological input is not walked forever. */
  budget: number;
}

function walk(value: unknown, depth: number, w: Walk): RichNode[] {
  if (w.budget <= 0) return [];
  w.budget -= 1;
  if (typeof value === "string") {
    const t = cleanRichText(value);
    return t === "" ? [] : [t];
  }
  if (Array.isArray(value)) return value.flatMap((v) => walk(v, depth, w));
  if (!isRecord(value)) {
    if (value !== null && value !== undefined) w.dropped.push(`a ${typeof value} in the text`);
    return [];
  }
  const children = walk(value.c, depth + 1, w);
  const k = value.k;
  const known = k === "badge" || k === "link" || (RICH_MARKS as readonly unknown[]).includes(k);
  if (!known) {
    w.dropped.push(`the mark ${JSON.stringify(k)}`);
    return children;
  }
  if (depth >= RICH_LIMITS.depth) {
    w.dropped.push(`marks deeper than ${RICH_LIMITS.depth}`);
    return children;
  }
  if (children.length === 0) return [];
  const title =
    typeof value.title === "string"
      ? cleanRichText(value.title).slice(0, RICH_LIMITS.title)
      : undefined;
  const withTitle = <T extends object>(n: T): T => (title ? { ...n, title } : n);
  if ((RICH_MARKS as readonly unknown[]).includes(k))
    return [withTitle({ k: k as RichMark, c: children })];
  if (k === "badge") {
    if (!(BADGE_TONES as readonly unknown[]).includes(value.tone)) {
      w.dropped.push(`a badge of the tone ${JSON.stringify(value.tone)}`);
      return children;
    }
    return [withTitle({ k: "badge" as const, tone: value.tone as BadgeTone, c: children })];
  }
  if (k === "link") {
    if (typeof value.href !== "string") {
      w.dropped.push("a link without an address");
      return children;
    }
    if (w.links >= RICH_LIMITS.links) {
      w.dropped.push(`links past ${RICH_LIMITS.links}`);
      return children;
    }
    const checked = checkRichLink(value.href, w.policy);
    if ("problem" in checked) {
      w.dropped.push(`a link: ${checked.problem}`);
      return children;
    }
    w.links += 1;
    // A text that reads as an address must be the link's own: else the window shows where it really goes.
    const shown = addressHost(richPlainText(children));
    let c = children;
    if (shown !== undefined && !checked.href.startsWith("kodel:")) {
      const real = new URL(checked.href).hostname;
      if (shown !== real) {
        w.dropped.push(`a link whose text names ${shown} but leads to ${real}`);
        c = [checked.href];
      }
    }
    return [withTitle({ k: "link" as const, href: checked.href, c })];
  }
  return children;
}

/** Cut the tree to `max` graphemes of text, "…" (one of them) at the cut. */
function cut(nodes: RichNode[], max: number): { nodes: RichNode[]; cut: boolean } {
  if (graphemes(richPlainText(nodes)).length <= max) return { nodes, cut: false };
  let left = max - 1;
  let done = false;
  const go = (list: RichNode[]): RichNode[] => {
    const out: RichNode[] = [];
    for (const n of list) {
      if (done) break;
      if (typeof n === "string") {
        const g = graphemes(n);
        if (g.length < left) {
          left -= g.length;
          out.push(n);
        } else {
          out.push(`${g.slice(0, left).join("")}…`);
          done = true;
        }
        continue;
      }
      const c = go(n.c);
      if (c.length > 0) out.push({ ...n, c });
    }
    return out;
  };
  return { nodes: go(nodes), cut: true };
}

/** Join neighbouring strings, so the tree is as small as it reads. */
function merge(nodes: RichNode[]): RichNode[] {
  const out: RichNode[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (typeof n === "string" && typeof last === "string") out[out.length - 1] = last + n;
    else out.push(typeof n === "string" ? n : { ...n, c: merge(n.c) });
  }
  return out;
}

/**
 * Check what a plugin gave as narrow rich text: a tree `{ v: 1, nodes }` (what the `html` template builds) or a plain
 * string (text, never markup). Everything outside the set is taken out quietly (`dropped`, for the node's log); a value
 * of another type, or a tree of a version this kodel does not read, is `invalid` (the field is passed over). An empty
 * result is no text at all.
 */
export function checkRich(input: unknown, policy: LinkPolicy): RichCheck {
  const dropped: string[] = [];
  let source: unknown;
  if (typeof input === "string") source = [input];
  else if (isRecord(input) && input.v === RICH_VERSION && Array.isArray(input.nodes))
    source = input.nodes;
  else if (isRecord(input) && "v" in input)
    return {
      invalid: `rich text of version ${JSON.stringify(input.v)} this kodel does not read`,
      dropped,
    };
  else return { invalid: "not rich text: a string or the tree of the html template", dropped };
  const w: Walk = { policy, dropped, links: 0, budget: 10_000 };
  let nodes = merge(walk(source, 0, w));
  if (w.budget <= 0) dropped.push("a tree too large to read whole");
  const c = cut(nodes, RICH_LIMITS.graphemes);
  if (c.cut) dropped.push(`text past ${RICH_LIMITS.graphemes} graphemes`);
  nodes = c.nodes;
  const text = richPlainText(nodes);
  if (text.trim() === "") return { dropped };
  const tree: RichTree = { v: 1, nodes };
  const plain = nodes.every((n) => typeof n === "string");
  if (!plain && new TextEncoder().encode(JSON.stringify(tree)).length > RICH_LIMITS.treeBytes) {
    dropped.push(`a tree over ${RICH_LIMITS.treeBytes} bytes: kept as text`);
    return { rich: { text }, dropped };
  }
  return { rich: plain ? { text } : { tree, text }, dropped };
}

/**
 * Redact a checked text before it is kept: the rule is applied to the plain text, where a secret split across marks is
 * whole again. If it changed anything, the tree is not kept at all (the window draws the text). A link whose address
 * holds a secret is dropped and its text stays.
 */
export function redactRich(rich: RichText, redact: (text: string) => string): RichText {
  const text = redact(rich.text);
  if (text !== rich.text || rich.tree === undefined) return { text };
  let changed = false;
  const go = (nodes: RichNode[]): RichNode[] =>
    nodes.flatMap((n): RichNode[] => {
      if (typeof n === "string") return [n];
      if (
        n.k === "link" &&
        (redact(n.href) !== n.href || (n.title && redact(n.title) !== n.title))
      ) {
        changed = true;
        return go(n.c);
      }
      if (n.title && redact(n.title) !== n.title) {
        changed = true;
        const { title: _t, ...rest } = n;
        return [{ ...rest, c: go(n.c) } as RichNode];
      }
      return [{ ...n, c: go(n.c) } as RichNode];
    });
  const nodes = merge(go(rich.tree.nodes));
  return changed ? { tree: { v: 1, nodes }, text } : rich;
}

/**
 * A kept text as this kodel reads it back: the tree when its version is one it knows and it checks, else the text.
 * Records written by a later kodel (another `v`) or edited by hand read as their text.
 */
export function readRich(value: unknown, plugin: string): RichText | undefined {
  if (!isRecord(value) || typeof value.text !== "string") return undefined;
  const text = cleanRichText(value.text).slice(0, RICH_LIMITS.graphemes * 8);
  const tree = value.tree;
  if (!isRecord(tree) || tree.v !== RICH_VERSION) return { text };
  const checked = checkRich(tree, { plugin, stored: true });
  return checked.rich?.tree === undefined ? { text } : { tree: checked.rich.tree, text };
}
