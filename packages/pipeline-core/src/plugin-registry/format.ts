/**
 * The plugin catalog (TASK-Y5R7): one `index.json` of format `v: 1`, built by `kodel plugin catalog build` from the
 * catalog repository's `plugins/<id>.yaml` files and served as static files beside it (`a/<sha256>.png|md`). The node
 * keeps a copy and the window reads it through the node.
 *
 * Pure: no I/O. A newer `v` is refused as "needs a newer kodel"; optional fields and categories this kodel does not
 * know are passed over, so a catalog that grows does not break an older node.
 */

import { parse as parseYaml } from "yaml";
import { z } from "zod/v3";
import { KodelError } from "../errors";
import { compareSemver } from "../plugins/grants";
import { compareKodelVersions } from "../plugins/manifest";
import { PLUGIN_ID } from "../plugins/manifest-shared";
import { PLUGIN_CATEGORIES } from "../plugins/manifest-v2";
import { withoutTrailing } from "../trailing";
import { sha256Hex } from "./sha256";

export const CATALOG_INDEX_VERSION = 1;

export const CATALOG_LIMITS = {
  plugins: 2_000,
  versions: 50,
  description: 500,
  title: 60,
  screenshots: 10,
  keywords: 20,
  permissions: 256,
  /** The index file as the node downloads it. */
  indexBytes: 5 * 1024 * 1024,
  /** An icon or a screenshot. */
  pngBytes: 1024 * 1024,
  /** The largest side of an icon. */
  iconPixels: 512,
  /** A README or a CHANGELOG. */
  markdownBytes: 256 * 1024,
} as const;

const HEX = /^[0-9a-f]+$/;
/** A file beside the index: named by the sha256 of its bytes, so it never changes. */
export const CATALOG_ASSET = /^a\/([0-9a-f]{64})\.(png|md)$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const KODEL_VERSION = /^\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:-[0-9A-Za-z.-]{1,64})?$/;
/** Only GitHub repositories, over https: what the node fetches with its git source. */
export const CATALOG_REPOSITORY =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** A folder inside the repository, with `/`, never leaving it. */
const SUBDIR = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_./-]{1,200}$/;
/** Our own plugins live under this owner: the window shows them as By Kodel. */
export const OFFICIAL_OWNER = "https://github.com/kodelai/";

// biome-ignore lint/suspicious/noControlCharactersInRegex: control and bidi signs are what is refused here.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !UNSAFE.test(s), "has a control or bidi sign");
const https = z
  .string()
  .max(500)
  .regex(/^https:\/\/[^\s]+$/, "an https address");
const asset = (kind: "png" | "md") =>
  z
    .string()
    .regex(CATALOG_ASSET)
    .refine((s) => s.endsWith(`.${kind}`), `a .${kind} file`);

/** One permission as the person reads it (`permissionLines` of the manifest, without `off`). */
const CatalogPermission = z.object({
  key: text(300),
  /** Open: a later kodel may add a kind; the text says what it is. */
  kind: text(32),
  text: text(500),
  risk: z.enum(["normal", "high"]).catch("high"),
  need: text(500).optional(),
});
export type CatalogPermission = z.infer<typeof CatalogPermission>;

/** What a version gives, for the card and the panel ("What it can do"). */
const CatalogCan = z.object({
  tasks: z.boolean().optional(),
  code: z.boolean().optional(),
  tools: z.array(text(64)).max(64).optional(),
  steps: z.array(text(64)).max(32).optional(),
  checks: z.array(text(64)).max(64).optional(),
});
export type CatalogCan = z.infer<typeof CatalogCan>;

/** An option a person sets before the trust can be written: required, or linked to the network. */
const CatalogOption = z.object({
  name: text(64),
  title: text(200).optional(),
  required: z.boolean().optional(),
  /** The network permission names it (`{option: …}`): its value is part of what the person trusts. */
  network: z.boolean().optional(),
  scope: z.enum(["node", "project"]).catch("node").optional(),
});
export type CatalogOption = z.infer<typeof CatalogOption>;

const CatalogVersion = z.object({
  version: z.string().regex(SEMVER, "a semver version"),
  /** What is installed: the full commit; the tag is only for people. */
  commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "a full commit hash"),
  /** `hashTree` of the plugin's folder at that commit: the node compares it at install. */
  tree: z.string().regex(/^[0-9a-f]{64}$/, "a sha256"),
  tag: text(200).optional(),
  published_at: z.string().regex(/^\d{4}-\d{2}-\d{2}/, "a date"),
  requires_kodel: z.string().regex(KODEL_VERSION).optional(),
  changelog: asset("md").optional(),
  permissions: z.array(CatalogPermission).max(CATALOG_LIMITS.permissions),
  secrets: z.array(text(64)).max(64),
  options: z.array(CatalogOption).max(64).optional(),
  can: CatalogCan,
});
export type CatalogVersion = z.infer<typeof CatalogVersion>;

