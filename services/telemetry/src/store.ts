/** Where the events are kept. The receiver knows only this, so the storage can be changed without the clients. */
import type { UsageEvent } from "@kodel-ai/node-client/telemetry";

export interface StoredEvent extends UsageEvent {
  /** The time by the client's clock, when `time` was corrected; else the same. */
  client_time: string;
}

export interface EventStore {
  /** Writes the events of an install, each once; those of a deleted install are left out. */
  insert(input: {
    install_id: string;
    install_hash: string;
    consent_v: number;
    received_at: string;
    events: readonly StoredEvent[];
  }): Promise<void>;
  /** How many events were taken on a day (UTC). */
  taken(day: string): Promise<number>;
  /** How many ids were remembered as deleted on a day (UTC). */
  deleted(day: string): Promise<number>;
  /** Deletes everything of an install and, with `remember`, keeps its hash. */
  deleteInstall(input: {
    install_id: string;
    install_hash: string;
    at: string;
    remember: boolean;
  }): Promise<void>;
  /** Deletes the events received before one time and the remembered hashes of before another. */
  deleteBefore(input: { events: string; deleted: string }): Promise<{ bytes?: number }>;
}
