/**
 * How a workspace's preparation goes (TASK-8K3T), as the window shows it: the stages on the workspace's record
 * (`setup`), and the output of every command in a log beside it, `<state base>/workspaces/<id>.setup.log` (mode 0600).
 * The log is written line by line as the commands run, each line redacted; a private key that spans lines is dropped
 * whole. It is kept to its last megabytes.
 */
import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isWorkspaceId,
  type SetupStageState,
  type WorkspaceSetupStage,
} from "@kodel-ai/pipeline-core";
import { updateWorkspaceRecord, workspacesDir } from "./workspace-records";
import type { ChosenTemplate } from "./workspace-templates";

/** Past this the log is cut to its last `SETUP_LOG_KEEP_BYTES`. */
export const SETUP_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const SETUP_LOG_KEEP_BYTES = 1024 * 1024;

export const setupLogFile = (stateBase: string, id: string): string => {
  if (!isWorkspaceId(id)) throw new Error(`workspace setup log: bad id ${id}`);
  return join(workspacesDir(stateBase), `${id}.setup.log`);
};

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

export class SetupLog {
  private readonly file: string;
  private inKey = false;

  constructor(
    stateBase: string,
    id: string,
    private readonly redact: (text: string) => string = (t) => t,
  ) {
    this.file = setupLogFile(stateBase, id);
  }

  line(raw: string): void {
    let text = raw;
    if (this.inKey) {
      if (KEY_END.test(text)) this.inKey = false;
      return;
    }
    if (KEY_BEGIN.test(text)) {
      this.inKey = !KEY_END.test(text);
      text = "[REDACTED private key]";
    }
    try {
      appendFileSync(this.file, `${this.redact(text)}\n`, { mode: 0o600 });
      const size = statSync(this.file).size;
      if (size > SETUP_LOG_MAX_BYTES) {
        const kept = readFileSync(this.file).subarray(size - SETUP_LOG_KEEP_BYTES);
        const from = kept.indexOf(0x0a) + 1;
        writeFileSync(
          this.file,
          Buffer.concat([Buffer.from("[earlier output omitted]\n"), kept.subarray(from)]),
          {
            mode: 0o600,
          },
        );
        chmodSync(this.file, 0o600);
      }
    } catch {
      // A log that cannot be written never stops the preparation: the record keeps the end of a failure.
    }
  }
}

/** The log of a workspace's preparation, whole or its last `tail` lines; empty when there is none. */
export function readSetupLog(stateBase: string, id: string, tail?: number): string {
  let text: string;
  try {
    text = readFileSync(setupLogFile(stateBase, id), "utf8");
  } catch {
    return "";
  }
  if (tail === undefined) return text;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return `${lines.slice(-tail).join("\n")}${lines.length > 0 ? "\n" : ""}`;
}

/** Where each stage of a preparation is in the record's list. */
export interface PlannedSetup {
  stages: WorkspaceSetupStage[];
  image?: number;
  beforeClone: number[];
  afterClone: number[];
}

/**
 * The stages a new workspace goes through, in the order they run: its folder or clones first (already made when the
 * record is written), then for docker the image and `before_clone`, then the commands after the clone.
 */
export function plannedSetup(
  template: ChosenTemplate,
  redact: (text: string) => string = (t) => t,
): PlannedSetup {
  const stages: WorkspaceSetupStage[] = [{ stage: "clone", state: "done" }];
  const planned: PlannedSetup = { stages, beforeClone: [], afterClone: [] };
  if (template.mode === "docker") {
    planned.image = stages.push({ stage: "image", state: "waiting" }) - 1;
    for (const command of template.pinned.docker?.before_clone ?? []) {
      planned.beforeClone.push(
        stages.push({
          stage: "before_clone",
          command: redact(command).slice(0, 4_000),
          state: "waiting",
        }) - 1,
      );
    }
  }
  for (const command of template.post_setup) {
    planned.afterClone.push(
      stages.push({
        stage: "after_clone",
        command: redact(command).slice(0, 4_000),
        state: "waiting",
      }) - 1,
    );
  }
  return planned;
}

/** Moves one stage on the record, with its times; nothing when the index is not there. */
export async function markStage(
  stateBase: string,
  id: string,
  index: number | undefined,
  state: SetupStageState,
  extra: { exit?: number; note?: string } = {},
  now: () => Date = () => new Date(),
): Promise<void> {
  if (index === undefined) return;
  await updateWorkspaceRecord(stateBase, id, (r) => {
    const setup = [...(r.setup ?? [])];
    const current = setup[index];
    if (current === undefined) return r;
    const at = now().toISOString();
    setup[index] = {
      ...current,
      state,
      ...(state === "running" && current.started_at === undefined ? { started_at: at } : {}),
      ...(state === "done" || state === "failed" || state === "skipped" ? { ended_at: at } : {}),
      ...(extra.exit === undefined ? {} : { exit: extra.exit }),
      ...(extra.note === undefined ? {} : { note: extra.note.slice(0, 200) }),
    };
    return { ...r, setup };
  }).catch(() => undefined);
}

/** The stages that did not run because an earlier one failed. */
export async function skipWaiting(stateBase: string, id: string): Promise<void> {
  await updateWorkspaceRecord(stateBase, id, (r) => ({
    ...r,
    ...(r.setup === undefined
      ? {}
      : {
          setup: r.setup.map((s) =>
            s.state === "waiting" ? { ...s, state: "skipped" as const } : s,
          ),
        }),
  })).catch(() => undefined);
}
