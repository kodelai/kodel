/**
 * The records of the plugins installed on a node (TASK-Y5R7, task 6), under the state base:
 *
 *   <base>/plugins/installed/<id>.json        one record per plugin (`installed.ts` of pipeline-core)
 *   <base>/plugins/installed/<id>.offer.json  a newer version of a plugin the node found (`PluginOffer`)
 *   <base>/plugins/installed/audit.jsonl      the decisions about every plugin of the node, one line each (v2)
 *   <base>/plugins/installed/.lock            held while a record is written
 *
 * The files are the node's own, 0600 in a folder of 0700, written through a temporary file and a rename so a reader
 * never sees half of one. Nothing here runs plugin code.
 */
import { randomBytes } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { CONNECTOR_CATALOG_FILE, KodelError, parseConnectorCatalog } from "@kodel-ai/pipeline-core";
import {
  decodePluginRecord,
  encodePluginAuditLine,
  encodePluginRecord,
  PLUGIN_AUDIT_VERSION,
  PLUGIN_ID,
  type PluginAuditLine,
  type PluginOffer,
  type PluginRecord,
  parsePluginAudit,
  parsePluginOffer,
} from "@kodel-ai/pipeline-core/plugins";
import { parse } from "yaml";
import { withDirLock } from "../dir-lock";

export class InstalledPlugins {
  constructor(readonly base: string) {}

  get dir(): string {
    return join(this.base, "plugins", "installed");
  }
  file(id: string): string {
    if (!PLUGIN_ID.test(id)) {
      throw new KodelError("INVALID_ARGUMENTS", `"${id}" is not the id of a plugin`);
    }
    return join(this.dir, `${id}.json`);
  }
  get auditFile(): string {
    return join(this.dir, "audit.jsonl");
  }

  /** The record of a plugin; undefined when it has none. A record this kodel cannot read is refused with its reason. */
  async read(id: string): Promise<PluginRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.file(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return decodeText(id, text);
  }

  /**
   * Every record of the node this kodel reads, by id; a record it cannot read (written by a newer kodel, damaged) is
   * left out here and named by `scan`. Nothing of such a plugin runs: its own reads (`read`) refuse.
   */
  async list(): Promise<PluginRecord[]> {
    return (await this.scan()).records;
  }

