/**
 * `kodel dictation command` (`docs/voice.md`, "Dictation"): the program of the person's own that the local dictation
 * engine runs. The node starts it at every dictation, so only a person at a terminal sets it: `set` and `clear`
 * refuse without a terminal and inside an agent's session, and ask for a confirmation. No call of the node's API
 * writes it. `show` only reads and is the agent's.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveBase } from "@kodel-ai/local";
import { dictationCustomSchema } from "@kodel-ai/pipeline-core";
import type { Command } from "commander";
import { dictationCustomPath } from "./voice/dictation";

export const DICTATION_HUMAN_COMMANDS = [
  "dictation command set",
  "dictation command clear",
] as const;

export interface DictationContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  requireHuman(): void;
  mustConfirm(question: string): Promise<void>;
  fail(message: string): never;
}

/** A line with its control characters shown as "?": a program's name cannot move the terminal's cursor. */
const plain = (text: string): string =>
  [...text].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? "?" : c)).join("");

export function registerDictationCommands(program: Command, ctx: DictationContext): void {
  const file = () => dictationCustomPath(resolveBase(ctx.environment));
  const dictation = program
    .command("dictation")
    .description("Dictation into the message field: the local engine's own program");
  const command = dictation
    .command("command")
    .description("The program of your own the local dictation engine runs (only you set it)");

  command
    .command("show")
    .description("Show the program, if one is set")
    .action(async () => {
      const text = await readFile(file(), "utf8").catch(() => undefined);
      let raw: unknown;
      try {
        raw = text === undefined ? undefined : JSON.parse(text);
      } catch {
        // The node reads a file it cannot parse as no program at all: say what the node does.
        raw = undefined;
      }
      const parsed = raw === undefined ? undefined : dictationCustomSchema.safeParse(raw);
      if (parsed === undefined || !parsed.success) {
        ctx.out("no program of your own is set: the local engine uses a preset\n");
        return;
      }
      ctx.out(`${[parsed.data.program, ...parsed.data.args].map(plain).join(" ")}\n`);
    });

  command
    .command("set")
    .description(
      "Set the program: the recording is its standard input, as a WAV, and its standard output is the text",
    )
    .argument("<program>", "the program to run, with no shell")
    .argument("[args...]", "its arguments")
    .allowUnknownOption()
    .action(async (name: string, args: string[]) => {
      ctx.requireHuman();
      const parsed = dictationCustomSchema.safeParse({ v: 1, program: name, args });
      if (!parsed.success) ctx.fail("the program or its arguments are not valid");
      await ctx.mustConfirm(
        `The node will run \`${[name, ...args].map(plain).join(" ")}\` at every dictation, with the audio. Set it`,
      );
      const path = file();
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp-${process.pid}`;
      await writeFile(tmp, `${JSON.stringify(parsed.data, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
      ctx.out('set: choose "Your program" for dictation in Settings → Voice to use it\n');
    });

  command
    .command("clear")
    .description("Forget the program: the local engine goes back to its preset")
    .action(async () => {
      ctx.requireHuman();
      await ctx.mustConfirm("Forget the program of your own for the local dictation engine");
      await rm(file(), { force: true });
      ctx.out("cleared\n");
    });
}
