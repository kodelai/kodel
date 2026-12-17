/**
 * The node's sign-ins to private image registries (TASK-8K3T): `<base>/secrets/node/registries.json`, mode 0600,
 * beside the node's GitHub sign-in and outside every repository, the history base and every sandbox. Written when a
 * person signs a registry in from the window; a password is never shown again, and it is used for one thing only: a
 * pull of an image whose name names that registry, sent to that host and no other (`registryHostOf`).
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";

export const REGISTRY_CREDENTIALS_VERSION = 1;

export interface RegistryCredential {
  username: string;
  password: string;
  /** Who signed it in: `local` or `device <id>`. */
  set_by: string;
  set_at: number;
}

/** What may be shown of a sign-in: everything but the password. */
export type RegistryCredentialView = Omit<RegistryCredential, "password"> & { host: string };

export const registryCredentialsFile = (base: string): string =>
  join(base, "secrets", "node", "registries.json");

/** Docker Hub's name for its own registry, in a client's `auths`. */
export const DOCKER_HUB = "docker.io";

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/**
 * The registry an image is pulled from, as docker reads its name: the first part when it looks like a host (a dot, a
 * port or `localhost`), Docker Hub otherwise. Only this host is ever sent a password for the image.
 */
export function registryHostOf(image: string): string {
  const name = image.split("@")[0] ?? image;
  const first = name.split("/")[0] ?? "";
  const slash = name.includes("/");
  if (slash && (first.includes(".") || first.includes(":") || first === "localhost")) {
    return first.toLowerCase();
  }
  return DOCKER_HUB;
}

export function assertRegistryHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === DOCKER_HUB || HOST.test(h)) return h;
  throw new KodelError("CONFIG_INVALID", `${JSON.stringify(host)} is not a registry host`);
}

export async function readRegistryCredentials(
  base: string,
): Promise<Record<string, RegistryCredential>> {
  let text: string;
  try {
    text = await readFile(registryCredentialsFile(base), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's registry sign-ins are not JSON");
  }
  const r = raw as { v?: unknown; registries?: unknown } | null;
  if (
    r?.v !== REGISTRY_CREDENTIALS_VERSION ||
    typeof r.registries !== "object" ||
    r.registries === null
  ) {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's registry sign-ins cannot be read");
  }
  const out: Record<string, RegistryCredential> = {};
  for (const [host, value] of Object.entries(r.registries as Record<string, unknown>)) {
    const c = value as Partial<RegistryCredential> | null;
    if (
      typeof c?.username !== "string" ||
      typeof c.password !== "string" ||
      typeof c.set_by !== "string" ||
      typeof c.set_at !== "number"
    ) {
      throw new KodelError("UNSUPPORTED_FORMAT", `the node's sign-in to ${host} cannot be read`);
    }
    out[host] = { username: c.username, password: c.password, set_by: c.set_by, set_at: c.set_at };
  }
  return out;
}

async function writeAll(base: string, all: Record<string, RegistryCredential>): Promise<void> {
  const file = registryCredentialsFile(base);
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(
      tmp,
      `${JSON.stringify({ v: REGISTRY_CREDENTIALS_VERSION, registries: all })}\n`,
      { mode: 0o600, flag: "wx" },
    );
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function writeRegistryCredential(
  base: string,
  host: string,
  credential: RegistryCredential,
): Promise<void> {
  const all = await readRegistryCredentials(base);
  all[assertRegistryHost(host)] = credential;
  await writeAll(base, all);
}

export async function removeRegistryCredential(base: string, host: string): Promise<boolean> {
  const all = await readRegistryCredentials(base);
  const key = assertRegistryHost(host);
  if (all[key] === undefined) return false;
  delete all[key];
  await writeAll(base, all);
  return true;
}

export async function registryCredentialViews(base: string): Promise<RegistryCredentialView[]> {
  const all = await readRegistryCredentials(base);
  return Object.entries(all)
    .map(([host, c]) => ({ host, username: c.username, set_by: c.set_by, set_at: c.set_at }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

/** The passwords, for the redaction of every log of the node: they are never written anywhere else. */
export async function registryPasswords(base: string): Promise<string[]> {
  const all = await readRegistryCredentials(base).catch(() => ({}));
  return Object.values(all).map((c) => c.password);
}

/**
 * A client config that signs in to one registry only (`auths` of that host), for a `DOCKER_CONFIG` that lives as long
 * as one pull. The key is the one docker looks up for the host.
 */
export function dockerConfigFor(
  host: string,
  c: Pick<RegistryCredential, "username" | "password">,
): string {
  const key = host === DOCKER_HUB ? "https://index.docker.io/v1/" : host;
  const auth = Buffer.from(`${c.username}:${c.password}`, "utf8").toString("base64");
  return `${JSON.stringify({ auths: { [key]: { auth } } })}\n`;
}
