/**
 * The agent's turn at a gate on a person's message (TASK-S8RK, step 2). The node takes the tree before the message goes
 * and the branches of the run at work then, follows the agent's session until that turn ends, and records `gate_turn`
 * (with `edited_while_running` when another branch of a fork was at work and the tree changed). What the turn changed
 * is what the gate then shows as outdated; the record is the run's history of it, and what the report counts.
 *
 * The watch lives in the node's process: a node that stops while the turn runs records nothing, and the gate still
 * shows what is outdated, since that is read from the files, not from this record.
 */
import type {
  Decision,
  GateTurnUsage,
  SdkSubscription,
  SessionEvent,
} from "@kodel-ai/pipeline-core";

/** The part of a run the watch needs; `LocalRun` fits it. */
export interface GateTurnRun {
  currentTree(): Promise<
    { kind: "tree"; tree: string } | { kind: "no_repo" } | { kind: "unknown" }
  >;
  branchesAtWork(but: string): Promise<{ node: string; attempt: number }[]>;
  recordGateTurn(input: {
    node: string;
    attempt: number;
    treeBefore: string | null;
    usage?: GateTurnUsage;
    busyBefore?: { node: string; attempt: number }[];
  }): Promise<Decision>;
}

export interface GateTurnDeps {
  /** The live stream of an sdk session, from `from` (0: all it kept). */
  subscribe(sessionId: string, from: number): Promise<SdkSubscription>;
  /** The id of the run's latest agent session, read now; for a session continued for the message. */
  latest(runId: string): Promise<string | undefined>;
  /** How long a turn is followed at most; `GATE_TURN_LIMIT_MS` by default. */
  limitMs?: number;
  timers?: {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /** A failure of the watch, for the node's log; the gate is never held by it. */
  onError?(error: unknown): void;
}

/** A turn at a gate longer than this is let go unrecorded: the gate shows what is outdated all the same. */
export const GATE_TURN_LIMIT_MS = 2 * 60 * 60_000;

export interface GateTurnWatch {
  /** The message went: follow the session until the turn ends. Never awaited by the caller. */
  go(): void;
  /** The message did not go: nothing is followed or recorded. */
  cancel(): void;
}

/**
 * Opens the watch before the message goes: the tree and the branches at work now, and, for a live session
 * (`sessionId`), a subscription made before the message, so its turn cannot end unseen. Without a repository there is
 * nothing to tell, and nothing is watched (`undefined`).
 */
export async function openGateTurn(
  deps: GateTurnDeps,
  run: GateTurnRun,
  input: { runId: string; node: string; attempt: number; sessionId?: string },
): Promise<GateTurnWatch | undefined> {
  const before = await run.currentTree().catch(() => ({ kind: "unknown" as const }));
  if (before.kind === "no_repo") return undefined;
  const treeBefore = before.kind === "tree" ? before.tree : null;
  const busyBefore = await run.branchesAtWork(input.node).catch(() => []);
  let early: SdkSubscription | undefined;
  if (input.sessionId !== undefined) {
    early = await deps.subscribe(input.sessionId, 0).catch(() => undefined);
  }
  let done = false;
  const record = async (usage: GateTurnUsage | undefined) => {
    if (done) return;
    done = true;
    await run.recordGateTurn({
      node: input.node,
      attempt: input.attempt,
      treeBefore,
      ...(usage === undefined ? {} : { usage }),
      ...(busyBefore.length === 0 ? {} : { busyBefore }),
    });
  };
  const fail = (error: unknown) => deps.onError?.(error);
  return {
    cancel() {
      done = true;
      early?.close();
    },
    go() {
      void (async () => {
        // A live session: its first person turn after what it held when subscribed. A continued one: its first turn.
        let sub = early;
        let after = early?.welcome.seq ?? 0;
        if (sub === undefined) {
          const id = await deps.latest(input.runId);
          if (id === undefined) return;
          sub = await deps.subscribe(id, 0);
          after = 0;
        }
        await follow(deps, sub, after, early !== undefined, record);
      })().catch(fail);
    },
  };
}

/** Follows `sub` to the end of the turn the message began, then records it (also when the session ends first). */
function follow(
  deps: GateTurnDeps,
  sub: SdkSubscription,
  after: number,
  personTurn: boolean,
  record: (usage: GateTurnUsage | undefined) => Promise<void>,
): Promise<void> {
  const timers = deps.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  return new Promise<void>((resolve, reject) => {
    let turn: number | undefined;
    let over = false;
    const end = (usage: GateTurnUsage | undefined, write: boolean) => {
      if (over) return;
      over = true;
      timers.clearTimeout(timer);
      sub.close();
      if (!write) return resolve();
      record(usage).then(resolve, reject);
    };
    const timer = timers.setTimeout(
      () => end(undefined, false),
      deps.limitMs ?? GATE_TURN_LIMIT_MS,
    );
    sub.onEvent((event: SessionEvent) => {
      if (event.seq <= after) return;
      if (event.type === "turn.started" && turn === undefined) {
        if (!personTurn || event.origin === "person") turn = event.turn;
        return;
      }
      if (event.type === "turn.completed" && turn !== undefined && event.turn === turn) {
        end(usageOf(event), true);
      }
    });
    // The session ended before the turn did (stopped, crashed): what it changed is recorded all the same.
    sub.onEnd(() => end(undefined, turn !== undefined));
  });
}

function usageOf(event: SessionEvent): GateTurnUsage | undefined {
  if (event.type !== "turn.completed") return undefined;
  const usage: GateTurnUsage = {
    ...(event.tokens === undefined
      ? {}
      : { input_tokens: event.tokens.input, output_tokens: event.tokens.output }),
    ...(event.cost === undefined ? {} : { usd: event.cost.usd }),
  };
  return Object.keys(usage).length === 0 ? undefined : usage;
}
