/** What both readers of a manifest (api 1 and api 2) share. */
import { KodelError } from "../errors";

export const MANIFEST_FILE = "kodel-plugin.json";

export const PLUGIN_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** A host name of a code host, as a remote url names it: no wildcard, no port. */
export const CODE_HOST =
  /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const invalid = (id: string | undefined, issues: string[], warnings?: string[]) =>
  new KodelError(
    "PLUGIN_INVALID",
    `the manifest${id ? ` of plugin "${id}"` : ""} cannot be used: ${issues.join("; ")}`,
    issues,
    { plugin: id ?? null, issues, ...(warnings && warnings.length > 0 ? { warnings } : {}) },
  );

/** A path inside the plugin's folder: relative, no `..`, no backslash, no drive. */
export function isInsidePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[a-zA-Z]:/.test(path))
    return false;
  return path.split("/").every((part) => part !== ".." && part !== "");
}

export function stringList(
  key: string,
  value: unknown,
  max: number,
  test: RegExp,
  what: string,
  issues: string[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    issues.push(`${key} must be a list of at most ${max} ${what}`);
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !test.test(item)) {
      issues.push(`${key}: ${JSON.stringify(item)} is not ${what}`);
    } else if (out.includes(item)) {
      issues.push(`${key}: ${item} is listed twice`);
    } else out.push(item);
  }
  return out;
}
