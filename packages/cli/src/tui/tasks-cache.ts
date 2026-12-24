/**
 * What a node keeps of a project's tasks between the windows that read them: one list and one card per task,
 * so that the calls to an external tracker follow the clock and not the number of windows, tabs and screens.
 * A kept answer is given at once; when it is older than the limit, one read in the background renews it.
 */
import type { CardSlot, TasksLoad } from "./tasks-load";

/** How long a kept answer is fresh. The Tasks screen asks every 15 s, so it stays live. */
export const TASKS_FRESH_MS = 15_000;
/** A read of a tracker that takes longer than this counts as failed: a hung call must not freeze the list. */
export const READ_LIMIT_MS = 60_000;
/** What a window waits for a renewal that has just begun: a read this quick is not worth a flag. */
export const RENEW_GRACE_MS = 300;
const LATE = "the tracker did not answer in time";
/** The most cards kept for one project. */
export const CARDS_KEPT = 64;

type Ready<T> = Extract<T, { status: "ready" }>;

/** A timer of the cache never keeps the process alive. */
function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/** One kept answer and the read that renews it. */
class Slot<T extends { status: string }> {
  private value: Ready<T> | undefined;
  private at = 0;
  private flight: Promise<T> | undefined;
  /** The last read that failed: it counts as a read, so a tracker that refuses is not asked by every window. */
  private failed: { at: number; answer: T } | { at: number; error: unknown } | undefined;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly now: () => number,
    private readonly fresh: number,
    private readonly limit: number,
    /** What a read that outlasts the limit answers, in the form of the reader's own failures. */
    private readonly late: T,
    /** How long a window's answer waits for a renewal that has just begun, before it goes out as the kept one. */
    private readonly grace: number,
  ) {}

  /** The kept answer as the window gets it, or the read's own when nothing is kept. */
  async get(): Promise<T> {
    const kept = this.value;
    if (kept === undefined) {
      const failed = this.failed;
      if (
        failed !== undefined &&
        this.flight === undefined &&
        this.now() - failed.at < this.fresh
      ) {
        if ("error" in failed) throw failed.error;
        return failed.answer;
      }
      return await this.start();
    }
    if (this.now() - this.at >= this.fresh && this.flight === undefined && !this.coolingDown()) {
      void this.start().catch(() => undefined);
    }
    // A renewal that ends within the grace is answered fresh: a quick tracker never shows as "refreshing".
    const flight = this.flight;
    if (flight !== undefined) await this.within(flight);
    // A write dropped what was kept while this answer waited: the old value must not go out as fresh.
    if (this.value === undefined) return await this.get();
    const value = this.value;
    return (this.flight === undefined ? value : { ...value, refreshing: true }) as T;
  }

  private within(flight: Promise<T>): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = unref(setTimeout(resolve, this.grace));
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      flight.then(done, done);
    });
  }

  /** The read, cut off after `READ_LIMIT_MS`: what a hung tracker answers late is dropped. */
  private limited(): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // The readers never throw: their failures are answers, so this one is an answer too.
      const timer = unref(setTimeout(() => resolve(this.late), this.limit));
      this.read().then(
        (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private coolingDown(): boolean {
    return this.failed !== undefined && this.now() - this.failed.at < this.fresh;
  }

  /** Forget the answer: the next read waits for the tracker (a write was made here). */
  drop(): void {
    this.value = undefined;
    this.at = 0;
    this.failed = undefined;
    this.flight = undefined;
  }

  private start(): Promise<T> {
    if (this.flight !== undefined) return this.flight;
    const flight: Promise<T> = this.limited().then(
      (answer) => {
        if (this.flight === flight) {
          // Only a good answer is kept; a failure leaves what was kept and is tried again at the next ask.
          if (answer.status === "ready") {
            this.value = answer as Ready<T>;
            this.at = this.now();
            this.failed = undefined;
          } else this.failed = { at: this.now(), answer };
          this.flight = undefined;
        }
        return answer;
      },
      (error: unknown) => {
        if (this.flight === flight) {
          this.flight = undefined;
          this.failed = { at: this.now(), error };
        }
        throw error;
      },
    );
    this.flight = flight;
    return flight;
  }
}

export interface TasksCache {
  list(): Promise<TasksLoad>;
  card(key: string): Promise<CardSlot>;
  /** A write was made: the list and the card of `key` (every card without it) are read again. */
  drop(key?: string): void;
}

export function createTasksCache(
  read: { list: () => Promise<TasksLoad>; card: (key: string) => Promise<CardSlot> },
  now: () => number = Date.now,
  fresh: number = TASKS_FRESH_MS,
  limit: number = READ_LIMIT_MS,
  grace: number = RENEW_GRACE_MS,
): TasksCache {
  const list = new Slot(
    read.list,
    now,
    fresh,
    limit,
    {
      status: "error",
      message: LATE,
    } as TasksLoad,
    grace,
  );
  const cards = new Map<string, Slot<CardSlot>>();
  return {
    list: () => list.get(),
    card(key) {
      let slot = cards.get(key);
      if (slot === undefined) {
        slot = new Slot<CardSlot>(
          () => read.card(key),
          now,
          fresh,
          limit,
          {
            status: "failed",
            message: LATE,
          },
          grace,
        );
        if (cards.size >= CARDS_KEPT) {
          const oldest = cards.keys().next().value;
          if (oldest !== undefined) cards.delete(oldest);
        }
      } else {
        cards.delete(key);
      }
      cards.set(key, slot);
      return slot.get();
    },
    drop(key) {
      list.drop();
      if (key === undefined) for (const slot of cards.values()) slot.drop();
      else cards.get(key)?.drop();
    },
  };
}
