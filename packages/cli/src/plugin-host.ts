/**
 * `kodel-plugin-host`: the process a plugin runs in (TASK-PC62, docs/plans/plugin_design.md, "The plugin
 * process"). Kodel starts it with Node under `--permission`, the plugin's verified copy as the only
 * code it may read, and no variable of the plugin's own. It speaks JSON-RPC 2.0, one message per line, on stdin and
 * stdout.
 *
 * It imports nothing but `node:` modules and uses only erasable TypeScript, so Node runs this file as it
 * is in development and the build bundles it as `dist/kodel-plugin-host.js`.
 *
 * The protocol (part 3 of the plugin api): `setup(host)` registers handlers that get `(input, ctx)`, every call
 * carries the call id the node issued, `globalThis.fetch` is replaced before the plugin's code is imported and asks the
 * node (`host.fetch`), and the import of `@kodel-ai/plugin-api` is answered by this host.
 *
 * A sidecar (`sidecar` in the manifest, role `sidecar`) runs in this same host beside an agent's session: its `setup`
 * gets a `SidecarHost` (its tools, its `place`, the hooks of a step and of the end), and kodel tells it when a step
 * begins and ends (`sidecar.step.start`, `sidecar.step.end`) and when the session stops (`sidecar.stop`).
 *
 * argv: <entry file> <storage dir>
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

type Json = unknown;
type Handler = (...args: Json[]) => Promise<Json>;

/** The private protocol this host speaks with kodel (`PLUGIN_PROTOCOL` of `@kodel-ai/pipeline-core`). */
const PROTOCOL = 2;
const TASK_METHODS = [
  "resolveKey",
  "schema",
  "create",
  "get",
  "list",
  "update",
  "verify",
  "approve",
  "queryFields",
  "queryValues",
  "count",
];
const CODE_METHODS = [
  "resolveRepo",
  "defaultBranch",
  "findPr",
  "openPr",
  "getPr",
  "updatePr",
  "checks",
  "failedLogs",
  "rerunFailed",
  "ready",
  "merge",
];
/** Contract 2 adds `updatePr`; a code host written for contract 1 still starts, and that one call is refused. */
const CODE_OPTIONAL = ["updatePr"];
const MAX_LINE = 4 * 1024 * 1024;

// stdout is the protocol. Everything the plugin prints goes to stderr, which Kodel keeps as its log;
// a write to stdout that does not come from here is a protocol error, so it is sent to stderr too.
const out = process.stdout.write.bind(process.stdout);
const toErr = (...args: unknown[]): void => {
  process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" ")}\n`);
};
console.log = toErr;
console.info = toErr;
console.debug = toErr;
console.warn = toErr;
console.error = toErr;
console.trace = toErr;
(process.stdout as { write: unknown }).write = ((chunk: unknown, ...rest: unknown[]) =>
  process.stderr.write(chunk as string, ...(rest as []))) as unknown;

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const send = (message: Record<string, unknown>): void => {
  out(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};

const entry = process.argv[2];
const storageDir = process.argv[3] ?? "";
if (!entry) {
  toErr("kodel-plugin-host: no entry module given");
  process.exit(2);
}

const tasks = new Map<string, Handler>();
const code = new Map<string, Handler>();
const tools = new Map<string, Handler>();
const checkHandlers = new Map<string, Handler>();
const stepDefs = new Map<string, Record<string, unknown>>();
let declaredTools: string[] = [];
let declaredChecks: string[] = [];
let declaredSteps: string[] = [];
let stepsOff: string[] = [];
// Dynamic tools (part 8): the function that gives the list, and the `call` of each tool of the last list it gave.
let dynamicList: ((ctx: unknown) => unknown) | undefined;
let dynamicCalls = new Map<string, Handler>();
// Calls of the plugin to Kodel, by their string id; Kodel answers each on stdin.
const hostCalls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextHostCall = 1;

function askKodel(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const id = `h${nextHostCall++}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      if (!hostCalls.has(id)) return;
      hostCalls.delete(id);
      send({ method: "host.cancel", params: { id } });
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    hostCalls.set(id, {
      resolve: (v) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      reject: (e) => {
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    });
    send({ id, method, params });
  });
}

// ------------------------------------------------------------------------------------------------ the runtime

/** The error a plugin throws with a code, and the form Kodel's errors reach it in (`@kodel-ai/plugin-api`). */
class PluginError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly retryable?: boolean;
  constructor(
    code: string,
    message: string,
    options: { details?: Record<string, unknown>; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "PluginError";
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
    if (options.retryable !== undefined) this.retryable = options.retryable;
  }
}

function isPluginError(e: unknown, code?: string): e is PluginError {
  const c = (e as { code?: unknown } | null)?.code;
  return (
    e instanceof Error &&
    (e instanceof PluginError || typeof c === "string") &&
    (code === undefined || c === code)
  );
}

/** The mark of what `agentStep` makes, the same as `@kodel-ai/plugin-api`'s, so a step built by either is one. */
const AGENT_STEP = Symbol.for("kodel.plugin.agentStep");
const STEP_HOOKS = ["prompt", "checks", "onFail"] as const;

/** `agentStep(hooks)`: data the host reads, a mark and the hooks; the defaults are the node's. */
const agentStep = (def: Record<string, unknown>) =>
  Object.freeze({ ...def, base: "agent", [AGENT_STEP]: true });

const API_MODULE = Symbol.for("kodel.plugin-api");

/** Kodel's error, as a plugin sees it: a `PluginError` with Kodel's code. */
const kodelError = (error: unknown): PluginError => {
  const e = (error ?? {}) as { message?: unknown; data?: Record<string, unknown> };
  const data = (e.data ?? {}) as { code?: unknown; details?: unknown; retryable?: unknown };
  return new PluginError(
    typeof data.code === "string" ? data.code : "PLUGIN_FAILED",
    String(e.message ?? "kodel refused the call"),
    {
      ...(data.details && typeof data.details === "object"
        ? { details: data.details as Record<string, unknown> }
        : {}),
      ...(typeof data.retryable === "boolean" ? { retryable: data.retryable } : {}),
    },
  );
};

/** The call a piece of the plugin's code runs for: its id goes with every request it makes of the node. */
const currentCall = new AsyncLocalStorage<{ call: string }>();
let fetchInline = 2 * 1024 * 1024;
let fetchLimit = 10 * 1024 * 1024;

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

async function readBlob(
  call: string | undefined,
  blob: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const r = (await askKodel(
      "host.blob.get",
      { ...(call === undefined ? {} : { call }), blob, offset },
      signal,
    )) as { data?: unknown; next?: unknown };
    const part = Buffer.from(typeof r?.data === "string" ? r.data : "", "base64");
    parts.push(part);
    if (typeof r?.next !== "number") break;
    offset = r.next;
  }
  return Buffer.concat(parts);
}

