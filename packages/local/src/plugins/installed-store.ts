/**
 * The records of the plugins installed on a node (TASK-Y5R7, task 6), under the state base:
 *
 *   <base>/plugins/installed/<id>.json        one record per plugin (`installed.ts` of pipeline-core)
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
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  decodePluginRecord,
  encodePluginAuditLine,
  encodePluginRecord,
  PLUGIN_AUDIT_VERSION,
  PLUGIN_ID,
  type PluginAuditLine,
  type PluginRecord,
  parsePluginAudit,
} from "@kodel-ai/pipeline-core/plugins";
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

  /** Every record of the node, by id. */
  async list(): Promise<PluginRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const out: PluginRecord[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (!PLUGIN_ID.test(id)) continue;
      const record = await this.read(id);
      if (record !== undefined) out.push(record);
    }
    return out;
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
    await this.ownFolder();
    return withDirLock(
      join(this.dir, ".lock"),
      async () => {
        const next = await f(await this.read(id));
        if (next === undefined) {
          await rm(this.file(id), { force: true });
          return undefined;
        }
        if (next.plugin !== id) {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `the record of "${next.plugin}" is not "${id}"`,
          );
        }
        await this.writePrivate(this.file(id), encodePluginRecord(next));
        return next;
      },
      { staleMs: 30_000 },
    );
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
