/**
 * The `html` template: narrow rich text written as a line of HTML, built into the tree Kodel keeps and draws itself
 * (`{ v: 1, nodes }`). Kodel checks the tree again; what this builds is only ever data, never HTML in the window.
 *
 * The set: `<b>`, `<i>`, `<code>`, `<a href>`, and `<span>` with the classes `k-badge k-badge--{ok,bad,wait,run,off}`,
 * `k-muted`, `k-mono`; the attributes `class`, `title`, `href`. Anything else is taken out quietly: an unknown tag
 * keeps its text, `script`, `style` and the like lose it too.
 *
 * What a `${value}` may be, by where it stands:
 * - in text: a string or a number is text (escaped: `<` stays `<`); a tree of this template, or a list of them, is
 *   put in as it is;
 * - in `href`: the whole value of the attribute, nothing beside it (`href="${url}"`); Kodel checks it by
 *   `permissions.links`;
 * - in `class` and `title`: text, and a class must end up one of the set;
 * - in a tag's name or between attributes: an error.
 *
 * `kodel-plugin-host` answers a plugin's import with a copy of this file and of `icons.ts`, written into it by
 * `node scripts/plugin-host-api.mjs --write` (a test fails until it is): they import nothing but types of `types.ts`.
 */

import type { BadgeTone, Rich, RichNode } from "./types";

const MARK = "\u0000";
const isRich = (v: unknown): v is Rich =>
  typeof v === "object" &&
  v !== null &&
  (v as { v?: unknown }).v === 1 &&
  Array.isArray((v as { nodes?: unknown }).nodes);

/** HTML-escape a text (for a string you put together yourself; `html` escapes what it is given anyway). */
// biome-ignore lint/suspicious/noShadowRestrictedNames: `escape` is the name the plugin api gives it
export function escape(text: string): string {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/** Decode the entities of a static part. Only complete ones (`&lt;`); a bad number is U+FFFD. */
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
    if (body[0] !== "#") return NAMED[body.toLowerCase()] ?? whole;
    const n =
      body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number(body.slice(1));
    if (!Number.isFinite(n) || n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff))
      return "\ufffd";
    return String.fromCodePoint(n);
  });
}

/** Tags whose content is never text. */
const DROP_CONTENT = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "noscript",
]);
const CLASSES = /^(k-badge|k-badge--(ok|bad|wait|run|off)|k-muted|k-mono)$/;

interface Open {
  tag: string;
  attrs: Map<string, string>;
  children: (RichNode | Rich)[];
}

/** Build the node of a closed element, or its children when the element is not in the set. */
function close(el: Open): (RichNode | Rich)[] {
  const c = mergeText(el.children.flatMap((x) => (isRich(x) ? [...x.nodes] : [x])) as RichNode[]);
  if (DROP_CONTENT.has(el.tag)) return [];
  const title = el.attrs.get("title");
  const t = title === undefined ? {} : { title };
  if (el.tag === "b" || el.tag === "i" || el.tag === "code") return [{ k: el.tag, c, ...t }];
  if (el.tag === "a") {
    const href = el.attrs.get("href");
    return href === undefined ? c : [{ k: "link", href, c, ...t }];
  }
  if (el.tag === "span") {
    const classes = (el.attrs.get("class") ?? "")
      .split(/\s+/)
      .filter((x) => x !== "" && CLASSES.test(x));
    const tone = classes.find((x) => x.startsWith("k-badge--"))?.slice("k-badge--".length);
    if (classes.includes("k-badge") && tone !== undefined)
      return [{ k: "badge", tone: tone as BadgeTone, c, ...t }];
    if (classes.includes("k-muted")) return [{ k: "muted", c, ...t }];
    if (classes.includes("k-mono")) return [{ k: "mono", c, ...t }];
    return c;
  }
  return c;
}

