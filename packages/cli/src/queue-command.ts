/**
 * `kodel queue` (TASK-NBWQ): the project's Queue and the settings of its Autostart. Without a subcommand it only reads
 * (an agent may run it); the subcommands that change them are a person's: they refuse without a terminal and inside
 * an agent's session. The node reads the file again at every cycle, so a change takes effect at its next one.
 */
import { relative } from "node:path";
import {
  projectHome,
  readAutostartSettings,
  readQueue,
  resolveBase,
  setAutostartSettings,
  updateQueue,
} from "@kodel-ai/local";
import { applyQueueOp, holdOf, type QueueOp, setHoldNew } from "@kodel-ai/pipeline-core/queue";
import type { Command } from "commander";

export const QUEUE_HUMAN_COMMANDS = [
  "queue add",
  "queue rm",
  "queue pin",
  "queue unpin",
  "queue hold",
  "queue release",
  "queue hold-new",
  "queue autostart",
] as const;

export interface QueueContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  root(): Promise<string>;
  requireHuman(): void;
  fail(message: string): never;
}

async function where(ctx: QueueContext): Promise<{ base: string; project: string }> {
  const base = resolveBase(ctx.environment);
  const home = await projectHome(await ctx.root(), ctx.environment);
  return { base, project: relative(base, home.folder).split("\\").join("/") };
}

/** A task's text with its control characters shown as "?": a title cannot move the terminal's cursor. */
const plain = (text: string): string =>
  [...text].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? "?" : c)).join("");

export function registerQueueCommands(program: Command, ctx: QueueContext): void {
  const queue = program
    .command("queue")
    .description(
      "The project's Queue: what the node starts next, from the top, and its Autostart (reading is open to agents)",
    )
    .option("--json", "print the record as JSON")
    .action(async (opts: { json?: boolean }) => {
      const { base, project } = await where(ctx);
      const [record, settings] = await Promise.all([
        readQueue(base, project),
        readAutostartSettings(base, project).catch((error: unknown) => {
          ctx.out(`autostart:   its settings cannot be read (${plain(String(error))}): off\n`);
          return undefined;
        }),
      ]);
      if (opts.json === true) {
        ctx.out(`${JSON.stringify({ record, autostart: settings ?? null }, null, 2)}\n`);
        return;
      }
      if (settings !== undefined) {
        ctx.out(
          `autostart:   ${settings.enabled ? "on" : "off"}, size ${settings.size}, min ${settings.min}${record.hold_new ? ", hold new tasks" : ""}\n`,
        );
      }
      const pins = new Set(record.pins);
      const ordered = [...record.entries].sort((a, b) => {
        const pa = record.pins.indexOf(a.key);
        const pb = record.pins.indexOf(b.key);
        return (pa < 0 ? Infinity : pa) - (pb < 0 ? Infinity : pb) || a.place - b.place;
      });
      if (ordered.length === 0) ctx.out("queue:       empty\n");
      ordered.forEach((e, i) => {
        ctx.out(
          `${String(i + 1).padStart(3)}. ${plain(e.key)}${pins.has(e.key) ? " (pinned)" : ""}, by ${e.by}\n`,
        );
      });
      for (const h of record.hold) {
        ctx.out(
          `held:        ${plain(h.key)}: ${h.why}${h.run === undefined ? "" : ` (run ${plain(h.run)})`}\n`,
        );
      }
    });

  const op = (name: string, verb: QueueOp, what: string) =>
    queue
      .command(`${name} <keys...>`)
      .description(`${what} (a person's command)`)
      .action(async (keys: string[]) => {
        ctx.requireHuman();
        const { base, project } = await where(ctx);
        const at = Date.now();
        const record = await updateQueue(base, project, (r) =>
          applyQueueOp(r, verb, keys, { by: "person", who: "terminal", at }),
        );
        for (const key of keys) {
          const inQueue = record.entries.some((e) => e.key === key);
          const held = holdOf(record, key);
          ctx.out(
            `${plain(key)}: ${inQueue ? "in the queue" : "not in the queue"}${held === undefined ? "" : `, held (${held})`}\n`,
          );
        }
      });
  op("add", "add", "Put tasks in the Queue after the ones there; this takes a hold off them");
  op(
    "rm",
    "remove",
    "Take tasks out of the Queue: they are held, Autostart does not take them again",
  );
  op("pin", "pin", "Pin tasks of the Queue: they go first, in the order pinned");
  op("unpin", "unpin", "Unpin tasks");
  op("hold", "hold", "Hold tasks: Autostart does not take them until they are released");
  op("release", "release", "Take the hold off tasks");

  queue
    .command("hold-new <on|off>")
    .description(
      "Hold every task of the Backlog and every new one (on), or only those held by hand (off) (a person's command)",
    )
    .action(async (value: string) => {
      ctx.requireHuman();
      if (value !== "on" && value !== "off") ctx.fail(`hold-new takes on or off, not "${value}"`);
      const { base, project } = await where(ctx);
      const record = await updateQueue(base, project, (r) => setHoldNew(r, value === "on"));
      ctx.out(`hold new tasks: ${record.hold_new ? "on" : "off"}\n`);
    });

  queue
    .command("autostart <on|off|size|min> [value]")
    .description("Turn Autostart on or off, or set its window (a person's command)")
    .action(async (what: string, value: string | undefined) => {
      ctx.requireHuman();
      const { base, project } = await where(ctx);
      const number = (): number => {
        const n = Number(value);
        if (!Number.isInteger(n)) ctx.fail(`${what} takes a whole number`);
        return n;
      };
      const patch =
        what === "on"
          ? { enabled: true }
          : what === "off"
            ? { enabled: false }
            : what === "size"
              ? { size: number() }
              : what === "min"
                ? { min: number() }
                : ctx.fail(`autostart takes on, off, size <n> or min <n>, not "${what}"`);
      const settings = await setAutostartSettings(base, project, patch, "terminal");
      ctx.out(
        `autostart: ${settings.enabled ? "on" : "off"}, size ${settings.size}, min ${settings.min}\n`,
      );
    });
}
