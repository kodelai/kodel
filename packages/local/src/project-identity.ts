/**
 * Who a project is on this machine (`project.ts` of the core): made once, the first time a reader needs it, and
 * kept in the project's settings under the state base (`project-settings.ts`), so every process that finds the
 * settings from the project root finds the same uuid. The one repository of today is the checkout: its `origin`
 * (without a credential in it) and its default branch. The same moment pins that `origin` as written (`pinOrigin`):
 * the remote the node goes on using when the catalog names no clone URL.
 */
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { KodelError, newProjectIdentity, type ProjectIdentity } from "@kodel-ai/pipeline-core";
import type { ProjectSettings } from "@kodel-ai/pipeline-core/node";
import { git } from "./git";
import { pinOrigin } from "./project-remote";
import {
  type ProjectHome,
  projectHome,
  readProjectSettings,
  withSettingsLock,
  writeProjectSettings,
} from "./project-settings";

/**
 * A uuid of version 7 (RFC 9562): the time in milliseconds first, so ids of records sort by when they were made,
 * then random bits. The id of every stored record and of every project.
 */
export function newUuid(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  const time = BigInt(Math.max(0, Math.floor(now)));
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((time >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const GIT_TIMEOUT_MS = 5_000;

/** The `origin` of a checkout and its default branch, as git says them; nothing it cannot say. */
export async function checkoutFacts(
  root: string,
): Promise<{ cloneUrl?: string; defaultBranch?: string }> {
  const run = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await git(
        args,
        root,
        { GIT_OPTIONAL_LOCKS: "0" },
        undefined,
        GIT_TIMEOUT_MS,
      );
      const text = stdout.trim();
      return text === "" ? undefined : text;
    } catch {
      return undefined;
    }
  };
  // As the configuration writes it: `remote get-url` would apply a `url.*.insteadOf` of the moment.
  const cloneUrl = await run(["config", "--get", "remote.origin.url"]);
  const remoteHead = await run(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  const defaultBranch =
    remoteHead?.replace(/^origin\//, "") ?? (await run(["symbolic-ref", "--short", "-q", "HEAD"]));
  return {
    ...(cloneUrl === undefined ? {} : { cloneUrl }),
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
  };
}

/** The identity of a project when its settings hold one; never makes it. */
export async function readProjectIdentity(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ProjectIdentity | undefined> {
  return (await readProjectSettings(await projectHome(root, env))).project;
}

/**
 * The identity of the project at `root`, made and written the first time (a new uuid, epoch 1, the checkout as its
 * one repository). Throws `CONFIG_INVALID` for settings that cannot be read: an identity is never made over them.
 */
export async function ensureProjectIdentity(
  root: string,
  env: Record<string, string | undefined> = process.env,
  /** Where the settings are, when the caller knows it before the project can be found there (a project being added). */
  at?: ProjectHome,
): Promise<ProjectIdentity> {
  const home = at ?? (await projectHome(root, env));
  const known = (await readProjectSettings(home)).project;
  if (known !== undefined) return known;
  return withSettingsLock(home, async () => {
    const settings = await readProjectSettings(home);
    if (settings.project !== undefined) return settings.project;
    const facts = await checkoutFacts(home.root);
    const project = newProjectIdentity({
      uuid: newUuid(),
      folderName: basename(home.root),
      ...facts,
    });
    await pinOrigin(home.root, home.folder);
    const written = await writeProjectSettings(home, { ...settings, project });
    return written.project ?? project;
  });
}
