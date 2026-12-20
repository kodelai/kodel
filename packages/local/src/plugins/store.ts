/**
 * The plugins of a node on disk (TASK-PC62, docs/plans/plugin_design.md, "Trust"), all under the state
 * base and beside, never inside, the history base `<base>/projects/`:
 *
 *   <base>/plugins/local/<id>/            folders the person put there
 *   <base>/plugins/git/<id>/<commit>/     git sources, fetched by the node
 *   <base>/plugins/storage/<id>/          each plugin's own writable folder
 *   <base>/trust/<project>/<id>.json      a person's trust, per project and plugin
 *   <base>/trust/<project>/<id>.offer.json a newer version the node found (api 2, part 4): an update to show
 *   <base>/trust/<project>/<id>.ref.json  the branch or tag a git plugin follows (api 2, part 4)
 *   <base>/trust/<project>/audit.jsonl    every trust decision of the project's plugins (part 4)
 *   <base>/verified/<tree hash>/          the copy that runs, written at trust
 *   <base>/secrets/projects/<project>.json the project's secrets (../project-secrets.ts)
 *
 * A plugin bundled with kodel (`from: builtin:<name>`, `bundled.ts`) runs from kodel's own folder and its code is
 * trusted with kodel: it has no verified copy, and no trust record while its source gives no options. Its options are
 * the settings file's, and one decides where the node's sign-in goes (the GitHub plugin's `api_url`): a bundled source
 * with options is trusted by the person like any other, its record pinning that source (not kodel's code). A version
 * of a plugin developed on the node (`from: plugin:<id>@v<N>`, `dev.ts`) runs from its own copy and is trusted on the
 * whole node by the person's acceptance of it: it has no trust record of a project either.
 *
 * A plugin with one record (`<base>/plugins/installed/<id>.json`, TASK-Y5R7) is trusted once on the node: every
 * read and decision of a project then goes to the record (its trust, cuts, offer and ref), never to the project's
 * trust files, which a person's first decision in this kodel removes (`forgetOldTrust`).
 *
 * Nothing here runs plugin code; `prepare` says what may run and from where.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  canonicalConfig,
  canonicalConfigV2,
  carriedOff,
  changedParts,
  checkApi,
  checkOffKeys,
  formatFrom,
  grantedManifest,
  legacyCanonicalConfig,
  type PluginFrom,
  type PluginManifest,
  type PluginOffer,
  type PluginPart,
  type PluginRecord,
  type PluginVersionRecord,
  POLICY_KEYS,
  parseFrom,
  parsePluginOffer,
  parsePluginRef,
  parseTrustAudit,
  parseTrustRecord,
  TRUST_AUDIT_VERSION,
  TRUST_RECORD_VERSION,
  type TrustAuditLine,
  type TrustHashes,
  type TrustRecord,
  type TrustSummary,
  type TrustVia,
  trustSummary,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { bundledPluginsDir } from "./bundled";
import { preparedVersion, versionDir } from "./dev";
import { forgetOldTrust, InstalledPlugins } from "./installed-store";
import { recordCode, recordConfigHash, recordStamp } from "./record-code";
import { copyTree, hashTree, type InspectedPlugin, inspectPlugin } from "./tree";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

/** The entry of a plugin in the person's settings: for a tracker, a source of `tasks.sources`. */
export interface PluginEntry {
  /** `plugin:<id>` for a tracker. */
  kind: string;
  from: string;
  options?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PreparedPlugin {
  id: string;
  manifest: PluginManifest;
  options: Record<string, unknown>;
  /** The verified copy: what runs. */
  root: string;
  entry: string;
  storageDir: string;
  /** Absent for a plugin bundled with kodel, which is trusted with kodel. */
  record?: TrustRecord;
  bundled?: true;
  /** A version of a plugin developed on the node: trusted by the person's acceptance of it. */
  accepted?: PluginVersionRecord;
}

export interface PluginCandidate extends InspectedPlugin {
  from: PluginFrom;
  options: Record<string, unknown>;
  hashes: TrustHashes;
  summary: TrustSummary;
  record: TrustRecord | undefined;
  /** What changed since the record, empty when it matches (and for a plugin bundled with kodel). */
  changed: ("code" | "manifest" | "config")[];
  /** Bundled with kodel (`builtin:<name>`): trusted with kodel, never by a record. */
  bundled?: true;
  /** A version of a plugin developed on the node (`plugin:<id>@v<N>`): trusted by its acceptance. */
  accepted?: PluginVersionRecord;
  /**
   * The record was written before the policies left the trust hash and pins the whole entry: the policies of the
   * settings file are then a person's, kept in force until the node keeps its own (`policies.ts`).
   */
  legacy?: true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class PluginStore {
  /** `bundled` is the folder of the plugins kodel ships (`bundledPluginsDir`). */
  constructor(
    readonly base: string,
    readonly bundled: string = bundledPluginsDir(),
  ) {}

  localDir(id: string): string {
    return join(this.base, "plugins", "local", id);
  }
  gitDir(id: string, commit: string): string {
    return join(this.base, "plugins", "git", id, commit);
  }
  storageDir(id: string): string {
    return join(this.base, "plugins", "storage", id);
  }
  /** `project` is the project's folder relative to the base (`projects/<id>`, `checkouts/<key>`). */
  trustFile(project: string, id: string): string {
    return join(this.base, "trust", ...project.split("/"), `${id}.json`);
  }
  /** A newer version of a plugin the node found for the project (api 2): what the person may update to. */
  offerFile(project: string, id: string): string {
    return join(this.base, "trust", ...project.split("/"), `${id}.offer.json`);
  }
  /** The branch or tag a git plugin of the project follows. */
  refFile(project: string, id: string): string {
    return join(this.base, "trust", ...project.split("/"), `${id}.ref.json`);
  }
  /** Every trust decision of the project's plugins, one JSON line each. */
  auditFile(project: string): string {
    return join(this.base, "trust", ...project.split("/"), "audit.jsonl");
  }
  verifiedDir(treeHash: string): string {
    return join(this.base, "verified", treeHash);
  }

  /** Where the code of a source is on this node. */
  sourceDir(id: string, from: PluginFrom): string {
    if (from.kind === "builtin") return join(this.bundled, from.name);
    if (from.kind === "version") return versionDir(this.base, from.id, from.version);
    if (from.kind === "git") {
      const dir = this.gitDir(id, from.commit);
      return from.subdir ? join(dir, ...from.subdir.split("/")) : dir;
    }
    return from.path.startsWith("~/") ? join(homedir(), from.path.slice(2)) : from.path;
  }

  /** Keep the copy of the code a person trusted, so a later change of it can be shown file by file. */
  async keepVerified(inspected: InspectedPlugin): Promise<void> {
    await copyTree(inspected.root, inspected.tree, this.verifiedDir(inspected.tree.hash));
  }

  /** The plugin's one record on this node; undefined while it has none (its trust is then the projects'). */
  async installedRecord(id: string): Promise<PluginRecord | undefined> {
    return new InstalledPlugins(this.base).read(id);
  }

  async readTrust(project: string, id: string): Promise<TrustRecord | undefined> {
    try {
      return parseTrustRecord(await readFile(this.trustFile(project, id), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  /** Take the person's trust away: of the project, or, for a plugin with one record, of the node. */
  async removeTrust(project: string, id: string): Promise<boolean> {
    if ((await this.installedRecord(id)) !== undefined) {
      let had = false;
      const written = await new InstalledPlugins(this.base).change(id, (r) => {
        if (r === undefined) return undefined;
        had = r.trust !== undefined;
        const { trust: _t, ...rest } = r;
        return rest;
      });
      if (written !== undefined) await forgetOldTrust(this.base, written);
      return had;
    }
    const file = this.trustFile(project, id);
    await rm(this.offerFile(project, id), { force: true });
    await rm(this.refFile(project, id), { force: true });
    try {
      await rm(file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  }

  /**
   * Whether the trust a process was started under still holds: the same record, with the same permissions off. A
   * record taken away or written anew (an update, a change of the permissions) is a no: the process stops, and the
   * next start reads the trust again.
   */
  async stillTrusted(project: string, id: string, record: TrustRecord): Promise<boolean> {
    const part = recordParts.get(record);
    if (part !== undefined) {
      // Started under a plugin's one record: the same record, with the same part on here, still holds.
      const now = await new InstalledPlugins(this.base).read(id).catch(() => undefined);
      return (
        now !== undefined && record.hashes.config === sha256(recordStamp(now, { project, part }))
      );
    }
    let now: TrustRecord | undefined;
    try {
      now = await this.readTrust(project, id);
    } catch {
      return false;
    }
    return (
      now !== undefined &&
      now.trusted_at === record.trusted_at &&
      now.hashes.tree === record.hashes.tree &&
      now.hashes.manifest === record.hashes.manifest &&
      now.hashes.config === record.hashes.config &&
      (now.off ?? []).join("\n") === (record.off ?? []).join("\n")
    );
  }

  async readOffer(project: string, id: string): Promise<PluginOffer | undefined> {
    if ((await this.installedRecord(id)) !== undefined) {
      return new InstalledPlugins(this.base).readOffer(id);
    }
    try {
      return parsePluginOffer(await readFile(this.offerFile(project, id), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  async writeOffer(project: string, offer: PluginOffer): Promise<void> {
    if ((await this.installedRecord(offer.plugin)) !== undefined) {
      await new InstalledPlugins(this.base).writeOffer(offer);
      return;
    }
    await this.writePrivate(
      this.offerFile(project, offer.plugin),
      `${JSON.stringify(offer, null, 2)}\n`,
    );
  }

  async removeOffer(project: string, id: string): Promise<void> {
    if ((await this.installedRecord(id)) !== undefined) {
      await new InstalledPlugins(this.base).removeOffer(id);
      return;
    }
    await rm(this.offerFile(project, id), { force: true });
  }

  /** The ref a git plugin follows; undefined when none was kept (an older add, a folder). */
  async readRef(project: string, id: string): Promise<string | undefined> {
    const kept = await this.installedRecord(id).catch(() => undefined);
    if (kept !== undefined) return kept.source.ref;
    try {
      return parsePluginRef(await readFile(this.refFile(project, id), "utf8")).ref;
    } catch {
      return undefined;
    }
  }

  async writeRef(project: string, id: string, ref: string): Promise<void> {
    if ((await this.installedRecord(id)) !== undefined) {
      await new InstalledPlugins(this.base).change(id, (r) =>
        r === undefined ? undefined : { ...r, source: { ...r.source, ref } },
      );
      return;
    }
    await this.writePrivate(
      this.refFile(project, id),
      `${JSON.stringify({ v: 1, plugin: id, ref }, null, 2)}\n`,
    );
  }

  /** Add one line to the audit of the project's trust decisions. */
  async audit(project: string, line: Omit<TrustAuditLine, "v">): Promise<void> {
    if ((await this.installedRecord(line.plugin).catch(() => undefined)) !== undefined) {
      await new InstalledPlugins(this.base).audit({ ...line, project });
      return;
    }
    const file = this.auditFile(project);
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    await appendFile(file, `${JSON.stringify({ v: TRUST_AUDIT_VERSION, ...line })}\n`, {
      mode: 0o600,
    });
  }

  /** The trust decisions of the project's plugins, oldest first; of one plugin with `id`. */
  async readAudit(project: string, id?: string): Promise<TrustAuditLine[]> {
    let text: string;
    try {
      text = await readFile(this.auditFile(project), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const lines = parseTrustAudit(text);
    return id === undefined ? lines : lines.filter((l) => l.plugin === id);
  }

  private async writePrivate(file: string, text: string): Promise<void> {
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  }

  /**
   * Read a plugin as it is now, against the person's entry and the trust record: data only. This is
   * what `trust` shows and what every start checks.
   */
  async inspect(
    project: string,
    id: string,
    entry: PluginEntry,
    /** `any`: a plugin of an api this kodel does not run yet is read too (its manifest as data, nothing runs). */
    opts: {
      api?: "runnable" | "any";
      /** Read against the project's own trust file, as before the plugin's record: what the migration checks. */
      projectTrust?: boolean;
    } = {},
  ): Promise<PluginCandidate> {
    const from = parseFrom(entry.from);
    let accepted: PluginVersionRecord | undefined;
    if (from.kind === "version") {
      if (from.id !== id) {
        throw new KodelError(
          "CONFIG_INVALID",
          `the source of plugin "${id}" names a version of another plugin: ${entry.from}`,
          undefined,
          { plugin: id },
        );
      }
      accepted = (await preparedVersion(this.base, from.id, from.version)).record;
    }
    const dir = this.sourceDir(id, from);
    const inspected = await inspectPlugin(dir, id);
    if (opts.api !== "any") checkApi(inspected.manifest);
    const checked = validateOptions(inspected.manifest.options, entry.options);
    if (!checked.ok) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the options of plugin "${id}" cannot be used: ${checked.issues.join("; ")}`,
        checked.issues,
        { plugin: id },
      );
    }
    const hashes: TrustHashes = {
      tree: inspected.tree.hash,
      manifest: sha256(inspected.manifestText),
      // Api 2: the options are set before or after the trust without touching it, but those the network links to.
      config: sha256(
        inspected.manifest.api === 2
          ? canonicalConfigV2(entry, inspected.manifest)
          : canonicalConfig(entry),
      ),
    };
    const bundled = from.kind === "builtin";
    const bundledWithOptions = bundled && Object.keys(entry.options ?? {}).length > 0;
    const kept =
      accepted === undefined && opts.projectTrust !== true
        ? await this.installedRecord(id)
        : undefined;
    if (kept !== undefined) {
      return this.inspectRecord(project, id, entry, kept, { inspected, from, checked, hashes });
    }
    if (accepted !== undefined && accepted.hashes.tree !== hashes.tree) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `the code of ${entry.from} is not what was accepted`,
        undefined,
        { plugin: id },
      );
    }
    const record =
      (bundled && !bundledWithOptions) || accepted ? undefined : await this.readTrust(project, id);
    let changed: ("code" | "manifest" | "config")[] = bundled
      ? // kodel's own code and manifest change with kodel; only the source the person trusted is pinned.
        bundledWithOptions && record?.hashes.config !== hashes.config
        ? ["config"]
        : []
      : accepted
        ? []
        : record
          ? changedParts(record, hashes)
          : ["code", "manifest", "config"];
    const legacy =
      !bundled &&
      inspected.manifest.api !== 2 &&
      record !== undefined &&
      changed.includes("config") &&
      record.hashes.config === sha256(legacyCanonicalConfig(entry));
    if (legacy) changed = changed.filter((part) => part !== "config");
    const source: Record<string, unknown> = {};
    // The policies are not part of what is trusted: the person reads them apart (`PluginStatus.policies`).
    for (const [k, v] of Object.entries(entry)) {
      if (k !== "options" && k !== "from" && !(POLICY_KEYS as readonly string[]).includes(k))
        source[k] = v;
    }
    return {
      ...inspected,
      from,
      options: checked.options,
      hashes,
      summary: trustSummary({
        manifest: inspected.manifest,
        from: bundled ? `bundled with kodel ${inspected.manifest.version}` : formatFrom(from),
        options: checked.options,
        source,
        hashes,
        files: inspected.tree.files.length,
        bytes: inspected.tree.bytes,
      }),
      record,
      changed,
      ...(bundled ? { bundled: true as const } : {}),
      ...(accepted ? { accepted } : {}),
      ...(legacy ? { legacy: true as const } : {}),
    };
  }

  /**
   * Record a person's trust of exactly what `inspect` showed. `shown` are the hashes the person saw:
   * when the plugin changed in between, nothing is recorded. Writes the verified copy first.
   */
  async trust(
    project: string,
    id: string,
    entry: PluginEntry,
    via: TrustVia,
    now: Date,
    shown?: TrustHashes,
    /**
     * Api 2: the keys of the permissions the person turned off. Absent: those off in the record before, which still
     * name a permission (a person's cuts carry over to a new version).
     */
    off?: readonly string[],
    /** `exact`: `off` is the whole list (an update computed it), not added to the cuts of the record. */
    o: { exact?: boolean } = {},
  ): Promise<TrustRecord> {
    const c = await this.inspect(project, id, entry);
    const kept = c.accepted === undefined ? await this.installedRecord(id) : undefined;
    if (c.accepted) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${entry.from} is trusted on this node by its acceptance; there is nothing to trust`,
        undefined,
        { plugin: id },
      );
    }
    if (c.bundled && Object.keys(entry.options ?? {}).length === 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is bundled with kodel and trusted with it; there is nothing to trust`,
        undefined,
        { plugin: id },
      );
    }
    if (
      shown !== undefined &&
      (shown.tree !== c.hashes.tree ||
        shown.manifest !== c.hashes.manifest ||
        shown.config !== c.hashes.config)
    ) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${id}" changed since it was shown; look at it again before trusting it`,
        undefined,
        { plugin: id, changed: changedParts({ hashes: shown } as TrustRecord, c.hashes) },
      );
    }
    // A bundled plugin runs from kodel's own folder: its record pins the source, and there is no copy to keep.
    const cut =
      c.manifest.api !== 2
        ? []
        : // The person's earlier cuts always carry over; `off` adds to them (`setOff` takes one back).
          checkOffKeys(
            c.manifest,
            o.exact === true && off !== undefined
              ? off
              : [...carriedOff(c.manifest, c.record?.off ?? []), ...(off ?? [])],
          );
    if (c.manifest.api !== 2 && off !== undefined && off.length > 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is of plugin api 1: its permissions cannot be turned off one by one`,
        undefined,
        { plugin: id },
      );
    }
    if (!c.bundled) await copyTree(c.root, c.tree, this.verifiedDir(c.hashes.tree));
    if (kept !== undefined) return this.trustRecord(project, id, c, via, now, cut);
    return this.writeRecord(project, {
      v: TRUST_RECORD_VERSION,
      project,
      plugin: id,
      trusted_at: now.toISOString(),
      via,
      hashes: c.hashes,
      version: c.manifest.version,
      from: formatFrom(c.from),
      ...(cut.length === 0 ? {} : { off: cut }),
    });
  }

  /**
   * A person's change of which permissions of a trusted plugin of api 2 are off; the code, the manifest and the config
   * must be what the record pins. The record is written anew, so every process started under the old one stops.
   */
  async setOff(
    project: string,
    id: string,
    entry: PluginEntry,
    off: readonly string[],
    via: TrustVia,
    now: Date,
  ): Promise<TrustRecord> {
    const c = await this.inspect(project, id, entry, { api: "any" });
    if (c.manifest.api !== 2) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is of plugin api 1: its permissions cannot be turned off one by one`,
        undefined,
        { plugin: id },
      );
    }
    if (c.record === undefined || c.changed.length > 0) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        c.record === undefined
          ? `plugin "${id}" is not trusted: trust it first, then turn its permissions off`
          : `plugin "${id}" changed since it was trusted (${c.changed.join(", ")}): trust it again first`,
        undefined,
        { plugin: id },
      );
    }
    const cut = checkOffKeys(c.manifest, off);
    if ((await this.installedRecord(id)) !== undefined) {
      const written = await new InstalledPlugins(this.base).change(id, (r) => {
        if (r?.trust === undefined) return r;
        const { off: _cuts, ...others } = r;
        return {
          ...others,
          trust: { ...r.trust, trusted_at: now.toISOString(), via },
          ...(cut.length === 0 ? {} : { off: cut }),
        };
      });
      if (written === undefined)
        throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" is not installed`);
      await forgetOldTrust(this.base, written);
      return heldTrust(project, written, c.hashes);
    }
    const { off: _old, ...rest } = c.record;
    return this.writeRecord(project, {
      ...rest,
      trusted_at: now.toISOString(),
      via,
      ...(cut.length === 0 ? {} : { off: cut }),
    });
  }

  /**
   * A plugin with one record read for a project: its trust is the record's. The config a project runs with is the
   * options in force there; a change of the node's network options since the trust, or of the project's since it was
   * turned on, is a change of the config.
   */
  private async inspectRecord(
    project: string,
    id: string,
    entry: PluginEntry,
    kept: PluginRecord,
    read: {
      inspected: InspectedPlugin;
      from: PluginFrom;
      checked: { options: Record<string, unknown> };
      hashes: TrustHashes;
    },
  ): Promise<PluginCandidate> {
    const { inspected, from, checked } = read;
    const manifest = inspected.manifest;
    const bundled = from.kind === "builtin";
    const nodeConfig = recordConfigHash(from, kept.options ?? {}, manifest);
    const projectConfig = recordConfigHash(from, entry.options ?? {}, manifest);
    const hashes: TrustHashes = { ...read.hashes, config: projectConfig };
    const trust = kept.trust;
    const pinned = kept.projects[project]?.config;
    const configChanged =
      trust === undefined ||
      trust.hashes.config !== nodeConfig ||
      (pinned !== undefined && pinned !== projectConfig);
    const withOptions = Object.keys(entry.options ?? {}).length > 0;
    let changed: ("code" | "manifest" | "config")[];
    if (bundled) changed = withOptions && configChanged ? ["config"] : [];
    else if (trust === undefined) changed = ["code", "manifest", "config"];
    else {
      changed = [
        ...(trust.hashes.tree === hashes.tree ? [] : (["code"] as const)),
        ...(trust.hashes.manifest === hashes.manifest ? [] : (["manifest"] as const)),
        ...(configChanged ? (["config"] as const) : []),
      ];
    }
    const record = trust === undefined ? undefined : heldTrust(project, kept, hashes);
    const source: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (k !== "options" && k !== "from" && !(POLICY_KEYS as readonly string[]).includes(k))
        source[k] = v;
    }
    return {
      ...inspected,
      from,
      options: checked.options,
      hashes,
      summary: trustSummary({
        manifest,
        from: bundled ? `bundled with kodel ${manifest.version}` : formatFrom(from),
        options: checked.options,
        source,
        hashes,
        files: inspected.tree.files.length,
        bytes: inspected.tree.bytes,
      }),
      record,
      changed,
      ...(bundled ? { bundled: true as const } : {}),
    };
  }

  /**
   * The person's trust written into a plugin's one record: its source and code as `inspect` read them, the cuts, the
   * node's network options pinned; in the project it was given from, its parts turn on with the options in force there
   * as the person saw them. Every old trust file of the plugin goes, so a process of an older kodel stops.
   */
  private async trustRecord(
    project: string,
    id: string,
    c: PluginCandidate,
    via: TrustVia,
    now: Date,
    cut: readonly string[],
  ): Promise<TrustRecord> {
    const written = await new InstalledPlugins(this.base).change(id, (r) => {
      if (r === undefined) return undefined;
      const from = formatFrom(c.from);
      const { off: _cuts, ...others } = r;
      const here = r.projects[project] ?? { parts: {} };
      const parts = { ...here.parts };
      for (const part of ["tasks", "code"] as const) {
        if (parts[part] !== undefined) parts[part] = { on: true };
      }
      if (parts.tasks === undefined) parts.tasks = { on: true };
      if (parts.code === undefined && (c.manifest.code?.hosts.length ?? 0) > 0) {
        parts.code = { on: true };
      }
      return {
        ...others,
        source: {
          from,
          ...(r.source.ref === undefined || from !== r.source.from ? {} : { ref: r.source.ref }),
        },
        trust: {
          trusted_at: now.toISOString(),
          via,
          version: c.manifest.version,
          hashes: {
            tree: c.hashes.tree,
            manifest: c.hashes.manifest,
            config: recordConfigHash(c.from, r.options ?? {}, c.manifest),
          },
        },
        ...(cut.length === 0 ? {} : { off: [...cut] }),
        projects: { ...r.projects, [project]: { ...here, parts, config: c.hashes.config } },
      };
    });
    if (written === undefined) {
      throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" is not installed on this node`);
    }
    await forgetOldTrust(this.base, written);
    return heldTrust(project, written, c.hashes);
  }

  private async writeRecord(project: string, record: TrustRecord): Promise<TrustRecord> {
    await this.writePrivate(
      this.trustFile(project, record.plugin),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    return record;
  }

  /**
   * What may run for this entry: the verified copy of a trusted plugin. Refuses with
   * `PLUGIN_UNTRUSTED` (naming what changed) when there is no matching record. The verified copy is
   * hashed again before each start and written again from the source only when the source still has
   * the trusted hash.
   */
  async prepare(
    project: string,
    id: string,
    entry: PluginEntry,
    /** The part of a plugin's one record the process serves here: its task source, or its code host. */
    part: PluginPart = "tasks",
  ): Promise<PreparedPlugin> {
    const kept = await new InstalledPlugins(this.base).read(id);
    if (kept !== undefined) return this.prepareRecord(project, id, kept, part);
    const c = await this.inspect(project, id, entry);
    if (c.bundled && c.changed.length > 0) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        c.record
          ? `the source of plugin "${id}" bundled with kodel changed since it was trusted (its options); only the person can trust it again`
          : `plugin "${id}" is bundled with kodel, but its source gives options (where it talks, where the node's sign-in goes); only the person can trust them`,
        undefined,
        { plugin: id, changed: c.changed, command: `kodel plugin trust ${id}` },
      );
    }
    if (c.bundled || c.accepted) {
      const storageDir = this.storageDir(id);
      await mkdir(storageDir, { recursive: true, mode: 0o700 });
      // A version accepted on the node keeps the cuts the person made of the plugin in this project.
      const kept = c.accepted
        ? await this.readTrust(project, id).catch(() => undefined)
        : undefined;
      const cuts = kept === undefined ? [] : carriedOff(c.manifest, kept.off ?? []);
      return {
        id,
        manifest: grantedManifest(c.manifest, cuts),
        options: c.options,
        root: c.root,
        entry: join(c.root, ...c.manifest.entry.split("/")),
        storageDir,
        ...(c.bundled ? { bundled: true as const } : {}),
        ...(c.accepted ? { accepted: c.accepted } : {}),
      };
    }
    if (!c.record || c.changed.length > 0) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        c.record
          ? `plugin "${id}" changed since it was trusted (${c.changed.join(", ")}); only the person can trust it again`
          : `plugin "${id}" is not trusted; only the person can turn it on`,
        undefined,
        { plugin: id, changed: c.changed, command: `kodel plugin trust ${id}` },
      );
    }
    const root = this.verifiedDir(c.hashes.tree);
    let copy: string | undefined;
    try {
      copy = (await hashTree(root, id)).hash;
    } catch {
      copy = undefined;
    }
    if (copy !== c.hashes.tree) await copyTree(c.root, c.tree, root);
    const storageDir = this.storageDir(id);
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    return {
      id,
      // What runs is what the person granted: a permission turned off is one the plugin never asked for.
      manifest: grantedManifest(c.manifest, c.record.off ?? []),
      options: c.options,
      root,
      entry: join(root, ...c.manifest.entry.split("/")),
      storageDir,
      record: c.record,
    };
  }

  /**
   * What may run for a part of a plugin's one record in a project: its code checked against the record, the part on
   * here. The trust the process holds is made of the record, so taking it away, turning the part off or changing
   * the record stops the process (`stillTrusted`).
   */
  private async prepareRecord(
    project: string,
    id: string,
    record: PluginRecord,
    part: PluginPart,
  ): Promise<PreparedPlugin> {
    const code = await recordCode(this.base, record, { project, part });
    if (!code.ok) {
      throw new KodelError("PLUGIN_UNTRUSTED", `plugin "${id}": ${code.reason}`, undefined, {
        plugin: id,
      });
    }
    const { inspected } = code;
    const root = this.verifiedDir(inspected.tree.hash);
    let copy: string | undefined;
    try {
      copy = (await hashTree(root, id)).hash;
    } catch {
      copy = undefined;
    }
    if (copy !== inspected.tree.hash) await copyTree(inspected.root, inspected.tree, root);
    const storageDir = this.storageDir(id);
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    const held: TrustRecord = {
      v: TRUST_RECORD_VERSION,
      project,
      plugin: id,
      trusted_at: record.trust?.trusted_at ?? "kodel",
      via: record.trust?.via ?? { kind: "local" },
      hashes: {
        tree: inspected.tree.hash,
        manifest: sha256(inspected.manifestText),
        config: sha256(recordStamp(record, { project, part })),
      },
      version: inspected.manifest.version,
      from: record.source.from,
      ...(code.off.length === 0 ? {} : { off: code.off }),
    };
    recordParts.set(held, part);
    return {
      id,
      manifest: grantedManifest(inspected.manifest, code.off),
      options: code.options,
      root,
      entry: join(root, ...inspected.manifest.entry.split("/")),
      storageDir,
      record: held,
      ...(code.from.kind === "builtin" ? { bundled: true as const } : {}),
    };
  }

  /** Whether a trust a process held is there to read again: its record, or the project's trust file. */
  async trustThere(project: string, id: string, record: TrustRecord): Promise<boolean> {
    if (recordParts.has(record)) {
      return (await new InstalledPlugins(this.base).read(id).catch(() => undefined)) !== undefined;
    }
    return (await this.readTrust(project, id).catch(() => undefined)) !== undefined;
  }
}

/** A plugin's one record seen as a project's trust record: what the reads and the decisions of a project return. */
function heldTrust(project: string, record: PluginRecord, hashes: TrustHashes): TrustRecord {
  const trust = record.trust;
  return {
    v: TRUST_RECORD_VERSION,
    project,
    plugin: record.plugin,
    trusted_at: trust?.trusted_at ?? new Date(0).toISOString(),
    via: trust?.via ?? { kind: "local" },
    hashes: {
      tree: trust?.hashes.tree ?? hashes.tree,
      manifest: trust?.hashes.manifest ?? hashes.manifest,
      config: hashes.config,
    },
    version: trust?.version ?? "0.0.0",
    from: record.source.from,
    ...((record.off ?? []).length === 0 ? {} : { off: [...(record.off ?? [])] }),
  };
}

/** The part of a plugin's one record each trust made by `prepare` of a record was made for. */
const recordParts = new WeakMap<TrustRecord, PluginPart>();

/** The plugin entries of a settings object: its `tasks.sources` of kind `plugin:<id>`. */
export function pluginEntriesOf(settings: unknown): { id: string; entry: PluginEntry }[] {
  const tasks = isRecord(settings) ? settings.tasks : undefined;
  const sources = isRecord(tasks) && Array.isArray(tasks.sources) ? tasks.sources : [];
  const out: { id: string; entry: PluginEntry }[] = [];
  for (const s of sources) {
    if (!isRecord(s) || typeof s.kind !== "string" || !s.kind.startsWith("plugin:")) continue;
    if (typeof s.from !== "string") continue;
    out.push({ id: s.kind.slice("plugin:".length), entry: s as PluginEntry });
  }
  return out;
}
