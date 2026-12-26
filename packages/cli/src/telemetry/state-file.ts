/** `<state base>/telemetry/state.json`, read and changed under a lock: the node, the terminal and the desktop app share it. */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeAtomic } from "@kodel-ai/local";
import {
  decodeTelemetryState,
  emptyTelemetryState,
  encodeTelemetryState,
  KodelError,
  type TelemetryState,
} from "@kodel-ai/pipeline-core";

export const telemetryFile = (base: string) => join(base, "telemetry", "state.json");

export async function readTelemetryState(base: string): Promise<TelemetryState> {
  let text: string;
  try {
    text = await readFile(telemetryFile(base), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyTelemetryState();
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const decoded = decodeTelemetryState(raw);
  if (!decoded.ok) {
    throw new KodelError("UNSUPPORTED_FORMAT", `${telemetryFile(base)}: ${decoded.why}`);
  }
  return decoded.state;
}

/** Reads the state, lets `change` make the next one and writes it; `undefined` writes nothing. */
export async function changeTelemetryState(
  base: string,
  change: (state: TelemetryState) => TelemetryState | undefined,
): Promise<TelemetryState> {
  await mkdir(join(base, "telemetry"), { recursive: true, mode: 0o700 });
  return withFileLock(telemetryFile(base), async () => {
    const before = await readTelemetryState(base);
    const next = change(before);
    if (next === undefined) return before;
    await writeAtomic(telemetryFile(base), encodeTelemetryState(next));
    return next;
  });
}