/** The text of a value put in the text of the template, or the trees it holds. */
function inText(value: unknown): (RichNode | Rich)[] {
  if (value === null || value === undefined || value === false) return [];
  if (isRich(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(inText);
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint")
    return [String(value)];
  if (typeof value === "boolean") return [String(value)];
  throw new TypeError(`html: a ${typeof value} cannot stand in text`);
}

/** Narrow rich text from a line of HTML (see the module's comment). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Rich {
  // One string with a mark per value: the parser sees where each value stands.
  let src = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) src += `${MARK}${i}${MARK}${strings[i + 1] ?? ""}`;
  const valueAt = (token: string): unknown => values[Number(token)];
  const root: Open = { tag: "#root", attrs: new Map(), children: [] };
  const stack: Open[] = [root];
  const top = () => stack[stack.length - 1] as Open;
  const pushText = (raw: string) => {
    // A static text is decoded; a value goes in as it is, never read as HTML.
    const parts = raw.split(new RegExp(`${MARK}(\\d+)${MARK}`));
    parts.forEach((part, i) => {
      if (i % 2 === 1) top().children.push(...inText(valueAt(part)));
      else if (part !== "") top().children.push(decode(part));
    });
  };
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      pushText(src.slice(i));
      break;
    }
    if (lt > i) pushText(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks where a value stands
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*|\u0000\d+\u0000)/.exec(src.slice(lt));
    if (m === null) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    if (m[2]?.startsWith(MARK)) throw new TypeError("html: a value cannot stand in a tag's name");
    const tag = (m[2] as string).toLowerCase();
    let j = lt + m[0].length;
    const attrs = new Map<string, string>();
    // Attributes, until `>`.
    for (;;) {
      const ws = /^[\s/]*/.exec(src.slice(j));
      j += ws?.[0].length ?? 0;
      if (j >= src.length || src[j] === ">") break;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks where a value stands
      const a = /^([^\s=>/"'\u0000]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>"'`=<]+)))?/.exec(
        src.slice(j),
      );
      if (a === null) {
        if (src[j] === MARK) throw new TypeError("html: a value cannot stand between attributes");
        j += 1;
        continue;
      }
      j += a[0].length;
      const name = (a[1] as string).toLowerCase();
      const raw = a[3] ?? a[4] ?? a[5] ?? "";
      if (name !== "href" && name !== "class" && name !== "title") continue;
      const parts = raw.split(new RegExp(`${MARK}(\\d+)${MARK}`));
      if (name === "href") {
        // The whole value, nothing beside it: an address is never put together from pieces.
        if (parts.length === 3 && parts[0] === "" && parts[2] === "") {
          const v = valueAt(parts[1] as string);
          if (typeof v === "string") attrs.set("href", v);
        } else if (parts.length === 1) attrs.set("href", decode(raw));
        continue;
      }
      const value = parts
        .map((p, k) => (k % 2 === 1 ? String(valueAt(p) ?? "") : decode(p)))
        .join("");
      attrs.set(name, value);
    }
    i = j < src.length ? j + 1 : src.length;
    if (m[1] === "/") {
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at > 0) {
        while (stack.length > at) {
          const el = stack.pop() as Open;
          top().children.push(...close(el));
        }
      }
      continue;
    }
    const selfClosing =
      src[j - 1] === "/" || ["br", "img", "hr", "input", "meta", "link", "wbr"].includes(tag);
    if (selfClosing) {
      if (tag === "br") top().children.push(" ");
      continue;
    }
    if (DROP_CONTENT.has(tag)) {
      // Its content is never text: skip to its end tag.
      const end = src.toLowerCase().indexOf(`</${tag}`, i);
      i = end < 0 ? src.length : src.indexOf(">", end) + 1 || src.length;
      continue;
    }
    stack.push({ tag, attrs, children: [] });
  }
  while (stack.length > 1) {
    const el = stack.pop() as Open;
    top().children.push(...close(el));
  }
  const nodes: RichNode[] = [];
  for (const n of root.children) {
    if (isRich(n)) nodes.push(...n.nodes);
    else nodes.push(n);
  }
  return Object.freeze({ v: 1 as const, nodes: mergeText(nodes) });
}

function mergeText(nodes: RichNode[]): RichNode[] {
  const out: RichNode[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (typeof n === "string" && typeof last === "string") out[out.length - 1] = last + n;
    else out.push(n);
  }
  return out;
}