/** `fetch` of a plugin whose network goes through the node: the same call, made by the node after its checks. */
async function kodelFetch(input: unknown, init?: Record<string, unknown>): Promise<Response> {
  const { auth, ...rest } = (init ?? {}) as { auth?: unknown } & Record<string, unknown>;
  const request = new Request(input as string, rest as RequestInit);
  const call = currentCall.getStore()?.call;
  if (call === undefined) {
    throw new PluginError(
      "PLUGIN_NETWORK_DENIED",
      "fetch runs only inside a call of kodel (a handler), not in setup or after its call ended",
    );
  }
  const signal = request.signal;
  if (signal.aborted) throw signal.reason;
  const bytes = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
  if (bytes !== undefined && bytes.length > fetchLimit) {
    throw new PluginError(
      "PLUGIN_RESPONSE_TOO_LARGE",
      `the body of a request is larger than ${fetchLimit / 1024 / 1024} MB`,
    );
  }
  const params: Record<string, unknown> = {
    ...(call === undefined ? {} : { call }),
    url: request.url,
    method: request.method,
    headers: headerPairs(request.headers),
    redirect: request.redirect,
    ...(typeof auth === "string" ? { auth } : {}),
  };
  if (bytes !== undefined) {
    if (bytes.length <= fetchInline) params.body = toBase64(bytes);
    else {
      let blob: string | undefined;
      for (let at = 0; at < bytes.length; at += fetchInline) {
        const r = (await askKodel(
          "host.blob.put",
          {
            ...(call === undefined ? {} : { call }),
            ...(blob === undefined ? {} : { blob }),
            data: toBase64(bytes.subarray(at, at + fetchInline)),
          },
          signal,
        )) as { blob?: unknown };
        blob = String(r?.blob ?? "");
      }
      params.body_blob = blob;
    }
  }
  let answer: Record<string, unknown>;
  try {
    answer = (await askKodel("host.fetch", params, signal)) as Record<string, unknown>;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    const e = error instanceof PluginError ? error : kodelError(error);
    // A request that failed on its way is what fetch throws for it everywhere: a TypeError.
    if (e.code === "PLUGIN_FAILED") throw new TypeError(e.message, { cause: e });
    throw e;
  }
  const status = Number(answer.status);
  const body =
    typeof answer.body_blob === "string"
      ? await readBlob(call, answer.body_blob, signal)
      : Buffer.from(typeof answer.body === "string" ? answer.body : "", "base64");
  const nullBody = [101, 103, 204, 205, 304].includes(status) || request.method === "HEAD";
  const headers = new Headers();
  for (const pair of Array.isArray(answer.headers) ? answer.headers : []) {
    const [k, v] = pair as [unknown, unknown];
    if (typeof k === "string" && typeof v === "string") {
      try {
        headers.append(k, v);
      } catch {
        // a header the Response cannot carry (set-cookie): left out, as fetch does
      }
    }
  }
  const response = new Response(nullBody ? null : new Uint8Array(body), {
    status,
    statusText: typeof answer.status_text === "string" ? answer.status_text : "",
    headers,
  });
  Object.defineProperty(response, "url", { value: String(answer.url ?? request.url) });
  Object.defineProperty(response, "redirected", { value: answer.redirected === true });
  return response;
}

function headerPairs(headers: Headers): [string, string][] {
  const pairs: [string, string][] = [];
  headers.forEach((value, key) => {
    pairs.push([key, value]);
  });
  return pairs;
}

// BEGIN plugin-api helpers: written by `node scripts/plugin-host-api.mjs --write` from packages/plugin-api/src
// (types.ts, icons.ts, html.ts); never edit it by hand.

/**
 * Narrow rich text: the tree the `html` template builds (`{ v: 1, nodes }`). Kodel checks it, keeps it in the run's
 * journal and draws it itself; terminals and agents get its plain text. A tree of a `v` Kodel does not know reads as
 * its text.
 */
interface Rich {
  readonly v: 1;
  readonly nodes: readonly RichNode[];
}

/** The tones of a badge (`k-badge--<tone>`). */
type BadgeTone = "ok" | "bad" | "wait" | "run" | "off";

/** One node of narrow rich text: text, or one of the few marks the window draws. */
type RichNode =
  | string
  | {
      readonly k: "b" | "i" | "code" | "muted" | "mono";
      readonly c: readonly RichNode[];
      readonly title?: string;
    }
  | {
      readonly k: "badge";
      readonly tone: BadgeTone;
      readonly c: readonly RichNode[];
      readonly title?: string;
    }
  | {
      readonly k: "link";
      readonly href: string;
      readonly c: readonly RichNode[];
      readonly title?: string;
    };

/** The icons a tool's row may carry (`host.tools.result({ icon })`); another name shows no icon. */
const TOOL_ICONS = [
  "alert",
  "check",
  "clock",
  "download",
  "edit",
  "eye",
  "file-text",
  "git-branch",
  "git-commit",
  "git-merge",
  "git-pull-request",
  "globe",
  "link",
  "play",
  "refresh",
  "search",
  "terminal",
  "upload",
  "x",
] as const;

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

const MARK = "\u0000";
const isRich = (v: unknown): v is Rich =>
  typeof v === "object" &&
  v !== null &&
  (v as { v?: unknown }).v === 1 &&
  Array.isArray((v as { nodes?: unknown }).nodes);

