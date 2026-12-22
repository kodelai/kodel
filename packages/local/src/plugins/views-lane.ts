/**
 * The views lane of a plugin (TASK-RDET part 2): the calls of its pages (`callTool` from a frame) go to a process of
 * the role `views`, apart from the work of runs, bound read only. What this module adds around that process:
 *
 * - the limits of the lane: at most 4 calls at once per plugin and project, 20 a second per plugin, 5 a second per
 *   frame; an answer of at most 64 KB once redacted;
 * - the mark of a tool that broke its `read_only` from a view (`ReadOnlyViolations`): kept by the node under the
 *   plugin's version, so a restart of the process does not lift it; only the person's trust given again does;
 * - the audit line of a call, its arguments redacted, never its answer.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError, redactDeep } from "@kodel-ai/pipeline-core";

export const VIEWS_LIMITS = {
  /** A call from a view gives up after this long, whatever the tool's own `timeout_s`. */
  timeoutMs: 15_000,
  concurrent: 4,
  perPluginPerSecond: 20,
  perFramePerSecond: 5,
  answerBytes: 64 * 1024,
} as const;

/** What a view's `callTool` gets: the tool's data, or its failure. */
export type ViewCallAnswer = { data: unknown } | { code: string; message: string };

const FILE_VERSION = 1;

/**
 * The tools that wrote or pushed when a view called them, by plugin, version and tool. The views lane never calls such a
 * tool again until the person trusts the plugin again (`clear`).
 */
export class ReadOnlyViolations {
  constructor(private readonly base: string) {}

  private file(plugin: string): string {
    return join(this.base, "plugins", "read-only-violations", `${plugin}.json`);
  }

  private async read(plugin: string): Promise<Record<string, string[]>> {
    try {
      const raw = JSON.parse(await readFile(this.file(plugin), "utf8")) as {
        v?: unknown;
        tools?: unknown;
      };
      if (raw.v !== FILE_VERSION || typeof raw.tools !== "object" || raw.tools === null) return {};
      return raw.tools as Record<string, string[]>;
    } catch {
      return {};
    }
  }

  async has(plugin: string, version: string, tool: string): Promise<boolean> {
    return (await this.read(plugin))[version]?.includes(tool) === true;
  }

  async mark(plugin: string, version: string, tool: string): Promise<void> {
    const tools = await this.read(plugin);
    const list = tools[version] ?? [];
    if (list.includes(tool)) return;
    tools[version] = [...list, tool].sort();
    const file = this.file(plugin);
    await mkdir(join(this.base, "plugins", "read-only-violations"), {
      recursive: true,
      mode: 0o700,
    });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ v: FILE_VERSION, tools }, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(tmp, file);
  }

  /** The marks of a plugin, by version (for its card and `kodel plugin doctor`). */
  async list(plugin: string): Promise<Record<string, string[]>> {
    return this.read(plugin);
  }

  /** The person trusted the plugin again: every mark of it goes. */
  async clear(plugin: string): Promise<void> {
    const { rm } = await import("node:fs/promises");
    await rm(this.file(plugin), { force: true });
  }
}

/** A window of one second, counted. */
class PerSecond {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly max: number) {}
  take(key: string, now: number): boolean {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < 1_000);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }
}

/** The limits of the lane, shared by the node's views of every plugin. */
export class ViewsLimiter {
  private readonly perPlugin = new PerSecond(VIEWS_LIMITS.perPluginPerSecond);
  private readonly perFrame = new PerSecond(VIEWS_LIMITS.perFramePerSecond);
  private readonly running = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Take a place for a call, or refuse it (`PLUGIN_RATE_LIMITED`); `release` gives it back. */
  enter(plugin: string, project: string, frame: string | undefined): () => void {
    const key = `${plugin}\u0000${project}`;
    const at = this.now();
    if ((this.running.get(key) ?? 0) >= VIEWS_LIMITS.concurrent)
      throw limited(plugin, `${VIEWS_LIMITS.concurrent} calls of its views already go`);
    if (frame !== undefined && !this.perFrame.take(`${key}\u0000${frame}`, at))
      throw limited(
        plugin,
        `a view calls more than ${VIEWS_LIMITS.perFramePerSecond} times a second`,
      );
    if (!this.perPlugin.take(key, at))
      throw limited(
        plugin,
        `its views call more than ${VIEWS_LIMITS.perPluginPerSecond} times a second`,
      );
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.running.set(key, (this.running.get(key) ?? 1) - 1);
    };
  }
}

const limited = (plugin: string, why: string) =>
  new KodelError("PLUGIN_RATE_LIMITED", `plugin "${plugin}": ${why}`, undefined, { plugin });

/** The answer of a view's call as the frame gets it: redacted, at most 64 KB. */
export function viewAnswer(plugin: string, data: unknown): ViewCallAnswer {
  const redacted = redactDeep(data === undefined ? null : data);
  const text = JSON.stringify(redacted) ?? "null";
  if (new TextEncoder().encode(text).length > VIEWS_LIMITS.answerBytes) {
    return {
      code: "PLUGIN_RESPONSE_TOO_LARGE",
      message: `plugin "${plugin}": a view's answer is over ${VIEWS_LIMITS.answerBytes / 1024} KB: ask for less (since, a page)`,
    };
  }
  return { data: redacted };
}

/** The audit line of a view's call: who, which tool, its arguments redacted; never the answer. */
export const viewAuditLine = (
  plugin: string,
  tool: string,
  args: Record<string, unknown>,
  outcome: string,
): string =>
  `kodel: view call ${plugin}.${tool} ${JSON.stringify(redactDeep(args)).slice(0, 2_000)} -> ${outcome}`;
