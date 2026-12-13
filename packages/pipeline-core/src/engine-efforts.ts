/**
 * The efforts each engine takes, as kodel passes them (PSCR-C1): the one table the config, the start of a run's
 * agent, the manager, the window and a pipeline's `runs_with` are checked against. A model may take fewer: the engine
 * says which when asked (claude's `initialize`, codex's `model/list`). codex and opencode fail a turn with an effort
 * the model has not; claude does not refuse one it does not know, it runs with its default.
 *
 * Read from the engines themselves (docs/engines.md, "Effort"): claude 2.1.345 `--effort` takes low…max; codex
 * 0.165's `turn/start` takes the levels its models advertise, low…max (and `ultra`, which kodel does not name; no
 * model takes `minimal`, 2026-12-13); opencode 2.0.32 has no effort of its own and takes one as a variant of a named
 * model (`variant` of the model reference).
 */
import { EFFORTS, type Effort } from "./sessions/events";

export const ENGINE_EFFORTS: Readonly<Record<string, readonly Effort[]>> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max"],
  opencode: EFFORTS,
};

/** The efforts an engine takes; none for an engine kodel sets no effort of. */
export const effortsOf = (engine: string): readonly Effort[] =>
  Object.hasOwn(ENGINE_EFFORTS, engine) ? (ENGINE_EFFORTS[engine] ?? []) : [];

/** Why `engine` cannot be given this effort, in words that name what it takes; nothing when it can. */
export function effortProblem(engine: string, effort: unknown): string | undefined {
  if (!(EFFORTS as readonly unknown[]).includes(effort)) {
    return `${String(effort)} is not an effort (an effort is one of ${EFFORTS.join(", ")})`;
  }
  const takes = effortsOf(engine);
  if (takes.length === 0) return `${engine} takes no effort kodel can set`;
  if (takes.includes(effort as Effort)) return undefined;
  return `${engine} does not take the effort ${String(effort)} (it takes ${takes.join(", ")})`;
}
