/**
 * The node's copy of the plugin catalog (TASK-Y5R7, task 2): `<state base>/registries/kodel/index.json` and the files
 * it names under `a/`. It is a cache: deleted, it is downloaded again.
 *
 * The node downloads the whole static index (nothing of what the person looks for or installs goes to the catalog),
 * at start, every 6 hours and when the window asks for a copy older than an hour. A bad answer (a network error, a
 * file too large, an index this kodel cannot read) never replaces the copy: the window then shows the copy with its
 * date, or says the catalog needs a newer kodel.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  CATALOG_LIMITS,
  type CatalogIndex,
  catalogAssetHash,
  catalogAssets,
  parseCatalogIndex,
} from "@kodel-ai/pipeline-core/registry";

/** Where the catalog is served; `KODEL_CATALOG_URL` in the node's environment points a stand or a test elsewhere. */
export const CATALOG_URL = "https://releases.kodel.ai/plugins/v1/index.json";
export const CATALOG_FETCH_TIMEOUT_MS = 15_000;
/** A copy older than this is refreshed in the background when the window asks for the catalog. */
export const CATALOG_FRESH_MS = 60 * 60 * 1000;
/** How often the node refreshes its copy on its own. */
export const CATALOG_REFRESH_MS = 6 * 60 * 60 * 1000;

/**
 * - `fresh`: the last download worked;
 * - `stale`: the copy is older than the last try, which failed (no network, a bad answer);
 * - `none`: no copy, and none could be downloaded;
 * - `needs_upgrade`: the catalog is in a format this kodel does not read (any copy is still shown).
 */
export type CatalogState = "fresh" | "stale" | "none" | "needs_upgrade";

export interface CatalogView {
  state: CatalogState;
  /** When the copy was downloaded (ISO), absent without a copy. */
  copy_at?: string;
  /** Why the last download failed, absent when it worked. */
  error?: string;
  index?: CatalogIndex;
}

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export interface CatalogDeps {
  /** The node's state base. */
  base: string;
  environment?: Record<string, string | undefined>;
  fetch?: Fetch;
  now?: () => Date;
}

