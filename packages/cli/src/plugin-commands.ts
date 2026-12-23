/**
 * `kodel plugin …` (TASK-PC62, docs/plans/plugin_design.md, "Commands"). `ls` and `doctor` only read
 * and run only trusted code; everything that changes what runs or what a plugin may do is the
 * person's (`requireHuman`): `add`, `update`, `rm`, `install`, `enable`, `disable`, `uninstall`, `secret`, `trust`,
 * `untrust`, `grant`.
 */

import { resolve } from "node:path";
import {
  type AuthResult,
  acceptDevPlugin,
  addPluginSource,
  applyPluginUpdate,
  CatalogStore,
  checkInstalledUpdate,
  checkPluginUpdate,
  commandSandbox,
  connectorPluginOf,
  createDevPlugin,
  createPluginAuth,
  devPaths,
  devPluginIds,
  disableInstalled,
  enableInstalled,
  hashTree,
  hasSourceLine,
  InstalledPlugins,
  type InstalledView,
  installedRecordOf,
  installPlugin,
  installSidecar,
  keepVerifiedCopy,
  listInstalled,
  listSidecarLogins,
  listVersions,
  NodeSecrets,
  oneInstalled,
  type PluginPlace,
  type PluginStatus,
  pluginDoctor,
  pluginPlace,
  pluginPool,
  pluginProjectKey,
  pluginStatuses,
  pullSidecarImage,
  readProjectSettings,
  recordCode,
  refuseCatalogRefetch,
  removeInstalled,
  removePluginSource,
  removeSidecarLogin,
  resolveBase,
  restoreDevPlugin,
  type SourcePolicyView,
  setPluginPermissions,
  setTaskSourcePolicies,
  sidecarPlatform,
  snapshotDevPlugin,
  sourcePolicyViews,
  trustedManifestOf,
  trustInstalled,
  trustPluginSource,
  untrustInstalled,
  untrustPluginSource,
  updateInstalled,
  writeMigration,
} from "@kodel-ai/local";
import { autostartText, KodelError, type SourceAutostart } from "@kodel-ai/pipeline-core";
import {
  type PermissionLine,
  PLUGIN_PARTS,
  type PluginPart,
  parseFrom,
  type TrustSummary,
} from "@kodel-ai/pipeline-core/plugins";
import { isCatalogRef } from "@kodel-ai/pipeline-core/registry";
import type { Command } from "commander";
import { BUILD } from "./build-info";
import { plain } from "./plain";
import { registerAuthorCommands, registerDevRun } from "./plugin-author-commands";
import { registerCatalogCommands } from "./plugin-catalog-commands";

/** The person's commands of `kodel plugin` (`human-only.ts`); `ls` and `doctor` are the agent's. */
export const PLUGIN_HUMAN_COMMANDS = [
  "plugin add",
  "plugin update",
  "plugin rm",
  "secret set",
  "secret rm",
  "plugin trust",
  "plugin untrust",
  "plugin grant",
  "plugin policy",
  "plugin options",
  "plugin accept",
  "plugin migrate",
  "plugin install",
  "plugin enable",
  "plugin disable",
  "plugin uninstall",
  "plugin sidecar install",
  "plugin logins rm",
  "plugin dev new",
  "plugin dev restore",
] as const;

export interface PluginContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  root(): Promise<string>;
  fail(message: string): never;
  requireHuman(): void;
  mustConfirm(question: string): Promise<void>;
  /** A yes or no of the person at the terminal (an added permission of an update); `mustConfirm` when absent. */
  confirm?(question: string): Promise<boolean>;
  readStdin?(): Promise<string>;
  /** One line typed at a terminal, not echoed; given only when stdin is a terminal. */
  readSecretLine?(question: string): Promise<string | undefined>;
  now?(): Date;
  /** The folder the command was run in: relative folders are read from it. */
  cwd?: string;
}

export const collect = (value: string, previous: string[] = []) => [...previous, value];