const known = new Set<string>(PLUGIN_CATEGORIES);

const CatalogPlugin = z.object({
  id: z.string().regex(PLUGIN_ID, "a plugin id"),
  title: text(CATALOG_LIMITS.title),
  description: text(CATALOG_LIMITS.description),
  author: text(200).optional(),
  official: z.boolean(),
  repository: z.string().regex(CATALOG_REPOSITORY, "a https://github.com/<owner>/<repo> address"),
  /** The plugin's folder inside the repository, when it is not the root. */
  path: z.string().regex(SUBDIR, "a folder inside the repository").optional(),
  homepage: https.optional(),
  license: text(100),
  categories: z
    .array(z.string().max(64))
    .max(16)
    .transform((list) => list.filter((c) => known.has(c))),
  keywords: z.array(text(64)).max(CATALOG_LIMITS.keywords),
  icon: asset("png"),
  screenshots: z.array(asset("png")).max(CATALOG_LIMITS.screenshots),
  readme: asset("md").optional(),
  latest: z.string().regex(SEMVER),
  versions: z.array(CatalogVersion).min(1).max(CATALOG_LIMITS.versions),
});
export type CatalogPlugin = z.infer<typeof CatalogPlugin>;

const CatalogIndex = z.object({
  v: z.literal(CATALOG_INDEX_VERSION),
  generated_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T/, "a time"),
  plugins: z.array(CatalogPlugin).max(CATALOG_LIMITS.plugins),
});
export type CatalogIndex = z.infer<typeof CatalogIndex>;

const zodIssues = (error: z.ZodError): string[] =>
  error.issues.map((i) => `${i.path.length === 0 ? "the index" : i.path.join(".")}: ${i.message}`);

/** The checks a schema cannot say: one entry per id, `latest` among the versions, no version twice. */
function crossIssues(index: CatalogIndex): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  for (const p of index.plugins) {
    if (ids.has(p.id)) issues.push(`plugins: "${p.id}" is listed twice`);
    ids.add(p.id);
    const versions = new Set<string>();
    for (const v of p.versions) {
      if (versions.has(v.version)) issues.push(`${p.id}: the version ${v.version} is listed twice`);
      versions.add(v.version);
    }
    if (!versions.has(p.latest))
      issues.push(`${p.id}: latest ${p.latest} is not one of its versions`);
  }
  return issues;
}

/**
 * Read an `index.json`. A `v` above this kodel's is `UNSUPPORTED_FORMAT` (the node keeps its older copy and says to
 * upgrade); anything else that does not parse is `CONFIG_INVALID` with every issue.
 */
export function parseCatalogIndex(text: string): CatalogIndex {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the plugin catalog is not JSON: ${(e as Error).message}`,
    );
  }
  const v = typeof raw === "object" && raw !== null ? (raw as { v?: unknown }).v : undefined;
  if (typeof v === "number" && Number.isInteger(v) && v > CATALOG_INDEX_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      "the plugin catalog needs a newer kodel",
      undefined,
      { v, supported: CATALOG_INDEX_VERSION },
    );
  }
  const parsed = CatalogIndex.safeParse(raw);
  const issues = parsed.success ? crossIssues(parsed.data) : zodIssues(parsed.error);
  if (!parsed.success || issues.length > 0) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the plugin catalog cannot be read: ${issues.slice(0, 5).join("; ")}`,
      issues,
      { issues },
    );
  }
  return parsed.data;
}

/** The text of an index as the build writes it: stable keys and two spaces. */
export const catalogIndexText = (index: CatalogIndex): string =>
  `${JSON.stringify(CatalogIndex.parse(index), null, 2)}\n`;

/** The sha256 a file of the catalog is named by, or undefined for a name that is not one. */
export function catalogAssetHash(name: string): string | undefined {
  return CATALOG_ASSET.exec(name)?.[1];
}

/** Every file beside the index that the index names: icons, screenshots, READMEs, CHANGELOGs. */
export function catalogAssets(index: CatalogIndex): string[] {
  const out = new Set<string>();
  for (const p of index.plugins) {
    out.add(p.icon);
    for (const s of p.screenshots) out.add(s);
    if (p.readme !== undefined) out.add(p.readme);
    for (const v of p.versions) if (v.changelog !== undefined) out.add(v.changelog);
  }
  return [...out].sort();
}

