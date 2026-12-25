/** Small builders of the fake agent's steps, so a scenario reads like what a real agent does. */
import type { FakeClaudePlaybook, FakeClaudeStep, FakeClaudeTurn } from "../../fake-claude-stream";

/**
 * Kickoff and wake-up messages of kodel start with these words; a person's message does not, except one written at a
 * gate, which the node wraps (`gate-question.ts`: "Kodel run <run>: this is the person's message at the gate …").
 */
const GATE_MESSAGE = "Kodel run \\S+: this is the person's message";
export const WAKE = `^(?!${GATE_MESSAGE})(?:Kodel run |The person decided: )`;
export const PERSON = `^(?:${GATE_MESSAGE}|(?!Kodel run |The person decided: ))`;

const numbered = (content: string): string =>
  content
    .split("\n")
    .map((line, i) => `${String(i + 1).padStart(6)}\t${line}`)
    .join("\n");

/** A Read of a file in the step's workdir, answered with `content` as claude numbers it. */
export const read = (path: string, content: string): FakeClaudeStep => ({
  tool: "Read",
  input: { file_path: `$WORKDIR/${path}` },
  output: numbered(content),
});

export const grep = (pattern: string, output: string): FakeClaudeStep => ({
  tool: "Grep",
  input: { pattern, path: "$WORKDIR", output_mode: "content", "-n": true },
  output,
});

export const glob = (pattern: string, files: string[]): FakeClaudeStep => ({
  tool: "Glob",
  input: { pattern, path: "$WORKDIR" },
  output: files.map((file) => `$WORKDIR/${file}`).join("\n"),
});

export const say = (text: string): FakeClaudeStep => ({ say: text });
export const sh = (command: string, description?: string): FakeClaudeStep =>
  description === undefined ? { sh: command } : { sh: command, description };
export const write = (path: string, content: string): FakeClaudeStep => ({ write: path, content });
export const edit = (path: string, old: string, replacement: string): FakeClaudeStep => ({
  edit: path,
  old,
  new: replacement,
});
export const wait = (ms: number): FakeClaudeStep => ({ wait: ms });

/** Drives the run with these playbooks. */
export const drive = (
  nodes: Record<string, FakeClaudePlaybook>,
  options: { subagents?: boolean } = {},
): FakeClaudeStep => ({
  drive: true,
  nodes,
  ...(options.subagents === true ? { subagents: true } : {}),
});

/** What the agent says to a person's message: the message itself is `$MESSAGE`. */
export const reply = (...steps: FakeClaudeStep[]): FakeClaudeTurn => ({ match: PERSON, steps });

/** Every turn kodel starts (the kickoff, a wake-up after a decision) drives the run with these playbooks. */
export const driving = (
  nodes: Record<string, FakeClaudePlaybook>,
  options: { subagents?: boolean } = {},
): FakeClaudeTurn => ({ steps: [drive(nodes, options)] });