/** The node's status file beside the copy: when it was taken and how the last try went. */
interface CatalogStatus {
  v: 1;
  copy_at?: string;
  tried_at?: string;
  error?: string;
  needs_upgrade?: boolean;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** A body read up to `limit` bytes; more is an error, not a cut. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`the answer is larger than ${limit} bytes`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(await response.arrayBuffer());
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error(`the answer is larger than ${limit} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const messageOf = (e: unknown): string =>
  e instanceof Error ? (e.name === "TimeoutError" ? "no answer in time" : e.message) : String(e);

async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}

export class CatalogStore {
  readonly dir: string;
  private readonly fetch: Fetch;
  private readonly now: () => Date;
  readonly url: string;
  private running: Promise<CatalogView> | undefined;

  constructor(deps: CatalogDeps) {
    this.dir = join(deps.base, "registries", "kodel");
    this.fetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.now = deps.now ?? (() => new Date());
    const custom = deps.environment?.KODEL_CATALOG_URL?.trim();
    this.url = custom === undefined || custom === "" ? CATALOG_URL : custom;
  }

  private get indexFile(): string {
    return join(this.dir, "index.json");
  }
  private get statusFile(): string {
    return join(this.dir, "status.json");
  }
  /** Where a file of the catalog is kept, by its name in the index (`a/<sha256>.png`). */
  assetFile(name: string): string {
    return join(this.dir, ...name.split("/"));
  }

  private async status(): Promise<CatalogStatus> {
    try {
      const raw = JSON.parse(await readFile(this.statusFile, "utf8")) as CatalogStatus;
      return raw && raw.v === 1 ? raw : { v: 1 };
    } catch {
      return { v: 1 };
    }
  }

  /** The copy as it is on disk, without downloading. */
  async read(): Promise<CatalogView> {
    const status = await this.status();
    let index: CatalogIndex | undefined;
    try {
      index = parseCatalogIndex(await readFile(this.indexFile, "utf8"));
    } catch {
      index = undefined;
    }
    const copy =
      index === undefined ? {} : { index, ...(status.copy_at ? { copy_at: status.copy_at } : {}) };
    const error = status.error === undefined ? {} : { error: status.error };
    if (status.needs_upgrade) return { state: "needs_upgrade", ...copy, ...error };
    if (index === undefined) return { state: "none", ...error };
    return { state: status.error === undefined ? "fresh" : "stale", ...copy, ...error };
  }

  /** Whether the copy is older than `CATALOG_FRESH_MS` (or there is none, or the last try failed). */
  async due(): Promise<boolean> {
    const status = await this.status();
    const last = Date.parse(status.tried_at ?? status.copy_at ?? "");
    return !Number.isFinite(last) || this.now().getTime() - last >= CATALOG_FRESH_MS;
  }

  /** Download the index and the files it names that are not here yet; one download at a time. */
  refresh(): Promise<CatalogView> {
    this.running ??= this.download().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async download(): Promise<CatalogView> {
    await mkdir(join(this.dir, "a"), { recursive: true });
    const tried_at = this.now().toISOString();
    const previous = await this.status();
    let index: CatalogIndex;
    let text: string;
    try {
      const response = await this.fetch(this.url, {
        signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`the catalog answered ${response.status}`);
      text = new TextDecoder().decode(await readLimited(response, CATALOG_LIMITS.indexBytes));
      index = parseCatalogIndex(text);
    } catch (e) {
      const upgrade = e instanceof KodelError && e.code === "UNSUPPORTED_FORMAT";
      await writeAtomic(
        this.statusFile,
        JSON.stringify({
          v: 1,
          ...(previous.copy_at === undefined ? {} : { copy_at: previous.copy_at }),
          tried_at,
          error: upgrade ? "the plugin catalog needs a newer kodel" : messageOf(e),
          ...(upgrade ? { needs_upgrade: true } : {}),
        } satisfies CatalogStatus),
      );
      return this.read();
    }
    // The files first, the index last: a copy never names a file that is not here.
    const failed: string[] = [];
    for (const name of catalogAssets(index)) {
      try {
        await this.fetchAsset(name);
      } catch (e) {
        failed.push(`${name}: ${messageOf(e)}`);
      }
    }
    await writeAtomic(this.indexFile, text);
    await writeAtomic(
      this.statusFile,
      JSON.stringify({
        v: 1,
        copy_at: tried_at,
        tried_at,
        ...(failed.length === 0
          ? {}
          : { error: `${failed.length} file(s) of the catalog could not be downloaded` }),
      } satisfies CatalogStatus),
    );
    return this.read();
  }

  private async fetchAsset(name: string): Promise<void> {
    const hash = catalogAssetHash(name);
    if (hash === undefined) throw new Error("not a file of the catalog");
    const file = this.assetFile(name);
    if (
      await stat(file).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return;
    const response = await this.fetch(new URL(name, this.url).toString(), {
      signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`answered ${response.status}`);
    const limit = name.endsWith(".png") ? CATALOG_LIMITS.pngBytes : CATALOG_LIMITS.markdownBytes;
    const data = await readLimited(response, limit);
    if (sha256(data) !== hash) throw new Error("its bytes are not the ones the index names");
    await writeAtomic(file, data);
  }

  /**
   * The bytes of a file the copy names, by its sha256 and kind. A hash the index does not name is refused, whatever
   * is on disk: the route serves the catalog's files and nothing else.
   */
  async asset(hash: string, kind: "png" | "md"): Promise<Uint8Array | undefined> {
    const { index } = await this.read();
    if (index === undefined) return undefined;
    const name = `a/${hash}.${kind}`;
    if (!catalogAssets(index).includes(name)) return undefined;
    try {
      const data = await readFile(this.assetFile(name));
      return sha256(data) === hash ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /** Remove the copy (tests; the window has no such button). */
  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}

/**
 * The node's catalog: the store, refreshed at start and every `CATALOG_REFRESH_MS`. `get()` answers from the copy at
 * once and starts a refresh in the background when the copy is due. After a download that worked, `afterRefresh` runs
 * (the look for updates of the plugins of the catalog, TASK-Y5R7, task 5), one pass at a time: a refresh while a pass
 * runs starts none.
 */
export class NodeCatalog {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pass: Promise<void> | undefined;
  /** The copy downloaded while a pass ran: the pass runs once more for it. */
  private again: CatalogView | undefined;
  constructor(
    readonly store: CatalogStore,
    private readonly afterRefresh?: (view: CatalogView) => Promise<void>,
  ) {}

  start(): void {
    if (this.timer !== undefined) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, CATALOG_REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  async get(): Promise<CatalogView> {
    if (await this.store.due()) void this.refresh();
    return this.store.read();
  }

  /**
   * Download the copy, then run the pass after it when the download worked; never throws. A copy that arrives while
   * a pass runs is looked at once that pass ends, not 6 hours later.
   */
  async refresh(): Promise<CatalogView | undefined> {
    const view = await this.store.refresh().catch(() => undefined);
    if (
      view === undefined ||
      view.state !== "fresh" ||
      view.index === undefined ||
      this.afterRefresh === undefined
    ) {
      return view;
    }
    if (this.pass !== undefined) {
      this.again = view;
      return view;
    }
    const hook = this.afterRefresh;
    this.pass = (async () => {
      let next: CatalogView | undefined = view;
      while (next !== undefined) {
        this.again = undefined;
        await hook(next).catch(() => undefined);
        next = this.again;
      }
    })().finally(() => {
      this.pass = undefined;
    });
    await this.pass;
    return view;
  }
}