/**
 * What the person saw, as the node checks it at install (decision 4 of the plan): the sha256 of the sorted keys of
 * the permission lines, one per line. The text is not part of it: the catalog's build and the node may be different
 * versions of kodel and word a line differently.
 */
export function shownKey(lines: readonly { key: string }[]): string {
  const keys = [...new Set(lines.map((l) => l.key))].sort();
  return sha256Hex(keys.join("\n"));
}

/**
 * The mark of a plugin installed from the catalog (decision 3 of the plan): the `ref` of its record. A colon is not
 * allowed in a git ref, so it is never taken for a branch or a tag.
 */
export const CATALOG_REF = "catalog:kodel";

/** Whether a ref is a mark of a catalog rather than a branch, a tag or a commit. */
export const isCatalogRef = (ref: string | undefined): boolean =>
  ref !== undefined && ref.startsWith("catalog:");

/**
 * Whether a git source is the catalog entry's: the same repository and the same folder in it. A record marked as from
 * the catalog whose source is not the entry's is not from the catalog (decision 3): nothing of the catalog applies.
 */
export function catalogSourceMatches(
  source: { url: string; subdir?: string },
  plugin: Pick<CatalogPlugin, "repository" | "path">,
): boolean {
  const norm = (u: string) => withoutTrailing(u.replace(/\.git$/, ""), "/").toLowerCase();
  return (
    norm(source.url) === norm(plugin.repository) && (source.subdir ?? "") === (plugin.path ?? "")
  );
}

/**
 * The newest version of a catalog plugin this kodel can run (`requires_kodel` met; a pre-release only while one is in
 * use), or undefined when none is. Without `kodel` every version fits.
 */
export function newestCatalogVersion(
  plugin: Pick<CatalogPlugin, "versions">,
  options: { kodel?: string; current?: string } = {},
): CatalogVersion | undefined {
  const pre = /-/.test((options.current ?? "").split("+")[0] ?? "");
  let best: CatalogVersion | undefined;
  for (const v of plugin.versions) {
    if (!pre && /-/.test(v.version.split("+")[0] ?? "")) continue;
    if (options.kodel !== undefined && v.requires_kodel !== undefined) {
      const c = compareKodelVersions(v.requires_kodel, options.kodel);
      if (c === undefined || c > 0) continue;
    }
    if (best === undefined || (compareSemver(v.version, best.version) ?? 0) > 0) best = v;
  }
  return best;
}

/** The plugin is ours: its repository is under the kodelai owner on GitHub. */
export const isOfficialRepository = (repository: string): boolean =>
  repository.toLowerCase().startsWith(OFFICIAL_OWNER);

// ------------------------------------------------------------------------------ the catalog repository's files

const CatalogEntry = z
  .object({
    id: z.string().regex(PLUGIN_ID, "a plugin id"),
    repository: z.string().regex(CATALOG_REPOSITORY, "a https://github.com/<owner>/<repo> address"),
    path: z
      .string()
      .max(200)
      .refine((s) => s === "" || SUBDIR.test(s), "a folder inside the repository")
      .optional(),
    versions: z
      .array(
        z
          .object({
            tag: text(200),
            commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "a full commit hash"),
          })
          .strict(),
      )
      .min(1)
      .max(CATALOG_LIMITS.versions),
  })
  .strict();
export type CatalogEntry = z.infer<typeof CatalogEntry>;

/**
 * Read one `plugins/<id>.yaml` of the catalog repository: the plugin's id, its repository on GitHub, its folder in it
 * and the commits of its versions. Strict: a key the build does not know is an error, so a typo is caught at review.
 */
export function parseCatalogEntry(text: string, file: string): CatalogEntry {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new KodelError("CONFIG_INVALID", `${file} is not YAML: ${(e as Error).message}`);
  }
  const parsed = CatalogEntry.safeParse(raw);
  if (!parsed.success) {
    const issues = zodIssues(parsed.error).map((i) => `${file}: ${i}`);
    throw new KodelError("CONFIG_INVALID", issues.join("; "), issues, { issues });
  }
  const commits = new Set<string>();
  for (const v of parsed.data.versions) {
    if (commits.has(v.commit))
      throw new KodelError("CONFIG_INVALID", `${file}: the commit ${v.commit} is listed twice`);
    commits.add(v.commit);
  }
  return parsed.data;
}

export const isSha256 = (s: string): boolean => s.length === 64 && HEX.test(s);
