/**
 * Git in a run's working copy for `ctx.run.*`: the exit code is an answer (`check-ignore` says "not ignored" with 1),
 * so this one returns it instead of throwing. Hardened like a snapshot: the working copy is the agent's, so nothing
 * there may make git run a program (no hooks, no fsmonitor, no filters on what is read), and nothing there may make a
 * commit stand for another (no replace refs, no grafts, no commit-graph).
 */
import { execFile } from "node:child_process";
import { NO_COMMIT_GRAPH, NO_HOOKS, PLAIN_HISTORY, SAFE_CONFIG } from "../git-run";

export interface GitAnswer {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export function gitIn(
  cwd: string,
  args: string[],
  options: { input?: string | Buffer; env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<GitAnswer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...SAFE_CONFIG, ...NO_HOOKS, ...NO_COMMIT_GRAPH, ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          ...options.env,
          ...PLAIN_HISTORY,
        },
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
        timeout: options.timeoutMs ?? 120_000,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error && typeof code !== "number") {
          reject(new Error(`git ${args[0] ?? ""} failed: ${error.message}`));
          return;
        }
        resolve({
          code: typeof code === "number" ? code : 0,
          stdout: stdout as Buffer,
          stderr: (stderr as Buffer).toString("utf8").trim(),
        });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

/** `gitIn` that must succeed: its stdout as text. */
export async function gitText(
  cwd: string,
  args: string[],
  options: Parameters<typeof gitIn>[2] = {},
): Promise<string> {
  const answer = await gitIn(cwd, args, options);
  if (answer.code !== 0) {
    throw new Error(`git ${args[0] ?? ""} failed: ${answer.stderr.slice(0, 2_000)}`);
  }
  return answer.stdout.toString("utf8");
}

/** The paths of a NUL-separated listing. */
export const nulPaths = (out: string): string[] => out.split("\0").filter((p) => p !== "");

/** Whether a value is a commit or tree id as git writes it (sha-1 or sha-256). */
export const isObjectId = (value: string): boolean => /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