  /** Every record of the node, and the ids of those this kodel cannot read with why. */
  async scan(): Promise<{
    records: PluginRecord[];
    unreadable: { plugin: string; reason: string }[];
  }> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { records: [], unreadable: [] };
      throw error;
    }
    const records: PluginRecord[] = [];
    const unreadable: { plugin: string; reason: string }[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".json") || name.endsWith(".offer.json")) continue;
      const id = name.slice(0, -".json".length);
      if (!PLUGIN_ID.test(id)) continue;
      try {
        const record = await this.read(id);
        if (record !== undefined) records.push(record);
      } catch (error) {
        unreadable.push({
          plugin: id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { records, unreadable };
  }

  /**
   * Read, change and write one record under the node's lock of the records, so two changes at once both land. `f`
   * returns the record to write, or undefined to remove it; what it returns is what was written.
   */
  async change(
    id: string,
    f: (
      now: PluginRecord | undefined,
    ) => Promise<PluginRecord | undefined> | PluginRecord | undefined,
  ): Promise<PluginRecord | undefined> {
    return this.withLock(async () => {
      const next = await f(await this.read(id));
      if (next === undefined) {
        await rm(this.file(id), { force: true });
        return undefined;
      }
      await this.writeHeld(id, next);
      return next;
    });
  }

  /** `f` under the node's lock of the records: the migration writes several of them, and the catalog, within it. */
  async withLock<T>(f: () => Promise<T>): Promise<T> {
    await this.ownFolder();
    return withDirLock(join(this.dir, ".lock"), f, { staleMs: 30_000, waitMs: 30_000 });
  }

  /** Write a record while the lock is held (`withLock`). */
  async writeHeld(id: string, record: PluginRecord): Promise<void> {
    if (record.plugin !== id) {
      throw new KodelError("INVALID_ARGUMENTS", `the record of "${record.plugin}" is not "${id}"`);
    }
    await this.ownFolder();
    await this.writePrivate(this.file(id), encodePluginRecord(record));
  }

  /** A newer version of a plugin the node found, kept beside its record: never part of what a project runs. */
  offerFile(id: string): string {
    return join(this.dir, `${id}.offer.json`);
  }

  async readOffer(id: string): Promise<PluginOffer | undefined> {
    try {
      return parsePluginOffer(await readFile(this.offerFile(id), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async writeOffer(offer: PluginOffer): Promise<void> {
    await this.ownFolder();
    await this.writePrivate(this.offerFile(offer.plugin), `${JSON.stringify(offer, null, 2)}\n`);
  }

  async removeOffer(id: string): Promise<void> {
    await rm(this.offerFile(id), { force: true });
  }

  /** Add one line to the node's audit of plugin decisions. */
  async audit(line: Omit<PluginAuditLine, "v">): Promise<void> {
    await this.ownFolder();
    await appendFile(
      this.auditFile,
      `${encodePluginAuditLine({ v: PLUGIN_AUDIT_VERSION, ...line })}\n`,
      { mode: 0o600 },
    );
  }

  /** The decisions of the node's audit, oldest first; of one plugin with `id`. */
  async readAudit(id?: string): Promise<PluginAuditLine[]> {
    let text: string;
    try {
      text = await readFile(this.auditFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const lines = parsePluginAudit(text);
    return id === undefined ? lines : lines.filter((l) => l.plugin === id);
  }

  private async ownFolder(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  private async writePrivate(file: string, text: string): Promise<void> {
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  }
}

function decodeText(id: string, text: string): PluginRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", `the record of plugin "${id}" is not JSON`);
  }
  const read = decodePluginRecord(raw);
  if (!read.ok) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      read.code === "NEWER_FORMAT"
        ? `the record of plugin "${id}" is ${read.why}`
        : `the record of plugin "${id}" cannot be read: ${read.why}`,
      undefined,
      { plugin: id },
    );
  }
  if (read.record.plugin !== id) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the record of plugin "${id}" names "${read.record.plugin}"`,
      undefined,
      { plugin: id },
    );
  }
  return read.record;
}

/** The folders of the projects' trust under the base: `trust/projects/<id>`, `trust/checkouts/<key>`. */
async function trustFolders(base: string): Promise<string[]> {
  const out: string[] = [];
  for (const kind of ["projects", "checkouts"]) {
    let names: string[];
    try {
      names = await readdir(join(base, "trust", kind));
    } catch {
      continue;
    }
    for (const name of names.sort()) out.push(join(base, "trust", kind, name));
  }
  return out;
}

/**
 * Remove what the projects and the catalog kept of a plugin's trust before its one record: its trust files (with the
 * offers and refs beside them) in every project, and the approval of the connector the record took in, once the
 * catalog no longer has it. A person's decision in this kodel does it, so a process of an older kodel that still
 * watches one of those files (`trust-guard.ts`) stops instead of running on a trust the person changed.
 */
export async function forgetOldTrust(base: string, record: PluginRecord): Promise<void> {
  const id = record.plugin;
  for (const dir of await trustFolders(base)) {
    for (const name of [`${id}.json`, `${id}.offer.json`, `${id}.ref.json`]) {
      await rm(join(dir, name), { force: true });
    }
  }
  const names = new Set<string>();
  for (const from of record.migrated?.from ?? []) {
    if (from.startsWith("connector:")) names.add(from.slice("connector:".length));
  }
  if (names.size === 0) return;
  // Read here, not through the connectors' store: the store of the records is below it.
  let listed: Record<string, unknown>;
  try {
    const text = await readFile(join(base, "connectors", CONNECTOR_CATALOG_FILE), "utf8");
    listed = parseConnectorCatalog(parse(text)).connectors;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    listed = {};
  }
  for (const name of names) {
    if (listed[name] === undefined) {
      await rm(join(base, "trust", "connectors", `${name}.json`), { force: true });
    }
  }
}