export function optionsOf(
  pairs: string[] | undefined,
  fail: (m: string) => never,
): Record<string, unknown> | undefined {
  if (!pairs || pairs.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`--option takes name=value, not "${pair}"`);
    const name = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    // JSON for lists, numbers and flags; anything else is text.
    let value: unknown = raw;
    if (/^(\[|\{|true$|false$|-?\d)/.test(raw)) {
      try {
        value = JSON.parse(raw);
      } catch {
        value = raw;
      }
    }
    out[name] = value;
  }
  return out;
}

const policy = (v: unknown, fail: (m: string) => never) => {
  if (v === undefined) return undefined;
  if (v === "off" || v === "person" || v === "agent") return v;
  return fail(`a policy is off, person or agent, not "${String(v)}"`);
};

/** The node's sign-ins a plugin asks for, as a person reads them before trusting. */
/** What a person reads before trusting: the same lines the window shows. */
export function summaryText(s: TrustSummary): string {
  const lines = [
    `${s.plugin} ${s.version}  from ${s.from}`,
    `  provides   ${s.surfaces.join(", ")}${s.capabilities?.length ? ` (${s.capabilities.join(", ")})` : ""}`,
    `  talks to   ${s.talks_to.join(", ") || "no host declared"}`,
    `  receives   ${s.receives.join("; ") || "-"}`,
    `  source     ${Object.entries(s.source)
      .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") || "-" : String(v)}`)
      .join(" ")}`,
    `  options    ${
      Object.entries(s.options)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ") || "-"
    }`,
    `  code       sha256 ${s.hashes.tree.slice(0, 4)}…${s.hashes.tree.slice(-4)} (${s.files} files, ${Math.ceil(s.bytes / 1024)} KB)`,
  ];
  return `${lines.join("\n")}\n`;
}

/** The permissions of a plugin, one per line with its key; red ones marked `!`. */
export function permissionText(lines: readonly PermissionLine[]): string {
  return lines
    .map(
      (l) =>
        `  ${l.off ? "off" : l.risk === "high" ? " ! " : "   "} ${l.text}${l.need ? ` (${l.need})` : ""}\n        key ${l.key}\n`,
    )
    .join("");
}

/** The policies of a source in one line, and its selection under it (read only: the window or settings.yaml change it). */
function policyLine(v: SourcePolicyView): string {
  const p = v.policies;
  const head = `${v.name}  create ${p.create}  transition ${p.transition}  autostart ${autostartText(p.autostart)}${p.from === "settings" ? "  (from the settings, not yet set on the node)" : ""}\n`;
  return head + selectionLines(v);
}

/** The selection of a source as a person reads it: by the names kept with it, else by the ids. */
function selectionLines(v: SourcePolicyView): string {
  const where = (v.select?.where ?? []).map((c) => {
    const values = c.values.map((id) =>
      id === "@me" ? "me" : id === "@none" ? "no value" : (c.labels?.[id] ?? id),
    );
    return `${c.name ?? c.field} ${c.op.replace("_", " ")} ${values.join(", ")}`;
  });
  const order = (v.select?.order ?? []).map((k) => `${k.name ?? k.field} ${k.dir}`);
  return (
    (where.length > 0 ? `  filters  ${where.join("; ")}\n` : "") +
    (order.length > 0 ? `  order    ${order.join(", then ")}\n` : "")
  );
}

function statusLine(s: PluginStatus): string {
  const state =
    s.state === "changed"
      ? `changed (${(s.changed ?? []).join(", ")})`
      : s.state === "broken"
        ? `broken: ${s.problem?.message}`
        : s.state;
  return `${s.id}  ${s.summary?.version ?? "?"}  ${state}\n  from ${s.from}\n`;
}

/** The files added, removed and changed since the copy the person trusted last. */
async function codeDiff(place: PluginPlace, s: PluginStatus): Promise<string[]> {
  // A bundled plugin's record pins its source only (`config`): its code is kodel's and has no trusted copy.
  if (!s.record || !s.summary || !(s.changed ?? []).includes("code")) return [];
  if (s.record.hashes.tree === s.summary.hashes.tree) return [];
  try {
    const old = await hashTree(place.store.verifiedDir(s.record.hashes.tree));
    const dir = place.store.sourceDir(s.id, parseFrom(s.from));
    const now = await hashTree(dir);
    const before = new Map(old.files.map((f) => [f.path, f.sha256]));
    const after = new Map(now.files.map((f) => [f.path, f.sha256]));
    const out: string[] = [];
    for (const [p, h] of after) {
      if (!before.has(p)) out.push(`+ ${p}`);
      else if (before.get(p) !== h) out.push(`~ ${p}`);
    }
    for (const p of before.keys()) if (!after.has(p)) out.push(`- ${p}`);
    return out.sort((a, b) => a.slice(2).localeCompare(b.slice(2)));
  } catch {
    return ["(the copy trusted last is gone; the whole plugin is new to this trust)"];
  }
}

/**
 * Whether `kodel plugin add` reads its source as a place on this machine (a folder, or a plugin bundled with kodel,
 * `builtin:github`) rather than a git url.
 */
export function isLocalPluginSource(source: string): boolean {
  return source.startsWith("/") || source.startsWith("~/") || source.startsWith("builtin:");
}

/**
 * The person's command of this kodel moves the plugins of an older one into their records before it acts
 * (TASK-Y5R7), as the node does at its start: what it changes is then the record.
 */
export async function moveIntoRecords(
  environment: Record<string, string | undefined>,
  fail: (message: string) => never,
  /**
   * A command that takes access away (untrust, disable, remove, revoke) goes on when the move fails, with `warn`
   * saying so: what the person takes away is never held back by a file of another plugin.
   */
  reducing?: { warn: (message: string) => void },
): Promise<void> {
  try {
    await writeMigration(resolveBase(environment), { by: "terminal" });
  } catch (error) {
    const why = `the plugins of this node could not be moved into their records: ${error instanceof Error ? error.message : String(error)}`;
    if (reducing === undefined) fail(why);
    reducing.warn(`warning: ${why}; this change is made all the same\n`);
  }
}

/** A plugin installed on the node as a person reads it: its source and state, then its parts in each project. */
export function installedText(v: InstalledView): string {
  const state = v.state === "changed" ? `changed (${(v.changed ?? []).join(", ")})` : v.state;
  const lines = [
    `${v.plugin}  ${v.version ?? "?"}  ${state}${v.problem === undefined ? "" : `: ${v.problem}`}`,
    isCatalogRef(v.ref)
      ? `  from the plugin catalog (${v.from})`
      : `  from ${v.from}${v.ref === undefined ? "" : ` (${v.ref})`}`,
  ];
  if (v.offer !== undefined) {
    lines.push(
      v.offer.problem === undefined
        ? `  update: ${plain(v.offer.version)} (kodel plugin update ${v.plugin})`
        : `  update: ${plain(v.offer.version)} cannot be read: ${plain(v.offer.problem)}`,
    );
  }
  for (const p of v.projects) {
    const on = Object.entries(p.parts)
      .map(([part, x]) =>
        x === undefined ? "" : x.on ? part : `${part} off (${x.reason ?? "off"})`,
      )
      .filter((x) => x !== "");
    if (on.length > 0) lines.push(`  ${p.id ?? p.project}: ${on.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

export function registerPluginCommands(program: Command, ctx: PluginContext): void {
  const place = async () => pluginPlace(await ctx.root(), ctx.environment);
  /** A person's command: refused for anyone else, then the plugins moved into their records first. */
  const human = async (reducing = false): Promise<void> => {
    ctx.requireHuman();
    await moveIntoRecords(
      ctx.environment,
      ctx.fail,
      reducing ? { warn: (m) => ctx.out(m) } : undefined,
    );
  };
  const find = async (p: PluginPlace, id: string): Promise<PluginStatus> => {
    const s = (await pluginStatuses(p)).find((x) => x.id === id);
    if (!s) ctx.fail(`no task source of this project is the plugin "${id}" (kodel plugin ls)`);
    return s;
  };

  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof KodelError) ctx.fail(e.message);
      throw e;
    }
  };
  /** A plugin installed on the node that this project has no task source of: its trust is the node's. */
  const trustsTheNode = async (p: PluginPlace, id: string): Promise<boolean> =>
    (await installedRecordOf(p.base, id)) !== undefined && !(await hasSourceLine(p, id));
  const trustNode = async (id: string, off: string[] | undefined) => {
    const base = resolveBase(ctx.environment);
    const v = await guard(() => oneInstalled(base, id));
    if (v.summary === undefined || v.shown === undefined) {
      ctx.fail(`plugin "${id}" cannot be read: ${v.problem ?? "no manifest"}`);
    }
    if (v.state === "trusted" && off === undefined) {
      ctx.out(`${id} is trusted as it is\n`);
      return;
    }
    ctx.out(summaryText(v.summary));
    if (v.permissions !== undefined) {
      const cut = new Set(off ?? v.off);
      ctx.out(
        `  may do\n${permissionText(v.permissions.map((l) => ({ ...l, off: cut.has(l.key) })))}`,
      );
    }
    if (v.state === "changed")
      ctx.out(`  changed since the last trust: ${(v.changed ?? []).join(", ")}\n`);
    await ctx.mustConfirm(
      "Trust this plugin on this node (its parts run where a person turns them on)?",
    );
    const shown = v.shown;
    await guard(() =>
      trustInstalled(base, id, {
        shown,
        ...(off === undefined ? {} : { off }),
        via: { kind: "terminal" },
        by: "terminal",
        now: ctx.now?.() ?? new Date(),
      }),
    );
    await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
    ctx.out("trusted on this node. Turn its parts on in a project: kodel plugin enable\n");
  };
  const parts = (text: string | undefined): PluginPart[] | undefined => {
    if (text === undefined) return undefined;
    const named = text
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== "");
    for (const x of named) {
      if (!(PLUGIN_PARTS as readonly string[]).includes(x)) {
        ctx.fail(`a part is tasks, tools, steps or code, not "${x}"`);
      }
    }
    return named as PluginPart[];
  };
  const placeAt = async (folder: string | undefined): Promise<PluginPlace> =>
    folder === undefined
      ? place()
      : pluginPlace(resolve(ctx.cwd ?? process.cwd(), folder), ctx.environment);

  /**
   * The update of a plugin of the catalog: the newest version of the node's copy of the catalog, checked as an install
   * is (its tree and permissions are the catalog's), never an older one; each permission it adds is asked for.
   */
  const updateFromCatalog = async (id: string, ref: string | undefined) => {
    if (ref !== undefined) {
      ctx.fail(
        `plugin "${id}" comes from the plugin catalog: it follows the catalog's versions, not a git ref`,
      );
    }
    const base = resolveBase(ctx.environment);
    const copy = await new CatalogStore({ base, environment: ctx.environment }).read();
    if (copy.index === undefined) {
      ctx.fail(
        "No copy of the plugin catalog on this node: the node downloads it while it runs (kodel daemon run)",
      );
    }
    if (copy.state !== "fresh" && copy.copy_at !== undefined) {
      ctx.out(`the copy of the plugin catalog is from ${copy.copy_at.slice(0, 10)}\n`);
    }
    const index = copy.index;
    const now = ctx.now?.() ?? new Date();
    const offered = await guard(() =>
      checkInstalledUpdate(base, id, { index, kodel: BUILD.version, now }),
    );
    const v = await guard(() => oneInstalled(base, id));
    if (offered === undefined || v.offer?.shown === undefined) {
      ctx.out(
        `${id} ${v.version ?? ""} is the newest the plugin catalog lists; nothing to update\n`,
      );
      return;
    }
    const offer = v.offer;
    const shown = offer.shown as NonNullable<typeof offer.shown>;
    ctx.out(`${id} ${v.version ?? "?"} → ${offer.version} (from the plugin catalog)\n`);
    if (offer.summary !== undefined) ctx.out(summaryText(offer.summary));
    const before = new Set((v.permissions ?? []).map((l) => l.key));
    const fresh = (offer.permissions ?? []).filter((l) => !before.has(l.key));
    // Asked for one by one only where it can be withheld: the node starts exactly those off.
    const added = v.permissions === undefined ? [] : fresh.filter((l) => l.off === true);
    for (const l of fresh.filter((x) => !added.includes(x))) ctx.out(`  new: ${plain(l.text)}\n`);
    await ctx.mustConfirm(`Update ${id} to ${offer.version}?`);
    const allow: string[] = [];
    if (added.length > 0) {
      ctx.out("It asks for more than the version in use. Each is granted only if you say yes:\n");
      const ask =
        ctx.confirm ??
        (async (q: string) => {
          await ctx.mustConfirm(q);
          return true;
        });
      for (const g of added) {
        if (
          await ask(
            `  ${g.risk === "high" ? "! " : ""}${g.text}${g.need ? ` (${g.need})` : ""}: allow it?`,
          )
        )
          allow.push(g.key);
      }
    }
    const updated = await guard(() =>
      updateInstalled(base, id, {
        shown,
        allow,
        catalog: { index, kodel: BUILD.version },
        via: { kind: "terminal" },
        by: "terminal",
        now,
      }),
    );
    await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
    const off = updated.off;
    ctx.out(
      `${id} is at ${updated.version ?? offer.version} and trusted${off.length > 0 ? `; off: ${off.join(", ")}` : ""}\n`,
    );
  };

  const plugin = program
    .command("plugin")
    .description(
      "The plugins of this project: a tracker plugin as a task source (docs/plans/plugin_design.md)",
    );

  plugin
    .command("ls")
    .description(
      "The plugin sources of this project: trusted or not, what changed, which secrets are set",
    )
    .option("--json", "the statuses as JSON")
    .action(async (opts: { json?: boolean }) => {
      const statuses = await pluginStatuses(await place());
      if (opts.json) {
        ctx.out(`${JSON.stringify(statuses, null, 2)}\n`);
        return;
      }
      if (statuses.length === 0) {
        ctx.out(
          "no plugin source in this project (a person adds one: kodel plugin add, or the project's settings in the window)\n",
        );
        return;
      }
      for (const s of statuses) ctx.out(statusLine(s));
    });

  plugin
    .command("migrate")
    .description(
      "Move the plugins of this node into their one records now (the node does it at its start): an older kodel then answers upgrade kodel for the files it moved",
    )
    .action(async () => {
      ctx.requireHuman();
      await ctx.mustConfirm(
        "Move the plugins of this node into their records? An older kodel answers 'upgrade kodel' for the files moved",
      );
      let moved: Awaited<ReturnType<typeof writeMigration>>;
      try {
        moved = await writeMigration(resolveBase(ctx.environment), { by: "terminal" });
      } catch (error) {
        ctx.fail(error instanceof Error ? error.message : String(error));
      }
      if (moved.records.length === 0 && moved.settings.length === 0) {
        ctx.out("nothing to move: every plugin of this node has its record\n");
        return;
      }
      if (moved.records.length > 0) ctx.out(`records:  ${moved.records.join(", ")}\n`);
      if (moved.settings.length > 0)
        ctx.out(`settings: ${moved.settings.join(", ")} (version 4)\n`);
      if (moved.catalog) ctx.out("catalog:  version 2 (the plugins' connectors left it)\n");
      for (const clash of moved.secrets) ctx.out(`secret kept as set last: ${clash}\n`);
    });

  plugin
    .command("installed")
    .description(
      "The plugins installed on this node, one record each, and their parts in every project",
    )
    .option("--json", "the records as JSON")
    .action(async (opts: { json?: boolean }) => {
      // The records as JSON hold the options and permissions: the person's to read, like `kodel plugin grant`.
      if (opts.json) ctx.requireHuman();
      const views = await guard(() => listInstalled(resolveBase(ctx.environment)));
      if (opts.json) {
        ctx.out(`${JSON.stringify(views, null, 2)}\n`);
        return;
      }
      if (views.length === 0) {
        ctx.out(
          "no plugin is installed on this node (a person installs one: kodel plugin install)\n",
        );
        return;
      }
      for (const v of views) ctx.out(installedText(v));
    });

  plugin
    .command("install <source>")
    .description(
      "Install a plugin on this node from a git url, a folder or builtin:<name>; it runs nowhere until trusted and turned on",
    )
    .option("--ref <ref>", "the branch or tag of a git source", "HEAD")
    .option("--path <dir>", "the plugin's folder inside the repository")
    .action(async (source: string, opts: { ref: string; path?: string }) => {
      await human();
      const local =
        isLocalPluginSource(source) || source.startsWith("./") || source.startsWith("../");
      const v = await guard(() =>
        installPlugin(resolveBase(ctx.environment), {
          ...(local
            ? {
                folder: source.startsWith("builtin:")
                  ? source
                  : resolve(ctx.cwd ?? process.cwd(), source),
              }
            : {
                git: {
                  url: source,
                  ref: opts.ref,
                  ...(opts.path === undefined ? {} : { subdir: opts.path }),
                },
              }),
          by: "terminal",
          now: ctx.now?.() ?? new Date(),
        }),
      );
      ctx.out(installedText(v));
      ctx.out(
        `installed, not trusted. Next: kodel plugin trust ${v.plugin}, then kodel plugin enable ${v.plugin}\n`,
      );
    });

  plugin
    .command("sidecar")
    .description("The sidecar of an installed plugin: what it runs beside the agents (a browser)")
    .command("install <id>")
    .description(
      "Install what the plugin's sidecar needs on this machine (sidecar.install), in the node's sandbox, checked by its sha256",
    )
    .action(async (id: string) => {
      await human();
      const base = resolveBase(ctx.environment);
      const record = await guard(async () => {
        const found = await new InstalledPlugins(base).read(id);
        if (found === undefined) {
          throw new KodelError(
            "PLUGIN_NOT_FOUND",
            `no plugin "${id}" is installed on this node (kodel plugin install)`,
          );
        }
        return found;
      });
      const code = await guard(() => recordCode(base, record));
      if (!code.ok) ctx.fail(`plugin "${id}": ${code.reason}`);
      const manifest = code.inspected.manifest;
      if (code.off.includes("sidecar")) {
        ctx.fail(`the permission sidecar of plugin "${id}" is turned off: nothing to install`);
      }
      // The docker sandbox runs a sidecar from its image: the install is a pull of it, by the digest the manifest pins.
      const sandbox = commandSandbox({ stateBase: base, env: ctx.environment })();
      if (sandbox.mode === "docker") {
        const image = manifest.sidecar?.sandbox.docker?.image;
        if (image === undefined) {
          ctx.fail(`plugin "${id}" has no image for the docker sandbox (sidecar.sandbox.docker)`);
        }
        ctx.out(`pulls ${image} (the image of the sidecar, pinned by its digest)\n`);
        await ctx.mustConfirm(`Pull the image of the sidecar of plugin "${id}"?`);
        await guard(() => pullSidecarImage(image, (line) => ctx.out(`  ${line}\n`)));
        ctx.out(`pulled: ${image}\n`);
        return;
      }
      const install = manifest.sidecar?.install;
      if (install === undefined) ctx.fail(`plugin "${id}" has no sidecar to install`);
      const platform = sidecarPlatform();
      if (install.outputs[platform] === undefined) {
        ctx.fail(`plugin "${id}" has no install for this platform (${platform})`);
      }
      ctx.out(`${install.label}\n`);
      ctx.out(
        `  runs: ${install.command.join(" ")} (the plugin's script, in the node's sandbox)\n`,
      );
      ctx.out(`  downloads from: ${install.network.join(", ")}\n`);
      ctx.out(
        `  checks ${install.outputs[platform]?.length ?? 0} files of ${platform} by their sha256\n`,
      );
      await ctx.mustConfirm(`Install the sidecar of plugin "${id}"?`);
      const root = await guard(() => keepVerifiedCopy(base, code.inspected));
      const dir = await guard(() =>
        installSidecar({
          base,
          plugin: id,
          code: code.inspected.tree.hash,
          root,
          decl: manifest.sidecar as NonNullable<typeof manifest.sidecar>,
          sandbox,
          env: { ...process.env, ...ctx.environment },
          onLine: (line) => ctx.out(`  ${line}\n`),
        }),
      );
      ctx.out(`installed: ${dir}\n`);
    });

  // The sign-ins a person kept for a plugin's sidecar in a project (the screen's "Remember sign-in").
  const logins = plugin
    .command("logins")
    .description(
      "The sign-ins kept for a plugin's sidecar in this project (a browser's), by domain",
    );
  logins
    .command("ls <id>")
    .description("List the domains whose sign-in is kept (never the sign-in itself)")
    .option("--project <dir>", "the project's folder", undefined)
    .action(async (id: string, opts: { project?: string }) => {
      const p = await placeAt(opts.project);
      const kept = await guard(() =>
        listSidecarLogins({ base: p.base, project: p.project, plugin: id }),
      );
      if (kept.length === 0) {
        ctx.out(`no sign-in is kept for plugin "${id}" in ${p.project}\n`);
        return;
      }
      for (const k of kept) ctx.out(`${k.domain}  saved ${new Date(k.saved_at).toISOString()}\n`);
    });
  logins
    .command("rm <id> <domain>")
    .description("Forget the sign-in kept for a domain: the next step begins signed out there")
    .option("--project <dir>", "the project's folder", undefined)
    .action(async (id: string, domain: string, opts: { project?: string }) => {
      await human();
      const p = await placeAt(opts.project);
      await ctx.mustConfirm(`Forget the sign-in of ${domain} for plugin "${id}" in ${p.project}?`);
      const gone = await guard(() =>
        removeSidecarLogin({ base: p.base, project: p.project, plugin: id, domain }),
      );
      ctx.out(gone ? `forgot the sign-in of ${domain}\n` : `no sign-in of ${domain} was kept\n`);
    });

  plugin
    .command("enable <id>")
    .description("Turn parts of an installed plugin on in this project (or the one at --project)")
    .option(
      "--parts <parts>",
      "tasks, tools, steps, code, separated by commas (all it has by default)",
    )
    .option("--project <dir>", "the project's folder", undefined)
    .option("--tools <mask>", "the tools this project gets (masks); repeat for more", collect)
    .action(async (id: string, opts: { parts?: string; project?: string; tools?: string[] }) => {
      await human();
      const p = await placeAt(opts.project);
      const v = await guard(() => oneInstalled(p.base, id, [p.project]));
      const named = parts(opts.parts) ?? v.parts;
      const here = v.projects.find((x) => x.project === p.project);
      const config = here?.config ?? "";
      if (v.summary !== undefined) ctx.out(summaryText(v.summary));
      // What it may do, its red lines first-hand: a bundled plugin (the browser, which runs programs beside the agents)
      // is trusted by kodel, so this is where the person reads them.
      if (v.permissions !== undefined && v.permissions.length > 0) {
        const cut = new Set(v.off);
        ctx.out(
          `  may do\n${permissionText(v.permissions.map((l) => ({ ...l, off: cut.has(l.key) })))}`,
        );
      }
      if (here?.own_network === true) {
        ctx.out(`  this project has settings of its own: ${JSON.stringify(here.options ?? {})}\n`);
      }
      await ctx.mustConfirm(`Turn ${named.join(", ")} of plugin "${id}" on in this project?`);
      await guard(() =>
        enableInstalled(p.base, id, p, {
          parts: named,
          ...(opts.tools === undefined ? {} : { allow: opts.tools }),
          shown_config: config,
          by: "terminal",
          now: ctx.now?.() ?? new Date(),
        }),
      );
      await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
      ctx.out(`turned on: ${named.join(", ")}\n`);
    });

  plugin
    .command("disable <id>")
    .description("Turn parts of an installed plugin off in this project (all of them by default)")
    .option("--parts <parts>", "tasks, tools, steps, code, separated by commas")
    .option("--project <dir>", "the project's folder", undefined)
    .action(async (id: string, opts: { parts?: string; project?: string }) => {
      await human(true);
      const p = await placeAt(opts.project);
      const named = parts(opts.parts);
      await ctx.mustConfirm(
        `Turn ${named?.join(", ") ?? "every part"} of plugin "${id}" off in this project?`,
      );
      await guard(() =>
        disableInstalled(p.base, id, p, {
          ...(named === undefined ? {} : { parts: named }),
          by: "terminal",
          now: ctx.now?.() ?? new Date(),
        }),
      );
      await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
      ctx.out(`turned off: ${named?.join(", ") ?? "every part"}\n`);
    });

  plugin
    .command("uninstall <id>")
    .description(
      "Remove an installed plugin from this node: it stops in every project (its secrets stay; the task sources' lines say it is not installed)",
    )
    .action(async (id: string) => {
      await human(true);
      const base = resolveBase(ctx.environment);
      const v = await guard(() => oneInstalled(base, id));
      const on = v.projects
        .filter((p) => Object.values(p.parts).some((x) => x?.on === true))
        .map((p) => p.id ?? p.project);
      await ctx.mustConfirm(
        `Remove plugin "${id}" from this node${on.length > 0 ? `? It stops in ${on.join(", ")}` : ""}?`,
      );
      await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
      if (v.connector !== undefined && v.connector.name !== id) {
        await pluginPool
          .close(v.connector.name, undefined, { revoked: true })
          .catch(() => undefined);
      }
      await guard(() =>
        removeInstalled(base, id, { by: "terminal", now: ctx.now?.() ?? new Date() }),
      );
      ctx.out(`removed ${id} from this node\n`);
    });

  plugin
    .command("doctor [id]")
    .description(
      "Check each plugin source: trust, options, secrets, the node's sign-in, and its tracker's own verify",
    )
    .option("--json", "the report as JSON (what the window's banner reads)")
    .action(async (id: string | undefined, opts: { json?: boolean }) => {
      const p = await place();
      const report = await pluginDoctor(p, {
        ...(id === undefined ? {} : { id }),
        env: ctx.environment,
      });
      if (id !== undefined && report.plugins.length === 0)
        ctx.fail(`no task source of this project is the plugin "${id}"`);
      if (opts.json) {
        ctx.out(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        const statuses = await pluginStatuses(p);
        for (const entry of report.plugins) {
          const s = statuses.find((x) => x.id === entry.id);
          if (s) ctx.out(statusLine(s));
          for (const problem of entry.problems) {
            if (problem.kind === "broken" || problem.kind === "secrets") continue; // said by the status line
            const fix = problem.command === undefined ? "" : `: ${problem.command}`;
            ctx.out(
              problem.kind === "verify"
                ? `  verify: ${problem.message}\n`
                : `  ${problem.message}${problem.kind === "untrusted" ? `; the person turns it on${fix}` : fix}\n`,
            );
          }
          if (entry.verified === true) ctx.out("  verify: ok\n");
        }
      }
      if (!report.ok) process.exitCode = 1;
    });

  plugin
    .command("policy [source]")
    .description(
      "Who may create and move the tasks of a task source, and which of them the node starts on its own (kept by the node; a change never resets trust)",
    )
    .option("--create <policy>", "who may create tasks there: off, person or agent")
    .option("--transition <policy>", "who may move their status: off, person or agent")
    .option(
      "--autostart <which>",
      "which tasks the node starts on its own: off, all, or labels (comma-separated) for a condition",
    )
    .option("--match <any|all>", "with labels: a task carries any of them (the default) or all")
    .option("--status <status>", "with labels: and it has this status")
    .action(
      async (
        name: string | undefined,
        opts: {
          create?: string;
          transition?: string;
          autostart?: string;
          match?: string;
          status?: string;
        },
      ) => {
        const changing =
          opts.create !== undefined ||
          opts.transition !== undefined ||
          opts.autostart !== undefined;
        // Only a change is the person's; the policies as they are are read by anyone.
        if (changing) await human();
        const p = await place();
        if (!changing) {
          if (opts.match !== undefined || opts.status !== undefined)
            ctx.fail("--match and --status go with --autostart <labels>");
          const views = (await sourcePolicyViews(p)).filter(
            (v) => name === undefined || v.name === name,
          );
          if (name !== undefined && views.length === 0)
            ctx.fail(`no task source of this project is named "${name}"`);
          for (const v of views) ctx.out(policyLine(v));
          return;
        }
        if (name === undefined) ctx.fail("name the task source: kodel plugin policy <source> …");
        let autostart: SourceAutostart | undefined;
        if (opts.autostart === "off" || opts.autostart === "all") {
          if (opts.match !== undefined || opts.status !== undefined)
            ctx.fail("--match and --status go with --autostart <labels>");
          autostart = opts.autostart;
        } else if (opts.autostart !== undefined) {
          const labels = opts.autostart
            .split(",")
            .map((l) => l.trim())
            .filter((l) => l !== "");
          if (opts.match !== undefined && opts.match !== "any" && opts.match !== "all")
            ctx.fail(`--match is any or all, not "${opts.match}"`);
          autostart = {
            labels,
            match: opts.match === "all" ? "all" : "any",
            ...(opts.status === undefined ? {} : { status: opts.status }),
          };
        }
        try {
          const view = await setTaskSourcePolicies(
            p,
            name,
            {
              ...(opts.create === undefined ? {} : { create: opts.create }),
              ...(opts.transition === undefined ? {} : { transition: opts.transition }),
              ...(autostart === undefined ? {} : { autostart }),
            },
            "terminal",
            ctx.now?.() ?? new Date(),
          );
          ctx.out(policyLine(view));
          ctx.out("kept by the node; the trust of the source is unchanged\n");
        } catch (e) {
          if (e instanceof KodelError) ctx.fail(e.message);
          throw e;
        }
      },
    );

  registerAuthorCommands(plugin, ctx, optionsOf);
  registerCatalogCommands(plugin, ctx);

  plugin
    .command("add <source>")
    .description(
      "Add a tracker plugin as a task source: a git url (with --ref) or a folder on this machine; never trusts it",
    )
    .option(
      "--prefix <PREFIX>",
      "the part of the tracker's keys before the dash (ABC of ABC-12); GH for GitHub, else made from the plugin id",
    )
    .option(
      "--ref <ref>",
      "for a git url: the branch, tag or commit (the remote's default branch without it)",
      "HEAD",
    )
    .option("--path <folder>", "for a git url: the plugin's folder inside the repository")
    .option("--name <name>", "the name of the source (its plugin id without it)")
    .option("--option <name=value>", "an option of the plugin; repeat for more", collect)
    .option(
      "--create <policy>",
      "who may create tasks there: off, person or agent (off without it)",
    )
    .option(
      "--transition <policy>",
      "who may move their status: off, person or agent (off without it)",
    )
    .action(async (source: string, opts: Record<string, string | string[] | undefined>) => {
      await human();
      const fail = ctx.fail;
      const status = await addPluginSource(await place(), {
        ...(isLocalPluginSource(source)
          ? { folder: source }
          : {
              git: {
                url: source,
                ref: String(opts.ref ?? "HEAD"),
                ...(typeof opts.path === "string" ? { subdir: opts.path } : {}),
              },
            }),
        ...(typeof opts.prefix === "string" ? { prefix: opts.prefix } : {}),
        ...(typeof opts.name === "string" ? { name: opts.name } : {}),
        ...(() => {
          const o = optionsOf(opts.option as string[] | undefined, fail);
          return o ? { options: o } : {};
        })(),
        ...(() => {
          const c = policy(opts.create, fail);
          return c ? { create: c } : {};
        })(),
        ...(() => {
          const t = policy(opts.transition, fail);
          return t ? { transition: t } : {};
        })(),
      });
      if (status.summary) ctx.out(summaryText(status.summary));
      if (status.permissions !== undefined)
        ctx.out(`  may do\n${permissionText(status.permissions)}`);
      ctx.out(
        status.state === "untrusted"
          ? `added as a task source; nothing of it runs until you trust it: kodel plugin trust ${status.id}\n`
          : "added as a task source\n",
      );
    });

  plugin
    .command("update <id>")
    .description(
      "Update a plugin: one of the plugin catalog to the newest version the catalog lists (asking for each permission it adds); a git plugin source: for a trusted plugin, show what the newer version changes and update to it (your trust in it), asking for each permission it adds; else fetch another commit to trust again",
    )
    .option(
      "--ref <ref>",
      "the branch, tag or commit (without it: the newest tag, or the branch's newest commit)",
    )
    .action(async (id: string, opts: { ref?: string }) => {
      await human();
      // A plugin of the catalog installed on the node follows the catalog's versions (TASK-Y5R7, task 5).
      const record = await installedRecordOf(resolveBase(ctx.environment), id);
      if (record !== undefined && isCatalogRef(record.source.ref)) {
        await updateFromCatalog(id, opts.ref);
        return;
      }
      const p = await place();
      const s = await find(p, id);
      const from = parseFrom(s.from);
      if (from.kind !== "git")
        ctx.fail(`plugin "${id}" comes from a folder; change the folder, then trust it again`);
      const now = ctx.now?.() ?? new Date();
      if (s.state === "trusted") {
        let checked: PluginStatus;
        try {
          checked = await checkPluginUpdate(p, id, opts.ref, now, BUILD.version);
        } catch (e) {
          if (e instanceof KodelError) ctx.fail(e.message);
          throw e;
        }
        const u = checked.update;
        if (u === undefined) {
          ctx.out(`${id} ${checked.summary?.version ?? ""} is the newest; nothing to update\n`);
          return;
        }
        if (u.retagged) {
          ctx.out(
            `the tag of ${id} ${u.version} now names another commit (${u.commit.slice(0, 7)}): Kodel does not update to it; ask the author\n`,
          );
          return;
        }
        ctx.out(
          `${id} ${checked.summary?.version ?? "?"} → ${u.version} (${u.commit.slice(0, 7)})\n`,
        );
        for (const line of u.changes) ctx.out(`  ${line}\n`);
        if (u.changelog !== undefined) ctx.out(`\nCHANGELOG.md:\n${u.changelog.trimEnd()}\n\n`);
        await ctx.mustConfirm(`Update ${id} to ${u.version}?`);
        const allow: string[] = [];
        if (u.grown.length > 0) {
          ctx.out(
            "It asks for more than the version in use. Each is granted only if you say yes:\n",
          );
          const ask =
            ctx.confirm ??
            (async (q: string) => {
              await ctx.mustConfirm(q);
              return true;
            });
          for (const g of u.grown) {
            if (
              await ask(
                `  ${g.risk === "high" ? "! " : ""}${g.text}${g.need ? ` (${g.need})` : ""}: allow it?`,
              )
            )
              allow.push(g.key);
          }
        }
        try {
          const updated = await applyPluginUpdate(
            p,
            id,
            { version: u.version, commit: u.commit, allow },
            { kind: "terminal" },
            now,
          );
          const off = (updated.permissions ?? []).filter((l) => l.off).map((l) => l.key);
          ctx.out(
            `${id} is at ${u.version} and trusted${off.length > 0 ? `; off: ${off.join(", ")}` : ""}\n`,
          );
        } catch (e) {
          if (e instanceof KodelError) ctx.fail(e.message);
          throw e;
        }
        return;
      }
      try {
        await refuseCatalogRefetch(p, id);
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
      const settings = await readProjectSettings(p.home);
      const entry = settings.tasks.sources.find((x) => x.kind === `plugin:${id}`);
      const status = await addPluginSource(p, {
        git: {
          url: from.url,
          ref: opts.ref ?? "HEAD",
          ...(from.subdir ? { subdir: from.subdir } : {}),
        },
        prefix: entry?.prefix ?? ctx.fail(`the source of "${id}" has no prefix`),
      });
      ctx.out(
        status.state === "trusted"
          ? `${id} is at the same commit; nothing to trust\n`
          : `${id} now at ${status.from}; trust it again: kodel plugin trust ${id}\n`,
      );
    });

  plugin
    .command("grant <id>")
    .description(
      "What a trusted plugin may do, one permission per line; with --off or --on, turn one off or on again (yours alone; it takes effect on runs already going)",
    )
    .option("--off <key>", "turn this permission off; repeat for more", collect)
    .option("--on <key>", "grant this permission again; repeat for more", collect)
    .action(async (id: string, opts: { off?: string[]; on?: string[] }) => {
      // What a plugin may do is the person's alone, even to read it here: an agent asks `kodel plugin ls --json`.
      await human();
      const p = await place();
      const s = await find(p, id);
      if (s.permissions === undefined)
        ctx.fail(
          `plugin "${id}" cannot be read now: ${s.problem?.message ?? "its permissions are not known"}`,
        );
      const offNow = new Set(s.permissions.filter((l) => l.off).map((l) => l.key));
      if ((opts.off ?? []).length === 0 && (opts.on ?? []).length === 0) {
        ctx.out(permissionText(s.permissions));
        return;
      }
      for (const k of opts.off ?? []) offNow.add(k);
      for (const k of opts.on ?? []) offNow.delete(k);
      const turnedOn = (opts.on ?? []).filter((k) =>
        s.permissions?.some((l) => l.key === k && l.off),
      );
      if (turnedOn.length > 0) {
        const lines = s.permissions.filter((l) => turnedOn.includes(l.key));
        ctx.out(permissionText(lines));
        await ctx.mustConfirm(`Grant ${id} ${turnedOn.length === 1 ? "this" : "these"} again?`);
      }
      try {
        const updated = await setPluginPermissions(
          p,
          id,
          [...offNow],
          { kind: "terminal" },
          ctx.now?.() ?? new Date(),
        );
        ctx.out(permissionText(updated.permissions ?? []));
        ctx.out(
          "the node stops what runs of it under the old grant; the next call runs with this one\n",
        );
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
    });

  plugin
    .command("rm <id>")
    .description("Remove a plugin source with its trust (the project's secrets stay)")
    .action(async (id: string) => {
      await human(true);
      await ctx.mustConfirm(`Remove the task source of plugin "${id}" and its trust?`);
      await removePluginSource(await place(), id, "terminal", ctx.now?.() ?? new Date());
      ctx.out(`removed ${id}\n`);
    });

  registerDevCommands(plugin, ctx);

  plugin
    .command("trust <id>")
    .description(
      "Turn a plugin source on: shows what it reads, where it talks and what changed, then asks",
    )
    .option(
      "--off <key>",
      "trust it with this permission off (keys: kodel plugin grant <id>); repeat for more",
      collect,
    )
    .action(async (id: string, opts: { off?: string[] }) => {
      await human();
      const p = await place();
      if (await trustsTheNode(p, id)) {
        await trustNode(id, opts.off);
        return;
      }
      const s = await find(p, id);
      if (s.state === "broken") ctx.fail(`plugin "${id}" cannot be used: ${s.problem?.message}`);
      if (s.state === "trusted") {
        ctx.out(`${id} is trusted as it is\n`);
        return;
      }
      if (!s.summary) ctx.fail(`plugin "${id}" cannot be read`);
      ctx.out(summaryText(s.summary));
      if (s.permissions !== undefined) {
        const off = new Set(opts.off ?? []);
        ctx.out(
          `  may do\n${permissionText(s.permissions.map((l) => (off.has(l.key) ? { ...l, off: true } : l)))}`,
        );
      } else if ((opts.off ?? []).length > 0) {
        ctx.fail(
          `plugin "${id}" cannot be read now: ${s.problem?.message ?? "its permissions are not known"}`,
        );
      }
      if (s.state === "changed") {
        ctx.out(`  changed since the last trust: ${(s.changed ?? []).join(", ")}\n`);
        for (const line of await codeDiff(p, s)) ctx.out(`    ${line}\n`);
      }
      await ctx.mustConfirm(`Run this plugin for this project?`);
      try {
        await trustPluginSource(
          p,
          id,
          { kind: "terminal" },
          ctx.now?.() ?? new Date(),
          s.summary.hashes,
          opts.off,
        );
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
      ctx.out(
        "trusted. The node picks it up now; reconnect the agent's MCP server (Claude Code: /mcp) to use it there.\n",
      );
    });

  plugin
    .command("options <id>")
    .description(
      "The secrets and sign-ins of a plugin: which are set, by whom and when (never a value); with --set-secret, set one",
    )
    .option(
      "--set-secret <field>",
      "set a secret field; the value is asked at the terminal (not shown) or read from piped stdin, never from an argument",
    )
    .option("--rm-secret <field>", "remove a secret field")
    .action(async (id: string, opts: { setSecret?: string; rmSecret?: string }) => {
      if (opts.setSecret !== undefined && opts.rmSecret !== undefined) {
        ctx.fail("give --set-secret or --rm-secret, not both");
      }
      const changes = opts.setSecret !== undefined || opts.rmSecret !== undefined;
      // Reading is anyone's; a change of a secret is the person's.
      if (changes) await human();
      const p = await place();
      const project = await pluginProjectKey(p);
      const auth = createPluginAuth({
        base: p.base,
        // A task source of this project, else the plugin of a connector of the node (its tools).
        manifestOf: async (plugin) =>
          (await trustedManifestOf(p, plugin)) ?? connectorPluginOf(p.base, plugin),
        // A terminal only reads tokens: the node, which redacts them, is the one to renew them.
        renew: false,
      });
      const done = <T extends object>(r: AuthResult<T>): { ok: true } & T =>
        r.ok ? r : ctx.fail(r.message);
      if (opts.setSecret !== undefined) {
        const field = opts.setSecret;
        let value: string;
        if (ctx.readSecretLine) {
          const typed = await ctx.readSecretLine(`Value of ${field} (not shown): `);
          if (typed === undefined) ctx.fail("no value was given");
          value = typed;
        } else {
          if (!ctx.readStdin) ctx.fail("cannot read the value: no input");
          value = (await ctx.readStdin()).replace(/\r?\n$/, "");
        }
        if (value === "") ctx.fail("no value was given");
        const { secret } = done(await auth.setSecret(id, project, field, value, "terminal"));
        ctx.out(
          `${field} of ${id} is set (${secret.scope === "project" ? "this project" : "every project of the node"}). A running node redacts it before it gives it to the plugin.\n`,
        );
        return;
      }
      if (opts.rmSecret !== undefined) {
        const { removed } = done(await auth.removeSecret(id, project, opts.rmSecret));
        ctx.out(removed ? `${opts.rmSecret} is removed\n` : `${opts.rmSecret} was not set\n`);
        return;
      }
      const { auth: view } = done(await auth.view(id, project));
      for (const s of view.secrets) {
        const state = s.set
          ? `set by ${s.set_by} on ${new Date(s.set_at ?? 0).toISOString().slice(0, 10)}`
          : "not set";
        ctx.out(`secret   ${s.field}  ${s.scope}${s.required ? "  required" : ""}  ${state}\n`);
      }
      for (const a of view.sign_ins) {
        const state = a.disabled
          ? `not usable here: ${a.disabled}`
          : a.signed_in
            ? `signed in${a.account ? ` as ${a.account}` : ""}`
            : a.provider === "oauth2" && a.flows.length === 0
              ? "signing in this way comes in a later version of kodel"
              : "not signed in";
        ctx.out(`sign-in  ${a.name}  ${a.provider}${a.required ? "  required" : ""}  ${state}\n`);
      }
      if (view.secrets.length + view.sign_ins.length === 0) ctx.out("no secret and no sign-in\n");
      for (const w of view.waits) {
        ctx.out(
          `waits for ${w.kind === "secret" ? `the secret ${w.title}` : `the sign-in ${w.title}`}${w.reason ? ` (${w.reason})` : ""}\n`,
        );
      }
    });

  plugin
    .command("untrust <id>")
    .description("Turn a plugin source off: removes its trust record")
    .action(async (id: string) => {
      await human(true);
      const p0 = await place();
      if (await trustsTheNode(p0, id)) {
        await ctx.mustConfirm(`Stop running plugin "${id}" on this node, in every project?`);
        await guard(() =>
          untrustInstalled(p0.base, id, { by: "terminal", now: ctx.now?.() ?? new Date() }),
        );
        await pluginPool.close(id, undefined, { revoked: true }).catch(() => undefined);
        ctx.out(`${id} is no longer trusted on this node\n`);
        return;
      }
      await ctx.mustConfirm(`Stop running plugin "${id}" for this project?`);
      const removed = await untrustPluginSource(
        await place(),
        id,
        "terminal",
        ctx.now?.() ?? new Date(),
      );
      ctx.out(removed ? `${id} is no longer trusted\n` : `${id} was not trusted\n`);
    });

  const secretsOf = async (node: boolean | undefined) => {
    const p = await place();
    return node ? new NodeSecrets(p.base) : p.secrets;
  };
  const secret = program
    .command("secret")
    .description(
      "The project's secrets, kept by the node (values are never shown; docs/plugins.md)",
    );
  secret
    .command("ls")
    .description(
      "The project's secrets: name, who set it and when, its expiry, whether agents get it",
    )
    .option("--node", "the node's secrets (for connectors of every project) instead")
    .action(async (opts: { node?: boolean }) => {
      const list = await (await secretsOf(opts.node)).list();
      if (list.length === 0) ctx.out("no secret\n");
      for (const s of list) {
        const when = new Date(s.set_at).toISOString().slice(0, 10);
        const expires =
          s.expires_at === undefined
            ? ""
            : `  expires ${new Date(s.expires_at).toISOString().slice(0, 10)}`;
        ctx.out(
          `${s.name}  set by ${s.set_by} on ${when}${expires}${s.agents ? "  agents" : ""}\n`,
        );
      }
    });
  secret
    .command("set <NAME>")
    .description(
      "Set a secret of the project; the value is asked at the terminal (not shown) or read from piped stdin, never from an argument",
    )
    .option("--agents", "give it to the project's agents and to the command steps of its runs")
    .option("--no-agents", "keep it from them")
    .option("--expires <date>", "when it stops working (YYYY-MM-DD), for the window's warning")
    .option("--node", "a secret of the node, for connectors of every project (docs/connectors.md)")
    .action(async (name: string, opts: { agents?: boolean; expires?: string; node?: boolean }) => {
      await human();
      if (opts.node && opts.agents) ctx.fail("a secret of the node is never given to agents");
      let value: string;
      if (ctx.readSecretLine) {
        // At a terminal: one line, not shown, ended by Enter.
        const typed = await ctx.readSecretLine(`Value of ${name} (not shown): `);
        if (typed === undefined) ctx.fail("no value was given");
        value = typed;
      } else {
        // Piped: everything up to the end of the input.
        if (!ctx.readStdin) ctx.fail("cannot read the value: no input");
        value = (await ctx.readStdin()).replace(/\r?\n$/, "");
      }
      if (value === "") ctx.fail("no value was given");
      let expires: number | undefined;
      if (opts.expires !== undefined) {
        expires = Date.parse(`${opts.expires}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.expires) || Number.isNaN(expires)) {
          ctx.fail(`--expires takes a date as YYYY-MM-DD, not "${opts.expires}"`);
        }
      }
      const shown = await (await secretsOf(opts.node)).set(name, {
        value,
        ...(expires === undefined ? {} : { expires_at: expires }),
        ...(opts.agents === undefined ? {} : { agents: opts.agents }),
        by: "local",
        at: (ctx.now?.() ?? new Date()).getTime(),
      });
      ctx.out(
        `${name} is set${shown.agents ? "; the project's agents get it" : ""}. A running node takes it at its next change of a plugin or a secret, or its next start.\n`,
      );
    });
  secret
    .command("rm <NAME>")
    .description("Remove a secret of the project")
    .option("--node", "a secret of the node instead")
    .action(async (name: string, opts: { node?: boolean }) => {
      await human(true);
      const removed = await (await secretsOf(opts.node)).remove(name);
      ctx.out(removed ? `${name} is removed\n` : `${name} was not set\n`);
    });
}

const versionOf = (value: string, fail: (m: string) => never): number => {
  const m = /^v?([1-9][0-9]{0,5})$/.exec(value);
  return m === null ? fail(`a version is v<N>, not "${value}"`) : Number(m[1]);
};

/**
 * Plugins developed on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): `dev ls`, `diff`
 * and `versions` only read and are the agent's; `dev new`, `accept` and `dev restore` are the person's.
 */
function registerDevCommands(plugin: Command, ctx: PluginContext): void {
  const base = () => resolveBase(ctx.environment);
  const guard = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof KodelError) ctx.fail(e.message);
      throw e;
    }
  };
  const dev = plugin
    .command("dev")
    .description(
      "Plugins developed on this node (new, ls, diff, versions, restore); or, with a folder, run a plugin from that folder for one project's agents while the command runs",
    );
  registerDevRun(dev, ctx);

  dev
    .command("new <id>")
    .description(
      "Start a plugin to develop on this node: its working folder (a plugin of tools with one tool, or --from a plugin folder) and its repository",
    )
    .option("--from <folder>", "a plugin folder to start from: its files are copied")
    .option("--description <text>", "one line on what it is for")
    .action(async (id: string, opts: { from?: string; description?: string }) => {
      ctx.requireHuman();
      const made = await guard(() =>
        createDevPlugin(base(), id, {
          ...(opts.from === undefined ? {} : { from: resolve(opts.from) }),
          ...(opts.description === undefined ? {} : { description: opts.description }),
        }),
      );
      ctx.out(
        `started ${id} in ${made.work}\nwhen it does what it should: kodel plugin diff ${id}, then kodel plugin accept ${id}\n`,
      );
    });

  dev
    .command("ls")
    .description(
      "The plugins developed on this node: their last version, and whether the folder changed since",
    )
    .option("--json", "print them as JSON")
    .action(async (opts: { json?: boolean }) => {
      const b = base();
      const rows: { id: string; work: string; last?: number; changed: number | null }[] = [];
      for (const id of await devPluginIds(b)) {
        const last = (await listVersions(b, id)).at(-1);
        let changed: number | null = null;
        try {
          const snap = await snapshotDevPlugin(b, id);
          changed = snap.changes.length;
          await snap.dispose();
        } catch {
          changed = null;
        }
        rows.push({
          id,
          work: devPaths(b, id).work,
          ...(last ? { last: last.version } : {}),
          changed,
        });
      }
      if (opts.json) {
        ctx.out(`${JSON.stringify(rows, null, 2)}\n`);
        return;
      }
      if (rows.length === 0)
        ctx.out("no plugin is developed on this node (kodel plugin dev new <id>)\n");
      for (const r of rows) {
        const state =
          r.changed === null
            ? "cannot be accepted as it is"
            : r.changed === 0
              ? "as accepted"
              : `${r.changed} file${r.changed === 1 ? "" : "s"} changed`;
        ctx.out(`${r.id}  ${r.last ? `v${r.last}` : "no version yet"}  ${state}  ${r.work}\n`);
      }
    });

  plugin
    .command("diff <id>")
    .description(
      "What accepting a plugin developed on this node would make: the next version, the files changed, what it reads and where it talks",
    )
    .option("--json", "print it as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const snap = await guard(() => snapshotDevPlugin(base(), id));
      try {
        if (opts.json) {
          ctx.out(
            `${JSON.stringify(
              {
                id,
                next: snap.next,
                last: snap.last?.version ?? null,
                tree: snap.tree,
                changes: snap.changes,
                summary: snap.summary,
                diff: snap.diff,
              },
              null,
              2,
            )}\n`,
          );
          return;
        }
        ctx.out(summaryText(snap.summary));
        ctx.out(
          snap.last === undefined
            ? `  first version: v${snap.next}\n`
            : `  since v${snap.last.version}: ${snap.changes.length === 0 ? "nothing changed" : `${snap.changes.length} file(s)`}\n`,
        );
        for (const c of snap.changes) ctx.out(`    ${c.status} ${c.path}\n`);
        if (snap.diff !== "") ctx.out(`\n${snap.diff}`);
      } finally {
        await snap.dispose();
      }
    });

  plugin
    .command("accept <id>")
    .description(
      "Accept a plugin developed on this node as its next version: shows what changed, what it reads and where it talks, then commits, tags and keeps it",
    )
    .option("--note <text>", "one line on what changed")
    .action(async (id: string, opts: { note?: string }) => {
      ctx.requireHuman();
      const b = base();
      const snap = await guard(() => snapshotDevPlugin(b, id));
      let shown: string;
      try {
        ctx.out(summaryText(snap.summary));
        if (snap.last !== undefined && snap.changes.length === 0) {
          ctx.fail(`nothing changed in ${id} since v${snap.last.version}`);
        }
        ctx.out(
          snap.last === undefined
            ? `  first version: v${snap.next}\n`
            : `  since v${snap.last.version}:\n`,
        );
        for (const c of snap.changes) ctx.out(`    ${c.status} ${c.path}\n`);
        shown = snap.tree;
      } finally {
        await snap.dispose();
      }
      await ctx.mustConfirm(`Accept this as v${snap.next} of ${id}, to run on this node?`);
      const record = await guard(() =>
        acceptDevPlugin(b, id, {
          via: { kind: "terminal" },
          now: ctx.now?.() ?? new Date(),
          shown,
          ...(opts.note === undefined ? {} : { note: opts.note }),
        }),
      );
      ctx.out(
        `accepted ${id} v${record.version} (${record.commit.slice(0, 12)}). A place uses it by naming plugin:${id}@v${record.version}\n`,
      );
    });

  plugin
    .command("versions <id>")
    .description("The versions of a plugin developed on this node that a person accepted")
    .option("--json", "print them as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const versions = await guard(() => listVersions(base(), id));
      if (opts.json) {
        ctx.out(`${JSON.stringify(versions, null, 2)}\n`);
        return;
      }
      if (versions.length === 0) ctx.out(`${id} has no accepted version\n`);
      for (const v of versions) {
        ctx.out(
          `v${v.version}  ${v.accepted_at}  ${v.commit.slice(0, 12)}  plugin:${id}@v${v.version}${v.note ? `  ${v.note}` : ""}\n`,
        );
      }
    });

  dev
    .command("restore <id>")
    .description(
      "Put the files of an accepted version back into the working folder of a plugin developed on this node (what is there now is replaced)",
    )
    .requiredOption("--to <version>", "the version, v<N>")
    .action(async (id: string, opts: { to: string }) => {
      ctx.requireHuman();
      const version = versionOf(opts.to, ctx.fail);
      await ctx.mustConfirm(
        `Replace the working folder of ${id} with the files of v${version}? What is not accepted is lost.`,
      );
      await guard(() => restoreDevPlugin(base(), id, version));
      ctx.out(`the working folder of ${id} holds v${version} again\n`);
    });
}
