/**
 * A scenario of the run feed (TASK-PSJR): a throwaway project, a pipeline, a task and the script of a fake `claude`
 * that plays the agent, so the window's feed can be looked at, and tested, without a model (`docs/scenarios.md`).
 */
import type { FakeClaudeTurn } from "../../fake-claude-stream";

export interface FeedScript {
  /** Each played once, for the first message that matches it. */
  turns?: FakeClaudeTurn[];
  /** Played for every message that matches one, after `turns`. */
  repeat?: FakeClaudeTurn[];
  /** Every other message. */
  rest: FakeClaudeTurn;
}

export interface FeedScenario {
  /** The id: the folder, the command's argument. */
  name: string;
  /** One line for people. */
  title: string;
  /** The ids of the feed's cases it shows (A1-F3 of the run feed's plan). */
  covers: string[];
  /** The pipeline, kept as `.kodel/pipelines/<name>.yaml`. */
  pipeline: { name: string; yaml: string };
  /** Files of the project besides the pipeline and the config, by path. */
  files: Record<string, string>;
  /** Lines added to `.kodel/config.yaml` (an `agents` block, say). */
  config?: string[];
  task: { title: string; body: string };
  script: FeedScript;
  /** What the person does in the window, step by step, to walk the scenario. */
  guide: string[];
}
