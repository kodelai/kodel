/**
 * Signing an engine in for the sandbox without a terminal (TASK-8K3T): what the window does in place of
 * `kodel agent login`. The sign-in lands where `kodel agent login` puts it (`engines.ts`).
 *
 * - claude: a token of `claude setup-token`, made on any computer and pasted; `claude setup-token` itself needs a
 *   terminal.
 * - codex: `codex login --device-auth` prints a link and a one-time code without a terminal.
 * - opencode: for OpenAI the same device code (`--method chatgpt-headless`); for another provider a key, which
 *   kodel writes into opencode's own sign-in file (its CLI asks a key only of a terminal).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLAUDE_TOKEN_FILE, engineHomeOf, engineSignInFile } from "./engines";

/** A token as `claude setup-token` prints it: no whitespace, of a sane length. */
const TOKEN = /^[A-Za-z0-9._~+/=-]{20,4096}$/;
/** A token of `claude setup-token`: its prefix, and at least the length it has (a cut paste is refused). */
const CLAUDE_TOKEN = /^sk-ant-oat\d+-[A-Za-z0-9_-]{80,}$/;

/** What is wrong with a pasted claude token (its line breaks already taken out); nothing when it looks whole. */
export function claudeTokenProblem(token: string): string | undefined {
  if (!TOKEN.test(token)) return "that is not a token of claude (one word, no spaces)";
  if (token.startsWith("sk-ant-oat") && !CLAUDE_TOKEN.test(token)) {
    return "that token looks cut (it is shorter than claude's tokens): paste all of it, both lines if it was wrapped";
  }
  return undefined;
}

/** A file put in place whole, under a name of its own first: a link left in the folder is never written through. */
function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

/** Keeps claude's token for the sandbox; answers the file. A wrapped paste is joined first. */
export function writeClaudeToken(stateBase: string, pasted: string): string {
  const token = pasted.replace(/\s+/g, "");
  const problem = claudeTokenProblem(token);
  if (problem !== undefined) throw new Error(problem);
  const file = join(engineHomeOf(stateBase, "claude"), CLAUDE_TOKEN_FILE);
  writePrivate(file, `${token}\n`);
  return file;
}

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Adds a provider's key to opencode's sign-in file for the sandbox (`{"<provider>": {"type": "api", "key"}}`), beside
 * the providers already there.
 */
export function writeOpencodeKey(stateBase: string, provider: string, key: string): string {
  if (!PROVIDER.test(provider))
    throw new Error(`${JSON.stringify(provider)} is not a provider of opencode`);
  const k = key.trim();
  if (k === "" || /\s/.test(k) || k.length > 4096)
    throw new Error("that is not a key (one word, no spaces)");
  const file = engineSignInFile(stateBase, "opencode") as string;
  let all: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw))
      all = raw as Record<string, unknown>;
  } catch {
    all = {};
  }
  all[provider] = { type: "api", key: k };
  writePrivate(file, `${JSON.stringify(all, null, 2)}\n`);
  return file;
}

/** The command that prints a device code for an engine, without a terminal; nothing for an engine that has none. */
export function deviceLogin(
  stateBase: string,
  engine: string,
): { argv: string[]; env: Record<string, string> } | undefined {
  const home = engineHomeOf(stateBase, engine);
  switch (engine) {
    case "codex":
      return { argv: ["codex", "login", "--device-auth"], env: { CODEX_HOME: home } };
    case "opencode":
      return {
        argv: [
          "opencode",
          "auth",
          "login",
          "--standalone",
          "openai",
          "--method",
          "chatgpt-headless",
        ],
        env: { XDG_DATA_HOME: home },
      };
    default:
      return undefined;
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape sequences of a terminal are what is taken out
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*\u0007/g;

/** The link and the one-time code a device sign-in printed, once both are there. */
export function deviceCodeOf(output: string): { url: string; code: string } | undefined {
  const text = output.replace(ANSI, "");
  const url = /https:\/\/[^\s"'<>]+/.exec(text)?.[0];
  const code = /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,6}\b/.exec(text)?.[0];
  return url === undefined || code === undefined ? undefined : { url, code };
}
