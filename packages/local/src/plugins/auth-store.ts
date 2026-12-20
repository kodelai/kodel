/**
 * Where the node keeps the secrets and sign-ins of a plugin of api 2 (docs/plans/plugin_api_design.md, sections 5
 * and 6): `<base>/secrets/plugins/<plugin>/<source hash>/options.json` (the option fields with `"secret": true`, by
 * scope) and `.../sign-ins.json` (the tokens of its `oauth2` sign-ins and the person's own OAuth apps), mode 0600 in a folder of
 * 0700, beside the projects' secrets and outside every repository and the history base. Each file is changed under a
 * lock beside it, so a renewal of a token in one process and a person's change in another both land. The folder is
 * per source (`pluginSourceKey`): a plugin of the same id from another source has its own, and never these values.
 *
 * Nothing here gives a value to be shown: the views name who set what and when.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  decodePluginSecrets,
  decodePluginSignIns,
  encodePluginSecrets,
  encodePluginSignIns,
  PLUGIN_SECRETS_VERSION,
  PLUGIN_SIGN_INS_VERSION,
  type PluginSecretsRecord,
  type PluginSignInsRecord,
} from "@kodel-ai/pipeline-core/plugins";
import { withDirLock } from "../dir-lock";

const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/;

const SOURCE_HASH = /^[0-9a-f]{16}$/;

export const pluginAuthDir = (base: string, plugin: string, source: string): string => {
  if (!PLUGIN_ID.test(plugin)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${JSON.stringify(plugin)} is not the id of a plugin`,
    );
  }
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
  return join(base, "secrets", "plugins", plugin, hash);
};

async function readJson(file: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", `${file} is not JSON`);
  }
}

async function writePrivate(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** The two files of one plugin. */
export class PluginAuthStore {
  readonly dir: string;
  constructor(
    readonly base: string,
    readonly plugin: string,
    /** `pluginSourceKey` of where the plugin's code comes from. */
    readonly source: string,
  ) {
    this.dir = pluginAuthDir(base, plugin, source);
  }

  get secretsFile(): string {
    return join(this.dir, "options.json");
  }
  get signInsFile(): string {
    return join(this.dir, "sign-ins.json");
  }

  async readSecrets(): Promise<PluginSecretsRecord> {
    const raw = await readJson(this.secretsFile);
    if (raw === undefined) {
      return {
        v: PLUGIN_SECRETS_VERSION,
        plugin: this.plugin,
        source: this.source,
        node: {},
        projects: {},
      };
    }
    return decodePluginSecrets(raw, this.plugin, this.source);
  }

  async readSignIns(): Promise<PluginSignInsRecord> {
    const raw = await readJson(this.signInsFile);
    if (raw === undefined) {
      return {
        v: PLUGIN_SIGN_INS_VERSION,
        plugin: this.plugin,
        source: this.source,
        sign_ins: {},
        clients: {},
      };
    }
    return decodePluginSignIns(raw, this.plugin, this.source);
  }

  private async locked<T>(file: string, f: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return withDirLock(`${file}.lock`, f, { staleMs: 30_000, waitMs: 30_000 });
  }

  /** Read, change and write the secrets under the lock. `f` returns `{ write: false }` to leave the file as it is. */
  changeSecrets<T>(
    f: (
      r: PluginSecretsRecord,
    ) => Promise<{ value: T; write: boolean }> | { value: T; write: boolean },
  ): Promise<T> {
    return this.locked(this.secretsFile, async () => {
      const r = await this.readSecrets();
      const { value, write } = await f(r);
      if (write) await writePrivate(this.secretsFile, encodePluginSecrets(r));
      return value;
    });
  }

  /** Read, change and write the sign-ins under the lock. `f` returns `{ write: false }` to leave the file as it is. */
  changeSignIns<T>(
    f: (
      r: PluginSignInsRecord,
    ) => Promise<{ value: T; write: boolean }> | { value: T; write: boolean },
  ): Promise<T> {
    return this.locked(this.signInsFile, async () => {
      const r = await this.readSignIns();
      const { value, write } = await f(r);
      if (write) await writePrivate(this.signInsFile, encodePluginSignIns(r));
      return value;
    });
  }
}

/** Every secret and token value the node keeps for plugins of api 2: what it redacts. Unreadable files give none. */
export async function pluginAuthValues(base: string): Promise<string[]> {
  const folders = async (dir: string, name: RegExp): Promise<string[]> => {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && name.test(e.name))
        .map((e) => e.name);
    } catch {
      return [];
    }
  };
  const root = join(base, "secrets", "plugins");
  const out: string[] = [];
  for (const plugin of await folders(root, PLUGIN_ID)) {
    for (const hash of await folders(join(root, plugin), SOURCE_HASH)) {
      out.push(...(await valuesIn(join(root, plugin, hash), plugin)));
    }
  }
  return out;
}

/** The values of one folder, read by the source its records name. */
async function valuesIn(dir: string, plugin: string): Promise<string[]> {
  const sourceOf = (raw: unknown): string | undefined => {
    const source =
      typeof raw === "object" && raw !== null ? (raw as { source?: unknown }).source : undefined;
    return typeof source === "string" ? source : undefined;
  };
  const out: string[] = [];
  const rawSecrets = await readJson(join(dir, "options.json")).catch(() => undefined);
  const secretsSource = sourceOf(rawSecrets);
  if (secretsSource !== undefined) {
    try {
      const secrets = decodePluginSecrets(rawSecrets, plugin, secretsSource);
      for (const s of Object.values(secrets.node)) out.push(s.value);
      for (const fields of Object.values(secrets.projects)) {
        for (const s of Object.values(fields)) out.push(s.value);
      }
    } catch {}
  }
  const rawSignIns = await readJson(join(dir, "sign-ins.json")).catch(() => undefined);
  const signInsSource = sourceOf(rawSignIns);
  if (signInsSource !== undefined) {
    try {
      const signIns = decodePluginSignIns(rawSignIns, plugin, signInsSource);
      for (const s of Object.values(signIns.sign_ins)) {
        out.push(s.access_token);
        if (s.refresh_token !== undefined) out.push(s.refresh_token);
      }
      for (const c of Object.values(signIns.clients)) {
        if (c.client_secret !== undefined) out.push(c.client_secret);
      }
    } catch {}
  }
  return out;
}