/** HTML-escape a text (for a string you put together yourself; `html` escapes what it is given anyway). */
// biome-ignore lint/suspicious/noShadowRestrictedNames: `escape` is the name the plugin api gives it
function escape(text: string): string {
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
function html(strings: TemplateStringsArray, ...values: unknown[]): Rich {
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
// END plugin-api helpers

/** Marks a tool's answer given as MCP content (`toolResult`, `host.tools.result`): the package's mark, so one made by a
 * copy of `@kodel-ai/plugin-api` bundled into the plugin counts too; anything else a tool returns is data. */
const TOOL_RESULT = Symbol.for("kodel.plugin.toolResult");

/** `toolResult(r)` of `@kodel-ai/plugin-api`, and `host.tools.result`. */
function toolResult(r: unknown): unknown {
  const content = (r as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) {
    throw Object.assign(new Error("toolResult takes { content: [...] }"), {
      code: "PLUGIN_INVALID",
    });
  }
  const x = r as { isError?: unknown; data?: unknown; display?: unknown; icon?: unknown };
  return Object.freeze({
    [TOOL_RESULT]: true,
    content,
    ...(x.isError === true ? { isError: true } : {}),
    ...(x.data === undefined ? {} : { data: x.data }),
    ...(x.display === undefined ? {} : { display: x.display }),
    ...(typeof x.icon === "string" ? { icon: x.icon } : {}),
  });
}

const isToolResult = (v: unknown): boolean =>
  typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[TOOL_RESULT] === true;

/** What `import "@kodel-ai/plugin-api"` gives a plugin's process: the values of the package a plugin runs with. */
const API_EXPORTS = {
  PluginError,
  isPluginError,
  agentStep,
  html,
  escape,
  toolResult,
  isToolResult,
  TOOL_ICONS,
};

/** Answer `import "@kodel-ai/plugin-api"` with this host's implementation, and refuse every other package. */
/** The install folder of a sidecar as `file:` URLs (as given and resolved), each ending in `/`; none for a plugin. */
function sidecarInstallUrls(): string[] {
  const dir = processRole === "sidecar" ? sidecarPlace.installDir : undefined;
  if (typeof dir !== "string" || dir === "") return [];
  const urls = new Set([pathToFileURL(dir).href]);
  try {
    urls.add(pathToFileURL(realpathSync(dir)).href);
  } catch {
    // not there: nothing of it is imported
  }
  return [...urls].map((u) => (u.endsWith("/") ? u : `${u}/`));
}

async function installImports(): Promise<void> {
  (globalThis as Record<symbol, unknown>)[API_MODULE] = Object.freeze({ ...API_EXPORTS });
  const source =
    "const a = globalThis[Symbol.for('kodel.plugin-api')];" +
    Object.keys(API_EXPORTS)
      .map((name) => `export const ${name} = a.${name};`)
      .join("");
  const api = `data:text/javascript,${encodeURIComponent(source)}`;
  // A sidecar's libraries (Playwright) lie in its install: what they import by name is theirs to import. The plugin's
  // own code still imports only its files.
  const install = sidecarInstallUrls();
  const { registerHooks } = (await import("node:module")) as unknown as {
    registerHooks: (hooks: {
      resolve: (
        spec: string,
        ctx: unknown,
        next: (spec: string, ctx: unknown) => unknown,
      ) => unknown;
    }) => void;
  };
  registerHooks({
    resolve(spec, ctx, next) {
      if (spec === "@kodel-ai/plugin-api") return { url: api, shortCircuit: true };
      const parent = (ctx as { parentURL?: unknown }).parentURL;
      if (typeof parent === "string" && install.some((root) => parent.startsWith(root))) {
        return next(spec, ctx);
      }
      const relative =
        spec.startsWith("./") ||
        spec.startsWith("../") ||
        spec.startsWith("/") ||
        spec.startsWith("file:") ||
        spec.startsWith("node:") ||
        spec.startsWith("data:");
      if (!relative) {
        throw Object.assign(
          new Error(
            `the plugin imports the package ${JSON.stringify(spec)}: a plugin imports only its own files and @kodel-ai/plugin-api; bundle its libraries into one file (esbuild --bundle) and name it in entry`,
          ),
          { code: "PLUGIN_INVALID" },
        );
      }
      return next(spec, ctx);
    },
  });
}

/** The role of this process (`host.role`): the host decides it, the plugin's one `setup` runs in each. */
let processRole = "tools";
/** What `host.refresh` registered; only the `views` process runs them. */
const refreshes: { every_s: number; facts: string[]; fn: Handler }[] = [];
const FACT_KEY = /^[a-z][a-z0-9_]{0,31}$/;
let limits: Record<string, number> = {};
let processOptions: Readonly<Record<string, unknown>> = Object.freeze({});
let processProject: Readonly<Record<string, unknown>> = Object.freeze({ id: "", repos: [] });
let processPrefix: string | undefined;
/** A sidecar's place (`host.place`), as kodel gave it in `initialize`. */
let sidecarPlace: Readonly<Record<string, unknown>> = Object.freeze({});
/** A sidecar's hooks: a step begins, a step ends, the session stops. */
const sidecarHooks = {
  stepStart: [] as Handler[],
  stepEnd: [] as Handler[],
  /** A session of a workspace's sidecar left. */
  sessionEnd: [] as Handler[],
  stop: [] as Handler[],
};
let stopping: Promise<void> | undefined;

const RUN_METHODS = [
  "read",
  "files",
  "diff",
  "exec",
  "write",
  "apply",
  "push",
  "head",
  "fetchBase",
] as const;

/** The `ctx` of one call: the process's options and project, the call's signal, and what asks the node for it. */
function contextOf(call: string, wire: unknown, signal: AbortSignal): Record<string, unknown> {
  const ask = (method: string, params: Record<string, unknown>, s?: AbortSignal) =>
    askKodel(method, { call, ...params }, s ?? signal).catch((e) => {
      throw e instanceof PluginError ? e : kodelError(e);
    });
  const auth = Object.freeze({
    status: (name: string) => ask("host.auth.status", { name }),
    token: (name: string, opts?: Record<string, unknown>) =>
      ask("host.auth.token", { name, ...(opts === undefined ? {} : { opts }) }),
  });
  const names = (wire as { tools?: unknown } | undefined)?.tools;
  const served: Record<string, unknown> =
    names !== null && typeof names === "object" ? { ...(names as Record<string, unknown>) } : {};
  const ctx: Record<string, unknown> = {
    options: processOptions,
    project: processProject,
    signal,
    auth,
    // The name an agent of this call sees one of the plugin's tools by: the node says, by engine.
    tool(name: string): string {
      const n = Object.hasOwn(served, name) ? served[name] : undefined;
      if (typeof n !== "string") {
        throw new PluginError(
          "PLUGIN_INVALID",
          `${JSON.stringify(name)} is not a tool of this plugin`,
        );
      }
      return n;
    },
    ...(processPrefix === undefined ? {} : { prefix: processPrefix }),
    // `code.getPr` asked for the review summary as well (`CallOptions.reviews`).
    ...((wire as { reviews?: unknown } | undefined)?.reviews === true ? { reviews: true } : {}),
  };
  const w = (wire ?? {}) as {
    caller?: unknown;
    facts?: unknown;
    check?: unknown;
    agent_session?: unknown;
    step_options?: unknown;
  };
  if (processRole === "sidecar") {
    // Whose call it is (a workspace's sidecar serves several sessions) and what its step set for the plugin.
    ctx.session = typeof w.agent_session === "string" ? w.agent_session : "";
    ctx.stepOptions = deepFreeze(
      w.step_options !== null && typeof w.step_options === "object" ? { ...w.step_options } : {},
    );
  }
  ctx.caller =
    typeof w.caller === "string"
      ? w.caller
      : processRole === "steps"
        ? "engine"
        : processRole === "views"
          ? "view"
          : "agent";
  // What the call sets reaches the node at once, as a notification bound to the call: it journals it (part 4).
  const tell = (method: string, params: Record<string, unknown>) =>
    send({ method, params: { call, ...params } });
  const facts: Record<string, unknown> =
    w.facts !== null && typeof w.facts === "object" ? { ...(w.facts as object) } : {};
  Object.defineProperty(facts, "set", {
    enumerable: false,
    value(key: unknown, value: unknown): void {
      if (typeof key !== "string" || !FACT_KEY.test(key) || key === "set") {
        throw new PluginError(
          "PLUGIN_INVALID",
          `facts.set: ${safeJson(key)} is not a key of a fact`,
        );
      }
      let text: string | undefined;
      try {
        text = value === null ? "null" : JSON.stringify(value);
      } catch (e) {
        // A value that is no JSON (a cycle, a BigInt) is not set; the call goes on.
        toErr(`facts.set("${key}"): ${(e as Error).message}; not set`);
        return;
      }
      if (text === undefined) {
        toErr(`facts.set("${key}"): the value is not JSON; not set`);
        return;
      }
      tell("host.facts.set", { key, value: JSON.parse(text) });
    },
  });
  ctx.facts = Object.freeze(facts);
  ctx.step = Object.freeze({
    status: (text: unknown) => tell("host.step.status", { text }),
  });
  if (processRole === "sidecar" && screenOn) {
    ctx.screen = Object.freeze({
      /** Ask the person to do something on the screen: answers at once, the step waits for them. */
      handoff: (r: unknown) =>
        ask("host.screen.handoff", { reason: String((r as { reason?: unknown })?.reason ?? "") }),
      /** Before going to `url` (watch mode): refused for a watched host nobody looks at. */
      touch: (r: unknown) =>
        ask("host.screen.touch", { url: String((r as { url?: unknown })?.url ?? "") }),
    });
  }
  ctx.attach = async (file: unknown) => {
    const f = (file ?? {}) as { name?: unknown; mime?: unknown; bytes?: unknown };
    const raw =
      f.bytes instanceof Uint8Array
        ? f.bytes
        : typeof f.bytes === "string"
          ? new TextEncoder().encode(f.bytes)
          : undefined;
    // Bytes go over the wire as base64 (JSON has no place for a Uint8Array); a large file goes in parts, by
    // reference, as a large body of a request does: one line of the protocol holds 4 MB at most.
    if (raw === undefined || raw.length <= fetchInline) {
      const bytes = raw === undefined ? f.bytes : { $bytes: toBase64(raw) };
      return ask("host.attach", { file: { name: f.name, mime: f.mime, bytes } });
    }
    let blob: string | undefined;
    for (let at = 0; at < raw.length; at += fetchInline) {
      const r = (await ask("host.blob.put", {
        ...(blob === undefined ? {} : { blob }),
        data: toBase64(raw.subarray(at, at + fetchInline)),
      })) as { blob?: unknown };
      blob = String(r?.blob ?? "");
    }
    return ask("host.attach", { file: { name: f.name, mime: f.mime, bytes: { $blob: blob } } });
  };
  if (w.check !== null && typeof w.check === "object") ctx.check = deepFreeze({ ...w.check });
  const run = (wire as { run?: Record<string, unknown> } | undefined)?.run;
  if (run && typeof run === "object") {
    const { workspace: wireWorkspace, ...identity } = run;
    const methods: Record<string, unknown> = {};
    for (const m of RUN_METHODS) {
      methods[m] = (...args: unknown[]) => {
        const last = args[args.length - 1] as { signal?: AbortSignal } | undefined;
        const opts =
          last && typeof last === "object" && !Array.isArray(last) && args.length > 0
            ? last
            : undefined;
        return ask(`host.run.${m}`, { args }, opts?.signal);
      };
    }
    ctx.run = Object.freeze({
      ...identity,
      // The working copy: absent when the node says the call may not act on it.
      ...(wireWorkspace === false ? {} : { workspace: Object.freeze(methods) }),
      status: (text: unknown) => tell("host.run.status", { text }),
    });
  }
  return Object.freeze(ctx);
}

/** The error a handler threw, in the one form of the wire: `{ code, message, details?, retryable? }`. */
const pluginFailure = (id: number, e: unknown): void => {
  const err = (e ?? {}) as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
    retryable?: unknown;
  };
  const message = typeof err.message === "string" ? err.message : String(e);
  const data: Record<string, unknown> = {
    code: typeof err.code === "string" ? err.code : "PLUGIN_FAILED",
  };
  if (err.details && typeof err.details === "object") data.details = err.details;
  if (typeof err.retryable === "boolean") data.retryable = err.retryable;
  send({ id, error: { code: -32000, message: message.slice(0, 4000), data } });
};
let initialized = false;
const calls = new Map<number, AbortController>();

interface ThrownShape {
  code?: unknown;
  message?: unknown;
  details?: unknown;
}

const failure = (id: number, rpcCode: number, e: unknown): void => {
  const err = (e ?? {}) as ThrownShape;
  const message = typeof err.message === "string" ? err.message : String(e);
  const data: Record<string, unknown> = {};
  if (typeof err.code === "string") data.code = err.code;
  if (err.details && typeof err.details === "object") data.details = err.details;
  send({ id, error: { code: rpcCode, message: message.slice(0, 4000), data } });
};

async function initialize(id: number, params: Record<string, unknown>): Promise<void> {
  const options = (params.options ?? {}) as Record<string, unknown>;
  // What the manifest declares, and what this process serves of it (one process per surface).
  const declared = Array.isArray(params.surfaces) ? (params.surfaces as string[]) : [];
  const surfaces = Array.isArray(params.serve)
    ? (params.serve as string[]).filter((s) => declared.includes(s))
    : declared;
  declaredTools = Array.isArray(params.tools) ? (params.tools as string[]) : [];
  declaredChecks = Array.isArray(params.checks) ? (params.checks as string[]) : [];
  declaredSteps = Array.isArray(params.steps) ? (params.steps as string[]) : [];
  stepsOff = Array.isArray(params.steps_off) ? (params.steps_off as string[]) : [];
  if (params.protocol !== PROTOCOL) {
    throw new Error(
      `kodel speaks protocol ${String(params.protocol)} with its plugins; this host speaks ${PROTOCOL}`,
    );
  }
  processRole = typeof params.role === "string" ? params.role : "tools";
  limits = Object.freeze({ ...((params.limits ?? {}) as Record<string, number>) });
  if (typeof limits.fetchBytes === "number") fetchLimit = limits.fetchBytes;
  processOptions = deepFreeze({ ...options }) as Readonly<Record<string, unknown>>;
  processProject = deepFreeze(projectOf(params.project)) as Readonly<Record<string, unknown>>;
  processPrefix = typeof params.prefix === "string" ? params.prefix : undefined;
  screenOn = processRole === "sidecar" && params.screen === true;
  if (processRole === "sidecar")
    sidecarPlace = deepFreeze({ ...((params.place ?? {}) as object) }) as Readonly<
      Record<string, unknown>
    >;
  await installImports();
  if (typeof params.inline_bytes === "number") fetchInline = params.inline_bytes;
  // Before the plugin's code runs: a client it builds at import time keeps this fetch, never the real one.
  (globalThis as { fetch: unknown }).fetch = kodelFetch;
  const mod = (await import(pathToFileURL(entry as string).href)) as { default?: unknown };
  const plugin = mod.default as { setup?: (host: unknown) => unknown } | undefined;
  if (!plugin || typeof plugin.setup !== "function") {
    throw Object.assign(new Error("the entry module has no default export with setup(host)"), {
      code: "PLUGIN_INVALID",
    });
  }
  // A surface the manifest declares but this process was not started for is accepted and left unused.
  const provider =
    (surface: string, methods: string[], into: Map<string, Handler>, what: string) =>
    (impl: Record<string, unknown>) => {
      if (!declared.includes(surface)) {
        throw Object.assign(new Error(`the manifest does not declare the ${surface} surface`), {
          code: "PLUGIN_INVALID",
        });
      }
      // A plain object or an instance of a class: its methods may live on the prototype, and its other
      // properties (a client, the options) are its own business. An own function that is not a method of the
      // surface is a mistake worth saying (a typo of a method's name).
      for (const [name, value] of Object.entries(impl)) {
        if (typeof value === "function" && !methods.includes(name)) {
          throw Object.assign(new Error(`${surface}.${name} is not a method of ${what}`), {
            code: "PLUGIN_INVALID",
          });
        }
      }
      if (!surfaces.includes(surface)) return;
      for (const name of methods) {
        const fn = impl[name];
        if (typeof fn === "function") into.set(name, (fn as Handler).bind(impl));
      }
    };
  const host =
    processRole === "sidecar"
      ? sidecarHostOf(hostOf(declared, surfaces, provider))
      : hostOf(declared, surfaces, provider);
  await plugin.setup(host);
  checkProvided(surfaces);
  initialized = true;
  send({ id, result: { protocol: PROTOCOL, provides: providedOf(surfaces) } });
}

function checkProvided(surfaces: string[]): void {
  if (surfaces.includes("tasks")) {
    const missing = ["resolveKey", "schema", "create", "get", "list", "update"].filter(
      (m) => !tasks.has(m),
    );
    if (missing.length > 0) {
      throw Object.assign(new Error(`the tracker does not provide ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  if (surfaces.includes("code")) {
    const missing = CODE_METHODS.filter((m) => !code.has(m) && !CODE_OPTIONAL.includes(m));
    if (missing.length > 0) {
      throw Object.assign(new Error(`the code host does not provide ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  if (surfaces.includes("dynamic_tools") && dynamicList === undefined) {
    throw Object.assign(
      new Error("dynamic_tools is declared but setup does not call host.tools.dynamic"),
      { code: "PLUGIN_INVALID" },
    );
  }
  if (surfaces.includes("tools")) {
    const missing = declaredTools.filter((t) => !tools.has(t));
    if (missing.length > 0) {
      throw Object.assign(new Error(`the plugin does not handle the tools ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  if (surfaces.includes("checks")) {
    const missing = declaredChecks.filter((c) => !checkHandlers.has(c));
    if (missing.length > 0) {
      throw Object.assign(
        new Error(
          `the plugin does not handle the checks ${missing.join(", ")} (host.checks.handle)`,
        ),
        { code: "PLUGIN_INVALID" },
      );
    }
  }
  if (surfaces.includes("steps")) {
    const missing = declaredSteps.filter((n) => !stepDefs.has(n) && !stepsOff.includes(n));
    if (missing.length > 0) {
      throw Object.assign(
        new Error(`the plugin does not define the steps ${missing.join(", ")} (host.steps.define)`),
        { code: "PLUGIN_INVALID" },
      );
    }
  }
}

function providedOf(surfaces: string[]): Record<string, string[]> {
  const provides: Record<string, string[]> = {};
  if (surfaces.includes("tools")) provides.tools = [...tools.keys()];
  if (surfaces.includes("tasks")) provides.tasks = [...tasks.keys()];
  if (surfaces.includes("code")) provides.code = [...code.keys()];
  if (surfaces.includes("checks")) provides.checks = [...checkHandlers.keys()];
  if (surfaces.includes("steps")) provides.steps = [...stepDefs.keys()];
  return provides;
}

function deepFreeze(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

function projectOf(raw: unknown): { id: string; repos: { name: string; remotes: string[] }[] } {
  const p = (raw ?? {}) as { id?: unknown; repos?: unknown };
  const repos = (Array.isArray(p.repos) ? p.repos : [])
    .filter((r) => typeof (r as { name?: unknown })?.name === "string")
    .map((r) => {
      const remotes = (r as { remotes?: unknown }).remotes;
      return {
        name: (r as { name: string }).name,
        remotes: Array.isArray(remotes)
          ? remotes.filter((x): x is string => typeof x === "string")
          : [],
      };
    });
  return { id: typeof p.id === "string" ? p.id : "", repos };
}

type Provider = (
  surface: string,
  methods: string[],
  into: Map<string, Handler>,
  what: string,
) => (impl: Record<string, unknown>) => void;

/** `host`: what is one for the whole process; everything about a call is in its `ctx`. */
function hostOf(
  declared: string[],
  surfaces: string[],
  provider: Provider,
): Record<string, unknown> {
  const invalid = (message: string) =>
    Object.assign(new Error(message), { code: "PLUGIN_INVALID" });
  return Object.freeze({
    tools: Object.freeze({
      handle(name: string, handler: unknown): void {
        if (!declared.includes("tools") || !declaredTools.includes(name)) {
          throw invalid(`the manifest does not declare the tool ${JSON.stringify(name)}`);
        }
        if (typeof handler !== "function") {
          throw invalid(`the handler of the tool ${name} is not a function`);
        }
        if (tools.has(name)) throw invalid(`the tool ${name} is handled twice`);
        if (surfaces.includes("tools")) tools.set(name, handler as Handler);
      },
      dynamic(fn: unknown): void {
        if (!declared.includes("dynamic_tools")) {
          throw invalid("host.tools.dynamic: the manifest does not declare dynamic_tools");
        }
        if (typeof fn !== "function") throw invalid("host.tools.dynamic takes a function");
        if (dynamicList !== undefined) throw invalid("host.tools.dynamic is called twice");
        dynamicList = fn as (ctx: unknown) => unknown;
      },
      changed(): void {
        // The node keeps the pace and decides when to ask; outside a call too, so a notification.
        if (declared.includes("dynamic_tools")) send({ method: "host.tools.changed", params: {} });
      },
      result: toolResult,
    }),
    checks: Object.freeze({
      handle(name: string, handler: unknown): void {
        // A process that does not serve checks (one that serves the plugin's tools) takes the plugin's setup as it is.
        if (!surfaces.includes("checks")) return;
        if (!declared.includes("checks") || !declaredChecks.includes(name)) {
          throw invalid(`the manifest does not declare the check ${JSON.stringify(name)}`);
        }
        if (typeof handler !== "function") {
          throw invalid(`the handler of the check ${name} is not a function`);
        }
        if (checkHandlers.has(name)) throw invalid(`the check ${name} is handled twice`);
        checkHandlers.set(name, handler as Handler);
      },
    }),
    steps: Object.freeze({
      define(name: string, step: unknown): void {
        if (!surfaces.includes("steps")) return;
        if (!declared.includes("steps") || !declaredSteps.includes(name)) {
          throw invalid(`the manifest does not declare the step ${JSON.stringify(name)}`);
        }
        const s = step as Record<PropertyKey, unknown> | null;
        if (s === null || typeof s !== "object" || s[AGENT_STEP] !== true || s.base !== "agent") {
          throw invalid(`steps.define("${name}") takes agentStep({ ... })`);
        }
        for (const hook of STEP_HOOKS) {
          if (s[hook] !== undefined && typeof s[hook] !== "function") {
            throw invalid(`the hook ${hook} of the step ${name} is not a function`);
          }
        }
        if (stepDefs.has(name)) throw invalid(`the step ${name} is defined twice`);
        stepDefs.set(name, s as Record<string, unknown>);
      },
    }),
    tasks: Object.freeze({ provide: provider("tasks", TASK_METHODS, tasks, "a tracker") }),
    code: Object.freeze({ provide: provider("code", CODE_METHODS, code, "a code host") }),
    permissions: Object.freeze({
      async check(request: unknown): Promise<unknown> {
        const call = currentCall.getStore()?.call;
        try {
          return await askKodel("host.permissions.check", {
            ...(call === undefined ? {} : { call }),
            request,
          });
        } catch (e) {
          throw kodelError(e);
        }
      },
    }),
    refresh(opts: unknown, fn: unknown): void {
      const o = (opts ?? {}) as { every_s?: unknown; facts?: unknown };
      if (typeof fn !== "function") throw invalid("host.refresh takes a function");
      if (typeof o.every_s !== "number" || !Number.isFinite(o.every_s) || o.every_s < 30)
        throw invalid("host.refresh: every_s is at least 30");
      const facts = Array.isArray(o.facts) ? o.facts : [];
      if (facts.length === 0 || !facts.every((f) => typeof f === "string" && FACT_KEY.test(f)))
        throw invalid("host.refresh: facts names the facts of this plugin a step must have");
      // Registered in every role, run only in the views process (the node asks it).
      if (processRole === "views")
        refreshes.push({ every_s: o.every_s, facts: facts as string[], fn: fn as Handler });
    },
    role: processRole,
    limits,
    log: (...args: unknown[]) => toErr(...args),
    storageDir,
  });
}

// ---------------------------------------------------------------------------------------------- the screen

/** A sidecar with the permission `screen` (initialize's `screen`): it gets `host.screen`. */
let screenOn = false;
/** Bytes a sidecar handed over (`host.blob`), until a frame uses them; the oldest go first. */
const blobs = new Map<string, Uint8Array>();
let blobCount = 0;
const MAX_BLOBS = 8;
let frameSeq = 0;
const SCREEN_EVENTS = [
  "cast",
  "frame.ack",
  "input",
  "dialog.answer",
  "lease",
  "handback",
  "login.save",
] as const;
const screenHandlers = new Map<string, Handler[]>(SCREEN_EVENTS.map((e) => [e, []]));

function blobOf(bytes: unknown): Readonly<{ blob: string }> {
  if (!(bytes instanceof Uint8Array)) {
    throw new PluginError("PLUGIN_INVALID", "host.blob takes a Uint8Array");
  }
  const id = `b${++blobCount}`;
  blobs.set(id, bytes);
  while (blobs.size > MAX_BLOBS) blobs.delete(blobs.keys().next().value as string);
  return Object.freeze({ blob: id });
}

const textOf = (value: unknown, max: number): string | null =>
  value === null || value === undefined ? null : String(value).slice(0, max);

/** `host.screen`: frames and what the screen shows out, the person's input and the lease in (`screen.*`). */
const screenHost = Object.freeze({
  frame(f: unknown): number {
    const given = (f ?? {}) as { jpeg?: { blob?: unknown }; w?: unknown; h?: unknown };
    const id = given.jpeg?.blob;
    const bytes = typeof id === "string" ? blobs.get(id) : undefined;
    if (bytes === undefined) {
      throw new PluginError(
        "PLUGIN_INVALID",
        "screen.frame takes { jpeg: host.blob(bytes), w, h }",
      );
    }
    blobs.delete(id as string);
    const max = typeof limits.frame_bytes === "number" ? limits.frame_bytes : 512 * 1024;
    if (bytes.length > max) {
      throw new PluginError(
        "PLUGIN_INVALID",
        `a frame is at most ${max} bytes (this one is ${bytes.length})`,
      );
    }
    const seq = ++frameSeq;
    send({
      method: "host.screen.frame",
      params: { seq, w: Number(given.w) || 0, h: Number(given.h) || 0, jpeg: toBase64(bytes) },
    });
    return seq;
  },
  pages(list: unknown, active: unknown): void {
    send({ method: "host.screen.pages", params: { list, active } });
  },
  dialog(d: unknown): void {
    send({ method: "host.screen.dialog", params: { dialog: d } });
  },
  busy(text: unknown): void {
    send({ method: "host.screen.busy", params: { text: textOf(text, 500) } });
  },
  on(event: unknown, fn: unknown): void {
    const list = typeof event === "string" ? screenHandlers.get(event) : undefined;
    if (list === undefined || typeof fn !== "function") {
      throw new PluginError(
        "PLUGIN_INVALID",
        `screen.on takes one of ${SCREEN_EVENTS.join(", ")} and a function`,
      );
    }
    list.push(fn as Handler);
  },
});

/** A notification of kodel to the screen (`screen.<event>`): each handler of the event, in order; a throw is logged. */
function screenEvent(method: string, params: unknown): void {
  if (!screenOn) return;
  const event = method.slice("screen.".length);
  const list = screenHandlers.get(event);
  if (list === undefined || event === "login.save") return;
  const p = (params ?? {}) as {
    seq?: unknown;
    holder?: unknown;
    page?: unknown;
    session?: unknown;
  };
  // The lease names the page the person takes in a workspace's sidecar; the handback, the page and its session. The
  // person's note is the agent's, never the plugin's.
  const args: unknown[] =
    event === "frame.ack"
      ? [Number(p.seq)]
      : event === "lease"
        ? [p.holder, ...(typeof p.page === "string" ? [p.page] : [])]
        : event === "handback"
          ? [
              Object.freeze({
                ...(typeof p.page === "string" ? { page: p.page } : {}),
                ...(typeof p.session === "string" ? { session: p.session } : {}),
              }),
            ]
          : [params];
  for (const fn of list) {
    try {
      const out = fn(...args) as unknown;
      if (out instanceof Promise) out.catch((e) => toErr(`screen.${event}:`, messageOf(e)));
    } catch (e) {
      toErr(`screen.${event}:`, messageOf(e));
    }
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The sign-ins a step begins with, by domain (base64 on the wire); none outside `onStepStart`. */
function loginsOf(
  wire: unknown,
): Readonly<{ domains: readonly string[]; get(d: string): Promise<Uint8Array | null> }> {
  const map: Record<string, string> =
    wire !== null && typeof wire === "object" ? { ...(wire as Record<string, string>) } : {};
  const domains = Object.freeze(Object.keys(map).filter((d) => typeof map[d] === "string"));
  return Object.freeze({
    domains,
    get: async (d: string) => {
      const v = map[String(d)];
      return typeof v === "string" ? new Uint8Array(Buffer.from(v, "base64")) : null;
    },
  });
}

/** `screen.login.save { domain }`: the person keeps the sign-in of the active page; the sidecar answers its state. */
async function callLoginSave(id: number, params: unknown): Promise<void> {
  const fn = screenHandlers.get("login.save")?.[0];
  if (!screenOn || fn === undefined) {
    return failure(
      id,
      -32601,
      new Error('this sidecar keeps no sign-in (screen.on("login.save"))'),
    );
  }
  try {
    const domain = String((params as { domain?: unknown } | undefined)?.domain ?? "");
    const out = (await fn({ domain } as never)) as unknown;
    if (!(out instanceof Uint8Array))
      throw new PluginError("PLUGIN_INVALID", "login.save answers a Uint8Array");
    const max = typeof limits.login_bytes === "number" ? limits.login_bytes : 1024 * 1024;
    if (out.length > max)
      throw new PluginError("PLUGIN_INVALID", `a sign-in is at most ${max} bytes`);
    send({ id, result: { bytes: toBase64(out) } });
  } catch (e) {
    pluginFailure(id, e);
  }
}

/** A request of the node made inside the call (a hook, a tool) that runs now: the node binds it to that call. */
function askInCall(method: string, params: Record<string, unknown>): Promise<unknown> {
  const call = currentCall.getStore()?.call;
  if (call === undefined) {
    return Promise.reject(
      Object.assign(new Error(`${method} is made inside a hook or a tool's call`), {
        code: "PLUGIN_INVALID",
      }),
    );
  }
  return askKodel(method, { call, ...params });
}

/**
 * The host a sidecar's `setup` gets: the tools of the plugin's (those it runs beside the agent), its place, and the
 * hooks of a step and of the session's end. No tracker, code host, check or step of its own: those run in the node.
 */
function sidecarHostOf(base: Record<string, unknown>): Record<string, unknown> {
  const hook = (into: Handler[], name: string) => (fn: unknown) => {
    if (typeof fn !== "function") {
      throw Object.assign(new Error(`host.${name} takes a function`), { code: "PLUGIN_INVALID" });
    }
    into.push(fn as Handler);
  };
  return Object.freeze({
    tools: base.tools,
    place: sidecarPlace,
    onStepStart: hook(sidecarHooks.stepStart, "onStepStart"),
    onStepEnd: hook(sidecarHooks.stepEnd, "onStepEnd"),
    onSessionEnd: hook(sidecarHooks.sessionEnd, "onSessionEnd"),
    onStop: hook(sidecarHooks.stop, "onStop"),
    // `session`: one per agent session; `workspace`: one for the workspace, shared by its sessions (`sidecar.scope`).
    scope: sidecarPlace.scope === "workspace" ? "workspace" : "session",
    // A workspace's sidecar keeps what it restores after a restart (its pages, its sign-in): kept by kodel, 0600.
    ...(sidecarPlace.scope === "workspace"
      ? {
          state: Object.freeze({
            load: async () => {
              const got = (await askInCall("host.sidecar.state.load", {})) as {
                bytes?: unknown;
              } | null;
              return typeof got?.bytes === "string" ? Buffer.from(got.bytes, "base64") : null;
            },
            save: (bytes: unknown) => {
              if (!(bytes instanceof Uint8Array)) {
                throw Object.assign(new Error("host.state.save takes a Uint8Array"), {
                  code: "PLUGIN_INVALID",
                });
              }
              return askInCall("host.sidecar.state.save", { bytes: toBase64(bytes) });
            },
          }),
        }
      : {}),
    blob: blobOf,
    ...(screenOn ? { screen: screenHost } : {}),
    role: processRole,
    limits,
    log: base.log,
  });
}

/**
 * `sidecar.step.start|end { call, ctx }`: every hook of that kind, one after the other, with the step's context (its
 * run, the sign-ins of the domains it asks for, `attach`, `facts`). `sidecar.stop`: every `onStop`. A hook that throws
 * fails the call with its error: kodel decides what that means for the step.
 */
async function callSidecar(id: number, method: string, params: unknown): Promise<void> {
  const p = (params ?? {}) as Record<string, unknown>;
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    if (method === "sidecar.stop") {
      await stopSidecar();
    } else if (method === "sidecar.session.end") {
      const session = String(p.session ?? "");
      for (const fn of sidecarHooks.sessionEnd) await fn(session);
    } else {
      const fns =
        method === "sidecar.step.start"
          ? sidecarHooks.stepStart
          : method === "sidecar.step.end"
            ? sidecarHooks.stepEnd
            : undefined;
      if (fns === undefined)
        return failure(id, -32601, new Error(`${method} is not a method of a sidecar`));
      const call = String(p.call ?? "");
      const ctx = contextOf(call, p.ctx, controller.signal) as {
        run?: Record<string, unknown>;
        attach: unknown;
        facts: unknown;
      };
      const given = (p.step ?? {}) as { slug?: unknown; attempt?: unknown };
      const wireCtx = (p.ctx ?? {}) as { step_options?: unknown };
      const step = Object.freeze({
        run: ctx.run === undefined ? undefined : Object.freeze({ ...ctx.run }),
        // The agent's session the step is worked in (a workspace's sidecar serves several).
        session: String(p.session ?? ""),
        step: Object.freeze({
          slug: String(given.slug ?? ""),
          attempt: Number(given.attempt ?? 0),
          // What the step set for the plugin (`plugins.<id>` of the pipeline, with the schema's defaults).
          options: deepFreeze(
            wireCtx.step_options !== null && typeof wireCtx.step_options === "object"
              ? { ...wireCtx.step_options }
              : {},
          ),
        }),
        // The sign-ins the person kept for the project: only when a step begins.
        logins: loginsOf(method === "sidecar.step.start" ? p.logins : undefined),
        attach: ctx.attach,
        facts: ctx.facts,
      });
      for (const fn of fns) await currentCall.run({ call }, () => fn(step));
    }
    send({ id, result: null });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

/** Every `onStop` once, however many times kodel or the end of the input asks. */
function stopSidecar(): Promise<void> {
  stopping ??= (async () => {
    for (const fn of sidecarHooks.stop) {
      try {
        await fn();
      } catch (e) {
        toErr("onStop:", e instanceof Error ? e.message : String(e));
      }
    }
  })();
  return stopping;
}

/**
 * `refresh.run { call, ctx }`: every `host.refresh` whose facts the step has (`ctx.facts`), one after the other; the
 * answer is `{ facts }`, what they returned merged (a fact of this plugin's only), or `{ facts: null }` when each said
 * "do not ask again until the screen is opened again". Only the views process has any.
 */
async function callRefresh(id: number, params: unknown): Promise<void> {
  const p = (params ?? {}) as Record<string, unknown>;
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String(p.call ?? "");
    const ctx = contextOf(call, p.ctx, controller.signal) as { facts: Record<string, unknown> };
    const have = Object.keys(ctx.facts);
    let merged: Record<string, unknown> | null = null;
    let any = false;
    for (const r of refreshes) {
      if (!r.facts.some((f) => have.includes(f))) continue;
      any = true;
      const out = await currentCall.run({ call }, () => r.fn(ctx));
      if (out !== null && typeof out === "object" && !Array.isArray(out)) {
        merged = { ...(merged ?? {}), ...(out as Record<string, unknown>) };
      }
    }
    send({
      id,
      result: {
        facts: any ? merged : null,
        every_s: Math.min(...refreshes.map((r) => r.every_s), 3600),
      },
    });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

async function call(id: number, method: string, params: unknown): Promise<void> {
  if (!initialized) return failure(id, -32600, new Error("not initialized"));
  if (method === "screen.login.save") return callLoginSave(id, params);
  if (method === "tools.call") return callTool(id, params);
  if (method === "checks.run") return callCheck(id, params);
  if (method.startsWith("steps.")) return callStepHook(id, method, params);
  if (method === "tools.dynamic.list") return listDynamic(id, params);
  if (method === "tools.dynamic.call") return callTool(id, params, dynamicCalls);
  if (method === "refresh.run") return callRefresh(id, params);
  if (method.startsWith("sidecar.")) {
    if (processRole !== "sidecar")
      return failure(id, -32601, new Error(`${method} is for a sidecar`));
    return callSidecar(id, method, params);
  }
  const fn = method.startsWith("tasks.")
    ? tasks.get(method.slice("tasks.".length))
    : method.startsWith("code.")
      ? code.get(method.slice("code.".length))
      : undefined;
  if (!fn) return failure(id, -32601, new Error(`${method} is not provided by this plugin`));
  const args = Array.isArray((params as { args?: unknown })?.args)
    ? (params as { args: Json[] }).args
    : [];
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String((params as { call?: unknown })?.call ?? "");
    const ctx = contextOf(call, (params as { ctx?: unknown })?.ctx, controller.signal);
    const result = await currentCall.run({ call }, () => fn(...args, ctx));
    send({ id, result: result === undefined ? null : result });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

/** The `ctx` of a check or a hook of a step: the call's, with the step's settings (and, in `onFail`, the failures). */
function stepContext(
  call: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return Object.freeze({ ...contextOf(call, params.ctx, signal), ...extra });
}

/** `checks.run { name, params }`: the handler's answer as it is; the node reads it, strictly. */
async function callCheck(id: number, params: unknown): Promise<void> {
  const p = (params ?? {}) as Record<string, unknown>;
  const fn = typeof p.name === "string" ? checkHandlers.get(p.name) : undefined;
  if (!fn)
    return failure(
      id,
      -32601,
      new Error(`the check ${String(p.name)} is not provided by this plugin`),
    );
  const given =
    p.params !== null && typeof p.params === "object" && !Array.isArray(p.params) ? p.params : {};
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String(p.call ?? "");
    const ctx = stepContext(call, p, controller.signal, {});
    const result = await currentCall.run({ call }, () => fn(Object.freeze({ ...given }), ctx));
    send({ id, result: result === undefined ? null : result });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

/**
 * `steps.prompt|checks|onFail { name, settings, failures? }`: `{ value }`, what the hook answered, or `{ none: true }`
 * when the step defines no such hook and the node's default stands in.
 */
async function callStepHook(id: number, method: string, params: unknown): Promise<void> {
  const hook = method.slice("steps.".length);
  const p = (params ?? {}) as Record<string, unknown>;
  const step = typeof p.name === "string" ? stepDefs.get(p.name) : undefined;
  if (!step || !(STEP_HOOKS as readonly string[]).includes(hook)) {
    return failure(
      id,
      -32601,
      new Error(`${method} of ${String(p.name)} is not provided by this plugin`),
    );
  }
  const fn = step[hook];
  if (typeof fn !== "function") {
    send({ id, result: { none: true } });
    return;
  }
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String(p.call ?? "");
    const settings = deepFreeze(
      p.settings !== null && typeof p.settings === "object" ? { ...(p.settings as object) } : {},
    );
    const extra: Record<string, unknown> = { settings };
    if (hook === "onFail")
      extra.failures = deepFreeze(Array.isArray(p.failures) ? [...p.failures] : []);
    const ctx = stepContext(call, p, controller.signal, extra);
    const value = await currentCall.run({ call }, () => (fn as Handler).call(step, ctx));
    send({ id, result: { value: value === undefined ? null : value } });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

/** `tools.call { name, args }`: MCP's `{ content }` as the handler gives it, else its JSON as one text part. */
async function callTool(
  id: number,
  params: unknown,
  from: Map<string, Handler> = tools,
): Promise<void> {
  const p = (params ?? {}) as { name?: unknown; args?: unknown };
  const fn = typeof p.name === "string" ? from.get(p.name) : undefined;
  if (!fn)
    return failure(
      id,
      -32601,
      new Error(`the tool ${String(p.name)} is not provided by this plugin`),
    );
  const args =
    p.args !== null && typeof p.args === "object" && !Array.isArray(p.args) ? p.args : {};
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String((params as { call?: unknown })?.call ?? "");
    const ctx = contextOf(call, (params as { ctx?: unknown })?.ctx, controller.signal);
    const result = await currentCall.run({ call }, () => fn(args, ctx));
    const marked = isToolResult(result);
    const r = result as {
      content: unknown[];
      isError?: boolean;
      data?: unknown;
      display?: unknown;
      icon?: unknown;
    };
    send({
      id,
      result: marked
        ? {
            content: r.content,
            ...(r.isError === true ? { isError: true } : {}),
            ...(r.data === undefined ? {} : { data: r.data }),
            ...(r.display === undefined ? {} : { display: r.display }),
            ...(r.icon === undefined ? {} : { icon: r.icon }),
          }
        : {
            content: [
              {
                type: "text",
                text: typeof result === "string" ? result : safeJson(result ?? null),
              },
            ],
          },
    });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

/** A dynamic tool's name as Kodel serves it; the node applies the same rule and is the one that decides. */
function normalizeToolName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "");
}

/**
 * `tools.dynamic.list { call }`: the list `host.tools.dynamic` gives now, without the functions (the node reads and
 * checks it); the `call` of each is kept for `tools.dynamic.call`, by the name the node serves it under. A name two
 * tools share keeps no call: the node gives neither.
 */
async function listDynamic(id: number, params: unknown): Promise<void> {
  const fn = dynamicList;
  if (fn === undefined) return failure(id, -32601, new Error("this plugin has no dynamic tools"));
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const call = String((params as { call?: unknown })?.call ?? "");
    const ctx = contextOf(call, undefined, controller.signal);
    const list = await currentCall.run({ call }, () => fn(ctx));
    if (!Array.isArray(list)) throw new Error("host.tools.dynamic answered no list of tools");
    const next = new Map<string, Handler>();
    const twice = new Set<string>();
    const out = list.map((t: unknown) => {
      if (t === null || typeof t !== "object" || Array.isArray(t)) return null;
      const tool = t as Record<string, unknown>;
      const call = tool.call;
      if (typeof tool.name === "string" && typeof call === "function") {
        const name = normalizeToolName(tool.name);
        if (next.has(name)) twice.add(name);
        next.set(name, (args: Json, ctx: Json) => (call as Handler).call(tool, args, ctx));
      }
      return {
        name: tool.name,
        description: tool.description,
        input: tool.input,
        read_only: tool.read_only,
        timeout_s: tool.timeout_s,
        call: typeof call === "function",
      };
    });
    for (const name of twice) next.delete(name);
    dynamicCalls = next;
    send({ id, result: { tools: out } });
  } catch (e) {
    pluginFailure(id, e);
  } finally {
    calls.delete(id);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", (line) => {
  if (line.length > MAX_LINE) {
    toErr("kodel-plugin-host: a message from kodel is too long");
    process.exit(2);
  }
  let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
  try {
    msg = JSON.parse(line);
  } catch {
    toErr("kodel-plugin-host: a line from kodel is not JSON");
    process.exit(2);
  }
  if (typeof msg.id === "string") {
    // Kodel's answer to a call of the plugin.
    const waiting = hostCalls.get(msg.id);
    if (!waiting) return;
    hostCalls.delete(msg.id);
    const error = msg.error as { message?: unknown; data?: { code?: unknown } } | undefined;
    if (error) waiting.reject(kodelError(error));
    else waiting.resolve(msg.result);
    return;
  }
  if (msg.method === "$/cancel") {
    const target = (msg.params as { id?: unknown } | undefined)?.id;
    if (typeof target === "number") calls.get(target)?.abort();
    return;
  }
  if (msg.id === undefined && typeof msg.method === "string" && msg.method.startsWith("screen.")) {
    screenEvent(msg.method, msg.params);
    return;
  }
  if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
  const id = msg.id;
  if (msg.method === "initialize") {
    initialize(id, (msg.params ?? {}) as Record<string, unknown>).catch((e) =>
      failure(id, -32000, e),
    );
    return;
  }
  void call(id, msg.method, msg.params);
});
lines.on("close", () => {
  // A sidecar whose kodel went away still stops what it started (a browser), within its deadline.
  if (processRole !== "sidecar" || !initialized) process.exit(0);
  const deadline = (typeof limits.stop_s === "number" ? limits.stop_s : 10) * 1000;
  setTimeout(() => process.exit(0), deadline).unref();
  void stopSidecar().finally(() => process.exit(0));
});

process.on("uncaughtException", (e) => {
  toErr("kodel-plugin-host: uncaught", e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(70);
});
process.on("unhandledRejection", (e) => {
  toErr(
    "kodel-plugin-host: unhandled rejection",
    e instanceof Error ? (e.stack ?? e.message) : String(e),
  );
  process.exit(70);
});
