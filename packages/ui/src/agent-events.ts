/**
 * A stop or a restart of a run's agent, said to every view of that agent on the page as soon as the node answered:
 * they read the agent again at once instead of at their next poll (F36 of the GitHub e2e).
 */
export const AGENT_CHANGED_EVENT = "kodel:agent-changed";

export interface AgentChangedDetail {
  runId: string;
}

export function agentChanged(runId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AgentChangedDetail>(AGENT_CHANGED_EVENT, { detail: { runId } }),
  );
}

/**
 * When a view reads the agent again after a change: at once, and twice more while the node registers the new agent
 * of a restart (the answer comes before the agent's session is known).
 */
export const AGENT_RELOOK_MS = [0, 1_500, 4_000] as const;

/** Calls `look` at each of `AGENT_RELOOK_MS` after a change of `runId`'s agent; returns the stop of the listening. */
export function onAgentChanged(runId: string, look: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const heard = (e: Event) => {
    if ((e as CustomEvent<AgentChangedDetail>).detail?.runId !== runId) return;
    // A change heard while the reads of the last one are still due starts them again: never more than three due.
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const ms of AGENT_RELOOK_MS) {
      const t = setTimeout(() => {
        timers.delete(t);
        look();
      }, ms);
      timers.add(t);
    }
  };
  window.addEventListener(AGENT_CHANGED_EVENT, heard);
  return () => {
    window.removeEventListener(AGENT_CHANGED_EVENT, heard);
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };
}
