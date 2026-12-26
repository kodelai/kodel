/**
 * The window's Try it of a workspace setup (TASK-8K3T): a real workspace made with the setup as the person has it
 * (saved or not), the way a session's is made (`GitWorktreeProvider.prepareSession`), so what passes here passes at a
 * start. Its record is marked `trial`: it is no task's, the window lists it apart, and it is taken away when the check
 * ends or by the sweep after an hour. It takes no place among the node's agents.
 *
 * At the end, what the agents need is asked inside its sandbox: git, and which engines answer.
 */
import { randomBytes } from "node:crypto";
import {
  DEFAULT_TEMPLATE_SLUG,
  pinnedSetupOf,
  type WorkspaceRecord,
  type WorkspaceSetup,
} from "@kodel-ai/pipeline-core";
import { sandboxOf } from "@kodel-ai/pipeline-core/node";
import { loadConfig } from "./config";
import { readRegistrySync } from "./node/registry-file";
import { readProjectIdentity } from "./project-identity";
import { clonesOf } from "./project-repositories";
import { realPath } from "./real-path";
import { effectiveMode } from "./sandbox";
import { removeWorkspace } from "./workspace-lifecycle";
import { listWorkspaceRecords, updateWorkspaceRecord } from "./workspace-records";
import { SetupLog } from "./workspace-setup-log";
import { type ChosenTemplate, runPostSetup } from "./workspace-templates";
import { GitWorktreeProvider } from "./worktree";

/** A trial older than this is taken away by the sweep, whatever the window did. */
export const TRIAL_MAX_AGE_MS = 60 * 60_000;

/** What answered inside the trial's sandbox. */
export interface TrialCheck {
  git: boolean;
  /** The engines found in the workspace's sandbox (`claude`, `codex`, `opencode`). */
  engines: string[];
}

export interface TrialInput {
  stateBase: string;
  /** The project's checkout and its folder under the state base. */
  root: string;
  dataDir: string;
  env: Record<string, string | undefined>;
  redact?: (text: string) => string;
  setup: WorkspaceSetup;
  /** The project's Default, whose blocks a setup without its own takes. */
  defaultSetup?: WorkspaceSetup;
  /** Its id, so the window can follow the record before the preparation ends. */
  wid?: string;
}

const WID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A session's id for a trial: the record of its workspace is found by it. */
export function trialWid(): string {
  const bytes = randomBytes(8);
  let out = "w";
  for (const b of bytes) out += WID_CHARS[b % WID_CHARS.length];
  return out;
}

/** The record of a trial's workspace, by its id; `undefined` until the folder is made. */
export function trialRecordOf(stateBase: string, wid: string): WorkspaceRecord | undefined {
  return listWorkspaceRecords(stateBase).find(
    (r) => r.owner.kind === "session" && r.owner.wid === wid,
  );
}

/**
 * Makes the trial's workspace and checks it; answers its record's id and what answered inside. Throws as a start would
 * (`WORKSPACE_SETUP_FAILED` with the workspace's id in `details`).
 */
export async function makeTrialWorkspace(
  input: TrialInput,
): Promise<{ workspace: string; check: TrialCheck }> {
  const wid = input.wid ?? trialWid();
  const node = sandboxOf(readRegistrySync(input.stateBase));
  const template: ChosenTemplate = {
    slug: input.setup.slug,
    ...(input.setup.workspace === undefined ? {} : { workspace: input.setup.workspace }),
    post_setup: [...input.setup.post_setup],
    pinned: pinnedSetupOf(
      input.setup,
      input.setup.slug === DEFAULT_TEMPLATE_SLUG ? undefined : input.defaultSetup,
    ),
    mode: effectiveMode({ settings: node, env: input.env }),
  };
  const identity = await readProjectIdentity(input.root, input.env).catch(() => undefined);
  const clones = clonesOf(identity, await realPath(input.root));
  const provider = new GitWorktreeProvider(input.root, (await loadConfig(input.dataDir)).worktree, {
    stateBase: input.stateBase,
    env: input.env,
    ...(input.redact === undefined ? {} : { redact: input.redact }),
    ...(clones === undefined ? {} : { clones }),
  });
  const made = await provider.prepareSession({ wid, template });
  if (made === undefined || made.workspace === undefined) {
    throw new Error("this project makes no workspaces (no git, or worktree.mode: off)");
  }
  await updateWorkspaceRecord(input.stateBase, made.workspace, (r) => ({ ...r, trial: true }));
  const log = new SetupLog(input.stateBase, made.workspace, input.redact);
  const found: string[] = [];
  const failure = await runPostSetup({
    commands: [
      "git --version",
      'for e in claude codex opencode; do command -v "$e" >/dev/null 2>&1 && echo "engine: $e"; done; true',
    ],
    path: made.path,
    stateBase: input.stateBase,
    env: input.env,
    ...(input.redact === undefined ? {} : { redact: input.redact }),
    onLine: (line) => {
      log.line(line);
      const m = /^engine: (claude|codex|opencode)$/.exec(line.trim());
      if (m?.[1] !== undefined) found.push(m[1]);
    },
  });
  return { workspace: made.workspace, check: { git: failure === undefined, engines: found } };
}

/** Takes a trial's workspace away (the check ended, the person left, or it is older than an hour). */
export async function removeTrialWorkspace(stateBase: string, id: string): Promise<void> {
  await removeWorkspace(stateBase, id, {
    liveUsers: async () => [],
    force: true,
    deleteBranch: true,
  }).catch(() => undefined);
}

/** The trials older than an hour, taken away: the sweep's part. Answers how many. */
export async function sweepTrialWorkspaces(
  stateBase: string,
  now: number = Date.now(),
): Promise<number> {
  let removed = 0;
  for (const r of listWorkspaceRecords(stateBase)) {
    if (r.trial !== true || r.status === "deleted") continue;
    if (now - Date.parse(r.created_at) < TRIAL_MAX_AGE_MS) continue;
    await removeTrialWorkspace(stateBase, r.id);
    removed++;
  }
  return removed;
}
