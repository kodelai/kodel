/**
 * The sign-ins a person keeps for a plugin's sidecar in a project (docs/plans/browser_design.md, stage 7): a browser's
 * cookies and storage of one domain, saved when the person asks on the screen ("Remember sign-in"), given back to the
 * sidecar only when a step of that project begins (`onStepStart`), never to an agent or a page of the window.
 *
 * `<state base>/secrets/logins/<project>/<plugin>/<domain>.json`, mode 0600, beside the project's secrets: closed to
 * every agent's sandbox like them. A person lists and forgets them (`kodel plugin logins ls|rm`).
 */
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { writeAtomic } from "../pipeline-store";

const DOMAIN = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Why a domain cannot name a saved sign-in, or `undefined`. */
export function loginDomainProblem(domain: string): string | undefined {
  return DOMAIN.test(domain) ? undefined : `${JSON.stringify(domain)} is not a domain`;
}

const dirOf = (base: string, project: string, plugin: string): string => {
  const p = project.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!SEGMENT.test(p) || !SEGMENT.test(plugin)) {
    throw new KodelError("INVALID_ARGUMENTS", "not a project or a plugin a sign-in is kept for");
  }
  return join(base, "secrets", "logins", p, plugin);
};

/** A domain's sign-in, as the sidecar gave it, kept for the project. */
export async function saveSidecarLogin(o: {
  base: string;
  project: string;
  plugin: string;
  domain: string;
  bytes: Uint8Array;
  limit: number;
}): Promise<void> {
  const problem = loginDomainProblem(o.domain);
  if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
  if (o.bytes.length > o.limit) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `a sign-in is at most ${o.limit} bytes (this one is ${o.bytes.length})`,
    );
  }
  const dir = dirOf(o.base, o.project, o.plugin);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomic(join(dir, `${o.domain}.json`), Buffer.from(o.bytes).toString("utf8"), 0o600);
}

/** The domains with a sign-in kept for the project, and when each was saved. */
export async function listSidecarLogins(o: {
  base: string;
  project: string;
  plugin: string;
}): Promise<{ domain: string; saved_at: number }[]> {
  const dir = dirOf(o.base, o.project, o.plugin);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: { domain: string; saved_at: number }[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const domain = name.slice(0, -".json".length);
    if (loginDomainProblem(domain) !== undefined) continue;
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (info?.isFile()) out.push({ domain, saved_at: info.mtimeMs });
  }
  return out;
}

/** Every sign-in kept for the project, by domain: what a step of it begins with. */
export async function readSidecarLogins(o: {
  base: string;
  project: string;
  plugin: string;
}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const dir = dirOf(o.base, o.project, o.plugin);
  for (const { domain } of await listSidecarLogins(o)) {
    const text = await readFile(join(dir, `${domain}.json`), "utf8").catch(() => undefined);
    if (text !== undefined) out[domain] = Buffer.from(text, "utf8").toString("base64");
  }
  return out;
}

/** Forgets a domain's sign-in; one that is not kept is no error. */
export async function removeSidecarLogin(o: {
  base: string;
  project: string;
  plugin: string;
  domain: string;
}): Promise<boolean> {
  const problem = loginDomainProblem(o.domain);
  if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
  const file = join(dirOf(o.base, o.project, o.plugin), `${o.domain}.json`);
  const there = await stat(file).then(
    () => true,
    () => false,
  );
  await rm(file, { force: true });
  return there;
}

/** What a workspace's sidecar keeps to restore after a restart (its pages, its sign-in), at most. */
export const SIDECAR_STATE_BYTES = 4 * 1024 * 1024;

const stateFileOf = (base: string, project: string, plugin: string, key: string): string =>
  join(
    base,
    "secrets",
    "sidecars",
    project.replace(/[^A-Za-z0-9._-]/g, "_"),
    plugin.replace(/[^A-Za-z0-9._-]/g, "_"),
    `${key.replace(/[^A-Za-z0-9]/g, "")}.json`,
  );

/**
 * Keeps what a workspace's sidecar restores after a restart (`host.state.save`): cookies and pages, as secret as a
 * sign-in, so in the secrets of the state base (mode 0600), which every sandbox closes.
 */
export async function saveSidecarState(o: {
  base: string;
  project: string;
  plugin: string;
  key: string;
  bytes: Uint8Array;
}): Promise<void> {
  if (o.bytes.length > SIDECAR_STATE_BYTES) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `a sidecar's state is at most ${SIDECAR_STATE_BYTES} bytes (this one is ${o.bytes.length})`,
    );
  }
  const file = stateFileOf(o.base, o.project, o.plugin, o.key);
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  await writeAtomic(file, Buffer.from(o.bytes).toString("base64"), 0o600);
}

/** What a workspace's sidecar kept, if anything. */
export async function readSidecarState(o: {
  base: string;
  project: string;
  plugin: string;
  key: string;
}): Promise<Uint8Array | undefined> {
  try {
    return Buffer.from(
      await readFile(stateFileOf(o.base, o.project, o.plugin, o.key), "utf8"),
      "base64",
    );
  } catch {
    return undefined;
  }
}

/** The workspace went: what its sidecar kept goes with it. */
export async function removeSidecarState(o: {
  base: string;
  project: string;
  plugin: string;
  key: string;
}): Promise<void> {
  await rm(stateFileOf(o.base, o.project, o.plugin, o.key), { force: true });
}
