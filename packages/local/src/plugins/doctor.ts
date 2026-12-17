/**
 * What is wrong with the plugin sources of a project (`kodel plugin doctor`, the node's
 * `GET /v1/projects/{id}/plugins/doctor`): the same checks for the terminal and the window, so the board's banner and
 * the command never disagree. Trust, options and secrets are read as data; a trusted source is started and its
 * tracker asked (`verify`), and a source that uses the node's GitHub sign-in is checked for one.
 */
import { selectionProblems, type TaskAdapter } from "@kodel-ai/pipeline-core";
import { selectionOf } from "@kodel-ai/pipeline-core/node";
import {
  githubSignInState,
  markGitHubTokenRefused,
  readGitHubCredential,
} from "../github-credential";
import { readProjectSettings } from "../project-settings";
import { commandSandbox } from "../sandbox";
import { type PluginPlace, type PluginStatus, pluginStatuses } from "./admin";
import { defaultPluginHost } from "./host-script";
import { findNode, MIN_NODE_V2 } from "./process";
import { pluginTracker } from "./tracker";

export type PluginProblemKind =
  /** It cannot be read: no folder, a bad manifest, options that do not fit. */
  | "broken"
  /** Never trusted, or changed since. */
  | "untrusted"
  /** A variable its manifest reads is not set. */
  | "secrets"
  /** It uses the node's GitHub sign-in and the node is not signed in, or GitHub no longer accepts it. */
  | "sign_in"
  /** Its tracker says what is wrong (`verify`), or could not be asked. */
  | "verify"
  /** Its selection (`select`) does not fit the tracker's fields (TASK-NXKZ). */
  | "select";

export interface PluginProblem {
  kind: PluginProblemKind;
  message: string;
  /** The person's command that fixes it, where there is one. */
  command?: string;
}

export interface PluginDoctorEntry {
  id: string;
  source: string;
  state: PluginStatus["state"];
  ok: boolean;
  /** The tracker answered `verify` with nothing wrong; absent when it was not asked. */
  verified?: boolean;
  problems: PluginProblem[];
}

export interface PluginDoctorReport {
  ok: boolean;
  plugins: PluginDoctorEntry[];
}

export interface PluginDoctorOptions {
  /** Only this plugin. */
  id?: string;
  env?: Record<string, string | undefined>;
  /** Replaces the start of the plugin and its `verify` (tests). */
  verify?: (status: PluginStatus) => Promise<{ message: string; select?: true }[]>;
  timeoutMs?: number;
}

/** How the bundled GitHub plugin says GitHub answered 401 (`plugins/github/plugin.ts`, `failure`). */
const GITHUB_401 = /^GitHub answered 401 to /;

export async function pluginDoctor(
  place: PluginPlace,
  options: PluginDoctorOptions = {},
): Promise<PluginDoctorReport> {
  const env = options.env ?? process.env;
  const statuses = (await pluginStatuses(place)).filter(
    (s) => options.id === undefined || s.id === options.id,
  );
  const kept = await readGitHubCredential(place.base).catch(() => undefined);
  const signedIn = kept !== undefined;
  const signInState = kept === undefined ? undefined : githubSignInState(kept, Date.now());
  const plugins: PluginDoctorEntry[] = [];
  for (const s of statuses) {
    const problems: PluginProblem[] = [];
    if (s.state === "broken") {
      problems.push({ kind: "broken", message: s.problem?.message ?? "it cannot be read" });
    } else if (s.state !== "trusted") {
      problems.push({
        kind: "untrusted",
        message:
          s.state === "changed"
            ? `it changed since it was trusted (${(s.changed ?? []).join(", ")})`
            : "it is not trusted",
        command: `kodel plugin trust ${s.id}`,
      });
    }
    const missing = Object.entries(s.secrets ?? {})
      .filter(([, set]) => !set)
      .map(([name]) => name);
    if (missing.length > 0) {
      problems.push({
        kind: "secrets",
        message: `secrets not set: ${missing.join(", ")}`,
        command: `kodel secret set ${missing[0]}`,
      });
    }
    const usesGitHub =
      s.github_sign_in === true || (s.summary?.credentials ?? []).includes("github");
    if (usesGitHub && !signedIn) {
      problems.push({
        kind: "sign_in",
        message: "it uses the node's GitHub sign-in, and the node is not signed in to GitHub",
      });
    } else if (usesGitHub && signInState !== "ok") {
      problems.push({
        kind: "sign_in",
        message:
          signInState === "expired"
            ? "it uses the node's GitHub sign-in, which expired: connect GitHub again"
            : "it uses the node's GitHub sign-in, which GitHub no longer accepts: connect GitHub again",
      });
    }
    let noNode = false;
    if (s.api === 2) {
      try {
        findNode(env as NodeJS.ProcessEnv, MIN_NODE_V2);
      } catch (e) {
        noNode = true;
        // No Node to run it is a plugin that cannot be used, said with the Node to install.
        problems.push({ kind: "broken", message: e instanceof Error ? e.message : String(e) });
      }
    }
    let verified: boolean | undefined;
    if (s.state === "trusted" && !noNode) {
      try {
        const found = options.verify
          ? await options.verify(s)
          : await verifyOf(place, s, env, options.timeoutMs ?? 30_000);
        verified = found.length === 0;
        // GitHub refused the node's token to the tracker: the sign-in is kept as refused, and the window says so.
        if (
          usesGitHub &&
          kept !== undefined &&
          signInState === "ok" &&
          found.some((p) => GITHUB_401.test(p.message))
        ) {
          await markGitHubTokenRefused(place.base, kept.token).catch(() => false);
        }
        for (const p of found) {
          problems.push({ kind: p.select === true ? "select" : "verify", message: p.message });
        }
      } catch (e) {
        verified = false;
        problems.push({
          kind: "verify",
          message: `the tracker could not be asked: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    plugins.push({
      id: s.id,
      source: s.source,
      state: s.state,
      ok: problems.length === 0,
      ...(verified === undefined ? {} : { verified }),
      problems,
    });
  }
  return { ok: plugins.every((p) => p.ok), plugins };
}

async function verifyOf(
  place: PluginPlace,
  s: PluginStatus,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{ message: string; select?: true }[]> {
  const settings = await readProjectSettings(place.home);
  const entry = settings.tasks.sources.find((x) => x.kind === `plugin:${s.id}`);
  const adapter = (await pluginTracker({
    id: s.id,
    project: place.project,
    entry: { ...(entry as object), from: s.from } as never,
    store: place.store,
    secrets: place.secrets,
    hostScript: defaultPluginHost(env),
    projectRoot: place.root,
    env: env as NodeJS.ProcessEnv,
    // A plugin of api 2 runs only in the node's sandbox, here as where its tasks are read (`tasks/index.ts`).
    sandbox: () => commandSandbox({ stateBase: place.base, env })(),
  })) as {
    verify?: (o: { signal: AbortSignal }) => Promise<{ message: string }[]>;
    queryFields?: TaskAdapter["queryFields"];
    close?: () => Promise<void>;
  };
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const found: { message: string; select?: true }[] = (await adapter.verify?.({ signal })) ?? [];
    const selection = selectionOf(entry?.select);
    if (selection !== undefined) {
      if (adapter.queryFields === undefined) {
        found.push({ message: "it has select, and the tracker has no filters", select: true });
      } else {
        const fields = await adapter.queryFields({ signal });
        for (const message of selectionProblems(selection, fields)) {
          found.push({ message, select: true });
        }
      }
    }
    return found;
  } finally {
    await adapter.close?.();
  }
}
