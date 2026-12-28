/** @jsxImportSource preact */
/** What every screen of automations draws the same: the mark of a start, a badge, and the data it reads. */
import type { AutomationStartDetail, AutomationStartView } from "@kodel-ai/node-client";
import { useEffect, useMemo, useState } from "preact/hooks";
import { MARK_WORDS, type Mark, markOf } from "./automations-model";
import { useClient } from "./context";
import type { NodeData } from "./node-data";
import { ReadAgain } from "./read-again";

const PATHS: Record<Exclude<Mark, "running">, string> = {
  done: "M5 12.5l4.5 4.5L19 7.5",
  nothing: "M12 18.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z",
  failed: "M6 6l12 12M18 6L6 18",
  no_result: "M8.5 9a3.5 3.5 0 1 1 5 3.2c-1 .5-1.5 1.1-1.5 2.3M12 18.5h.01",
  skipped: "M6 12h12",
  stopped: "M7 7h10v10H7z",
  queued: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 8v4.5l3 1.8",
};

export function StartMark(props: { mark: Mark }) {
  const words = MARK_WORDS[props.mark];
  return (
    <span class={`au-mark m-${props.mark}`} role="img" aria-label={words} title={words}>
      {props.mark === "running" ? (
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <circle cx="5" cy="5" r="4.2" fill="currentColor" />
        </svg>
      ) : (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d={PATHS[props.mark]} />
        </svg>
      )}
    </span>
  );
}

const TONES: Record<Mark, string> = {
  running: "run",
  queued: "wait",
  done: "done",
  nothing: "done",
  failed: "fail",
  no_result: "fail",
  skipped: "",
  stopped: "",
};

export function OutcomeBadge(props: { start: AutomationStartView }) {
  const mark = markOf(props.start);
  return (
    <span class={`au-badge ${TONES[mark]}`} data-outcome={mark}>
      {MARK_WORDS[mark]}
    </span>
  );
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type Read<T> = { value?: T; error?: string };

/** Reads again each time the node says the automations changed; what was read stays while it does. */
export function useAutomationRead<T>(data: NodeData, key: string, read: () => Promise<T>): Read<T> {
  const [state, setState] = useState<Read<T> & { key: string }>({ key });
  const reader = useMemo(
    () =>
      new ReadAgain<Read<T>>(
        () =>
          read().then(
            (value) => ({ value }),
            (e: unknown) => ({ error: messageOf(e) }),
          ),
        (got) =>
          setState(
            (old) =>
              ({
                key,
                ...(old.key === key ? old : {}),
                ...got,
                ...("value" in got ? { error: undefined } : {}),
              }) as Read<T> & { key: string },
          ),
      ),
    [key],
  );
  useEffect(() => () => reader.stop(), [reader]);
  useEffect(() => reader.ask(), [reader, data.automations?.view]);
  return state.key === key ? state : {};
}

/** One start; opening it is what makes its result read. */
export function useStart(data: NodeData, id: string, start: string): Read<AutomationStartDetail> {
  const api = useClient();
  const got = useAutomationRead(data, `${id}/${start}`, () => api.automationStart(id, start));
  const fresh = got.value?.fresh === true;
  useEffect(() => {
    if (fresh) void api.seenAutomationStart(id, start).catch(() => undefined);
  }, [api, id, start, fresh]);
  return got;
}
