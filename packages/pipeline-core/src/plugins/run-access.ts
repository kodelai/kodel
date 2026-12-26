/**
 * A run's working copy as a plugin reaches it (`ctx.run.*`, docs/plans/plugin_api_design.md, section 7
 * "read, write, exec, push" and section 17): the methods the plugin calls on the node (`host.run.*`), their
 * parameters, the extra rules a path of a working copy obeys, the person's narrowing of the permissions, the patch a
 * plugin hands to `apply` and the changes an `exec` left. Pure: the node reads the files, runs git and the command,
 * and asks this module what is allowed.
 *
 * The run is never a parameter: the node binds every call to (plugin, project, run, attempt) when it makes the call,
 * and a method finds the run there. A parameter named `run` is refused like any unknown key.
 */

import { z } from "zod/v3";
import { withoutTrailing } from "../trailing";
import {
  checkPermission,
  normalizePath,
  type PermissionCheck,
  type PermissionContext,
  type PermissionDecision,
  type PermissionRequest,
  type PluginPermissions,
} from "./patterns";

/** The methods of `ctx.run.*`, as the plugin calls them on the node. */
export const RUN_METHODS = [
  "host.run.read",
  "host.run.files",
  "host.run.diff",
  "host.run.head",
  "host.run.write",
  "host.run.apply",
  "host.run.exec",
  "host.run.push",
  "host.run.fetchBase",
] as const;
export type RunMethod = (typeof RUN_METHODS)[number];

/** What `host.supports` answers for the working copy: one feature per method (`run.exec`). */
export const RUN_FEATURES = RUN_METHODS.map((m) => m.slice("host.".length));

export const RUN_LIMITS = {
  /** `read` and `diff`: one answer. */
  readBytes: 10 * 1024 * 1024,
  /** `write` and `apply`: what one call may put in the working copy. */
  writeBytes: 10 * 1024 * 1024,
  /** The most paths `files` answers. */
  files: 10_000,
  /** `exec`: each of stdout and stderr is cut there. */
  execOutputBytes: 1024 * 1024,
  /** `exec`: the time a command gets when the call names none, and the most it may name. */
  execDefaultS: 120,
  execMaxS: 600,
  /** `exec` calls of one plugin process at once. */
  execPerProcess: 2,
} as const;

/** One working copy of the run, as `ctx.run.repos` shows it. */
export interface RunRepoInfo {
  name: string;
  /** The run's branch; absent when the run works in the repository root. */
  branch?: string;
  /** The commit the run's work began at. */
  base?: string;
  /** `HEAD` of the working copy when the call was bound. */
  head?: string;
  /** The url of its `origin` remote, without a credential: which repository of a code host it is. */
  remote?: string;
}

/** What `ctx.run` holds besides its methods. */
export interface RunInfo {
  id: string;
  attempt: number;
  round?: number;
  task?: string;
  repos: RunRepoInfo[];
}

// ---------------------------------------------------------------------------------------------- parameters

const repo = z.string().min(1).max(100).optional();
const text = (max: number) => z.string().max(max);

const SCHEMAS = {
  "host.run.read": z.object({ path: text(4096), repo }).strict(),
  "host.run.files": z.object({ glob: text(4096), repo, ignored: z.boolean().optional() }).strict(),
  "host.run.diff": z.object({ repo }).strict(),
  "host.run.head": z.object({ repo }).strict(),
  "host.run.write": z
    .object({ path: text(4096), text: text(RUN_LIMITS.writeBytes), repo })
    .strict(),
  "host.run.apply": z.object({ patch: text(RUN_LIMITS.writeBytes), repo }).strict(),
  "host.run.exec": z
    .object({
      command: z.union([
        text(64 * 1024),
        z
          .array(text(64 * 1024))
          .min(1)
          .max(1_000),
      ]),
      repo,
      timeout_s: z.number().int().min(1).max(RUN_LIMITS.execMaxS).optional(),
    })
    .strict(),
  "host.run.push": z.object({ repo }).strict(),
  "host.run.fetchBase": z.object({ repo }).strict(),
} as const;

export type RunParams = { [M in RunMethod]: z.infer<(typeof SCHEMAS)[M]> };

/** The parameters of a call, checked; `problem` says what is wrong with them. */
export function parseRunParams<M extends RunMethod>(
  method: M,
  params: unknown,
): { params: RunParams[M] } | { problem: string } {
  const parsed = SCHEMAS[method].safeParse(params ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { problem: `${method}: ${at}${issue?.message ?? "invalid parameters"}` };
  }
  return { params: parsed.data as RunParams[M] };
}

export const isRunMethod = (method: string): method is RunMethod =>
  (RUN_METHODS as readonly string[]).includes(method);

// ---------------------------------------------------------------------------------------------- paths

/** Never readable or writable, after the forms a file system folds into them are taken away. */
const NEVER_NAMES = [".git", ".kodel"];

/**
 * Code points a file system may drop from a name (HFS+ ignores them, so `.g‌it` is `.git` there): a path of a
 * working copy never holds one.
 */
const IGNORABLE_RANGES: [number, number][] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfff8],
];
const hasIgnorable = (text: string): boolean =>
  [...text].some((c) => {
    const p = c.codePointAt(0) ?? 0;
    return IGNORABLE_RANGES.some(([from, to]) => p >= from && p <= to);
  });

/**
 * A path of a working copy in its one form, or why it is refused. Besides `normalizePath` (no `..`, no absolute path,
 * no NUL or control sign, NFC): no code point a file system ignores, and no name that a file system reads as `.git` or
 * `.kodel` (`.git.`, `.git `, the short name `git~1`). Case is kept: a name that differs from the file on disk only
 * in case is refused by the node, which sees the disk.
 */
export function runPath(path: string): { path: string } | { problem: string } {
  const n = normalizePath(path);
  if ("problem" in n) return n;
  if (hasIgnorable(n.path)) {
    return { problem: "the path holds a character a file system may ignore" };
  }
  for (const part of n.path.split("/")) {
    const folded = withoutTrailing(part.toLowerCase(), ". ");
    if (
      (folded !== part.toLowerCase() && NEVER_NAMES.includes(folded)) ||
      /^(git|kodel)~\d+$/.test(part.toLowerCase())
    ) {
      return { problem: `"${part}" may be read as ${folded || part} by a file system` };
    }
  }
  return n;
}

/** Whether a path is under `.github/workflows/` (any case): pushing a change there needs `push.workflows`. */
export const isWorkflowPath = (path: string): boolean =>
  /^\.github\/workflows\//i.test(path.normalize("NFC"));

// ---------------------------------------------------------------------------------------------- the person's narrowing

/**
 * The person's narrowing of a plugin's permissions at the trust: each key it names replaces the declared one (an
 * empty list, or `push: false`, takes it away); a key it does not name is left as declared. It can only narrow:
 * `checkGranted` asks both.
 */
export interface NarrowedPermissions extends Omit<PluginPermissions, "push"> {
  push?: PluginPermissions["push"] | false;
}

const subjectOf = (reason: string): string =>
  /^(?:read|write|exec|network|push)(?: (?:"(?:[^"\\]|\\.)*"|\[[^\]]*\]|[^\s:]+))?/.exec(
    reason,
  )?.[0] ?? reason;

/**
 * The check of a request against what the plugin may do: its declared permissions and, when the person cut them
 * down, that narrowing too. What the person narrowed behaves as undeclared: a request passes only when both allow it.
 */
export function checkGranted(
  declared: PluginPermissions | undefined,
  narrowed: NarrowedPermissions | undefined,
  request: PermissionRequest,
  context: PermissionContext = {},
): PermissionCheck {
  const first = checkPermission(declared, request, context);
  if (!first.allowed || narrowed === undefined) return first;
  const cut: PluginPermissions = {};
  const p = declared ?? {};
  for (const key of ["network", "read", "write", "exec"] as const) {
    const v = key in narrowed ? narrowed[key] : p[key];
    if (v !== undefined) (cut as Record<string, unknown>)[key] = v;
  }
  const push = "push" in narrowed ? narrowed.push : p.push;
  if (push !== undefined && push !== false) cut.push = push;
  const second = checkPermission(cut, request, context);
  if (second.allowed) return first;
  const decisions: PermissionDecision[] = second.decisions.map((d) =>
    d.allowed
      ? d
      : {
          kind: d.kind,
          allowed: false,
          reason: `${subjectOf(d.reason)}: not granted by the person`,
        },
  );
  const denied = decisions.filter((d) => !d.allowed);
  return { allowed: false, reason: denied.map((d) => d.reason).join("; "), decisions };
}

// ---------------------------------------------------------------------------------------------- patches

export interface PatchLine {
  op: " " | "-" | "+";
  text: string;
}

export interface PatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: PatchLine[];
  /** The last old line has no newline at the end of the file. */
  oldNoEol: boolean;
  /** The last new line has no newline at the end of the file. */
  newNoEol: boolean;
}

export interface PatchFile {
  op: "modify" | "add" | "delete" | "rename" | "copy";
  /** The file the patch reads (absent for `add`). */
  oldPath?: string;
  /** The file the patch writes (absent for `delete`). */
  newPath?: string;
  hunks: PatchHunk[];
}

const MODE_REGULAR = "100644";

/** A path of a patch header: C-quoted as git writes it (`"a/\303\244.txt"`), or plain up to a tab. */
function headerPath(raw: string): string | { problem: string } {
  const value = raw.trimEnd();
  if (!value.startsWith('"')) return value.split("\t")[0] ?? "";
  const bytes: number[] = [];
  let i = 1;
  for (; i < value.length; i++) {
    const c = value[i] as string;
    if (c === '"') break;
    if (c !== "\\") {
      bytes.push(...new TextEncoder().encode(c));
      continue;
    }
    const next = value[++i];
    const simple: Record<string, number> = {
      n: 10,
      t: 9,
      r: 13,
      '"': 34,
      "\\": 92,
      a: 7,
      b: 8,
      f: 12,
      v: 11,
    };
    if (next !== undefined && next in simple) bytes.push(simple[next] as number);
    else if (next !== undefined && /[0-7]/.test(next)) {
      const oct = value.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return { problem: "a quoted path holds a broken escape" };
      bytes.push(Number.parseInt(oct, 8));
      i += 2;
    } else return { problem: "a quoted path holds a broken escape" };
  }
  if (value[i] !== '"') return { problem: "a quoted path is not closed" };
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return { problem: "a quoted path is not UTF-8" };
  }
}

const strip = (path: string, prefix: "a/" | "b/"): string =>
  path.startsWith(prefix) ? path.slice(2) : path;

/**
 * Parse a patch for `ctx.run.apply`: the unified diff `git diff` writes, or a plain one. What the node could not
 * check is refused, never guessed: a symbolic link, a submodule, a change of a file's mode (a new file is
 * `100644`), a binary patch. Paths are returned as written, without `a/` and `b/`; the caller checks each against
 * `write` with `runPath`.
 */
export function parsePatch(text: string): { files: PatchFile[] } | { problem: string } {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const files: PatchFile[] = [];
  let current:
    | (PatchFile & { git: boolean; header?: [string, string]; minus?: string; plus?: string })
    | undefined;
  const finish = (): string | undefined => {
    if (!current) return undefined;
    const f = current;
    const a = f.minus ?? (f.op === "add" ? undefined : f.header?.[0]);
    const b = f.plus ?? (f.op === "delete" ? undefined : f.header?.[1]);
    if (f.op === "rename" || f.op === "copy") {
      if (f.oldPath === undefined || f.newPath === undefined)
        return "a rename names both of its paths";
    } else {
      if (a === "/dev/null" && b === "/dev/null") return "a file of the patch names no path";
      if (a === "/dev/null" || f.op === "add") {
        f.op = "add";
        f.newPath = b;
        delete f.oldPath;
      } else if (b === "/dev/null" || f.op === "delete") {
        f.op = "delete";
        f.oldPath = a;
        delete f.newPath;
      } else {
        f.oldPath = a;
        f.newPath = b;
        if (a !== b) return `a change from ${a} to ${b} must be written as a rename`;
      }
    }
    if ((f.oldPath ?? f.newPath) === undefined || f.oldPath === "" || f.newPath === "")
      return "a file of the patch names no path";
    if (f.op === "modify" && f.hunks.length === 0)
      return `the patch changes nothing in ${f.oldPath}`;
    const out: PatchFile = { op: f.op, hunks: f.hunks };
    if (f.oldPath !== undefined) out.oldPath = f.oldPath;
    if (f.newPath !== undefined) out.newPath = f.newPath;
    files.push(out);
    current = undefined;
    return undefined;
  };
  const mode = (value: string, what: string): string | undefined => {
    const m = value.trim();
    if (m === "120000") return `${what} makes a symbolic link`;
    if (m === "160000") return `${what} names a submodule`;
    if (m !== MODE_REGULAR && m !== "100755") return `${what} has the mode ${m}`;
    return undefined;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.startsWith("diff --git ")) {
      const problem = finish();
      if (problem) return { problem };
      current = { op: "modify", hunks: [], git: true };
      const rest = line.slice("diff --git ".length);
      // Unquoted and equal on both sides (`a/x y b/x y`): split in the middle; anything else is read from the
      // `---`/`+++` or rename lines that follow.
      if (!rest.startsWith('"')) {
        const half = (rest.length - 1) / 2;
        const left = rest.slice(0, half);
        const right = rest.slice(half + 1);
        if (Number.isInteger(half) && strip(left, "a/") === strip(right, "b/")) {
          current.header = [strip(left, "a/"), strip(right, "b/")];
        }
      }
      i++;
      continue;
    }
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      if (!current || current.minus !== undefined || current.hunks.length > 0) {
        const problem = finish();
        if (problem) return { problem };
        current = { op: "modify", hunks: [], git: false };
      }
      const minus = headerPath(line.slice(4));
      const plus = headerPath((lines[i + 1] as string).slice(4));
      if (typeof minus !== "string") return minus;
      if (typeof plus !== "string") return plus;
      current.minus = minus === "/dev/null" ? minus : strip(minus, "a/");
      current.plus = plus === "/dev/null" ? plus : strip(plus, "b/");
      i += 2;
      continue;
    }
    if (line.startsWith("@@")) {
      if (!current) return { problem: "a hunk comes before any file" };
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) return { problem: `a broken hunk header: ${line.slice(0, 80)}` };
      const hunk: PatchHunk = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
        oldNoEol: false,
        newNoEol: false,
      };
      let olds = 0;
      let news = 0;
      i++;
      while (i < lines.length && (olds < hunk.oldLines || news < hunk.newLines)) {
        const body = lines[i] as string;
        const op = body === "" ? " " : body[0];
        if (op !== " " && op !== "-" && op !== "+") break;
        hunk.lines.push({ op, text: body.slice(1) });
        if (op !== "+") olds++;
        if (op !== "-") news++;
        i++;
        if (lines[i]?.startsWith("\\ ")) {
          if (op !== "+") hunk.oldNoEol = true;
          if (op !== "-") hunk.newNoEol = true;
          i++;
        }
      }
      if (olds !== hunk.oldLines || news !== hunk.newLines) {
        return {
          problem: `a hunk of ${current.newPath ?? current.plus ?? "the patch"} is cut short`,
        };
      }
      current.hunks.push(hunk);
      continue;
    }
    if (current?.git && current.hunks.length === 0 && current.minus === undefined) {
      const ext =
        /^(old mode|new mode|deleted file mode|new file mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|index) (.*)$/.exec(
          line,
        );
      if (ext) {
        const [, key, value = ""] = ext;
        if (key === "old mode" || key === "new mode") {
          return { problem: "the patch changes the mode of a file" };
        }
        if (key === "new file mode") {
          const bad = mode(value, "a new file");
          if (bad) return { problem: bad };
          if (value.trim() !== MODE_REGULAR)
            return { problem: "the patch makes an executable file" };
          current.op = "add";
        } else if (key === "deleted file mode") {
          const bad = mode(value, "a deleted file");
          if (bad) return { problem: bad };
          current.op = "delete";
        } else if (key === "index") {
          const m = /\s(\d{6})$/.exec(value);
          if (m) {
            const bad = mode(m[1] as string, "a file");
            if (bad) return { problem: bad };
          }
        } else if (key === "rename from" || key === "copy from") {
          const p = headerPath(value);
          if (typeof p !== "string") return p;
          current.op = key === "rename from" ? "rename" : "copy";
          current.oldPath = p;
        } else if (key === "rename to" || key === "copy to") {
          const p = headerPath(value);
          if (typeof p !== "string") return p;
          current.newPath = p;
        }
        i++;
        continue;
      }
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        return { problem: "the patch holds a binary change" };
      }
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      return { problem: "the patch holds a binary change" };
    }
    // Text around the files (a commit message, `git format-patch`'s mail) is not part of any file.
    i++;
  }
  const problem = finish();
  if (problem) return { problem };
  if (files.length === 0) return { problem: "the patch changes no file" };
  const touched = new Set<string>();
  for (const f of files) {
    for (const p of [f.oldPath, f.newPath]) {
      if (p === undefined) continue;
      if (touched.has(p) && f.op !== "copy") return { problem: `the patch changes ${p} twice` };
    }
    if (f.newPath !== undefined) touched.add(f.newPath);
    if (f.oldPath !== undefined && f.op !== "copy") touched.add(f.oldPath);
  }
  return { files };
}

/**
 * Apply the hunks of one file to its text (`undefined`: the file does not exist). Each hunk must find its old lines
 * exactly: at its place, else at the nearest place after the hunk before; no fuzz.
 */
export function applyHunks(
  original: string | undefined,
  hunks: readonly PatchHunk[],
): { text: string } | { problem: string } {
  const source = original ?? "";
  let lines = source === "" ? [] : source.split("\n");
  let eol = source === "" || source.endsWith("\n");
  if (source.endsWith("\n")) lines.pop();
  let offset = 0;
  let from = 0;
  for (const [n, hunk] of hunks.entries()) {
    const old = hunk.lines.filter((l) => l.op !== "+").map((l) => l.text);
    const next = hunk.lines.filter((l) => l.op !== "-").map((l) => l.text);
    const fits = (at: number) =>
      at >= from && at + old.length <= lines.length && old.every((t, k) => lines[at + k] === t);
    // A hunk of nothing old (a new file, an addition at the top) starts after its line number.
    const expected = old.length === 0 ? hunk.oldStart : hunk.oldStart - 1;
    let at = expected + offset;
    if (old.length > 0 && !fits(at)) {
      let found = -1;
      for (let d = 1; found < 0 && (at - d >= from || at + d <= lines.length - old.length); d++) {
        if (fits(at - d)) found = at - d;
        else if (fits(at + d)) found = at + d;
      }
      if (found < 0) return { problem: `hunk ${n + 1} does not match the file` };
      at = found;
    }
    if (at < 0 || at > lines.length) return { problem: `hunk ${n + 1} is outside the file` };
    const atEnd = at + old.length === lines.length;
    if (hunk.oldNoEol && (!atEnd || eol)) {
      return { problem: `hunk ${n + 1} expects the file to end without a newline` };
    }
    lines = [...lines.slice(0, at), ...next, ...lines.slice(at + old.length)];
    if (atEnd) eol = !hunk.newNoEol;
    offset = at - expected + next.length - old.length;
    from = at + next.length;
  }
  if (lines.length === 0) return { text: "" };
  return { text: `${lines.join("\n")}${eol ? "\n" : ""}` };
}

// ---------------------------------------------------------------------------------------------- what exec changed

/** One line of `git diff-tree -r -z --raw --no-renames` between the copy before and after the command. */
export interface TreeChange {
  status: "A" | "M" | "D" | "T";
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  path: string;
}

/** Parse the `-z` output of `git diff-tree -r --raw --no-renames`. */
export function parseRawDiff(out: string): { changes: TreeChange[] } | { problem: string } {
  const parts = out.split("\0");
  const changes: TreeChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i] as string;
    if (head === "") continue;
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/.exec(head);
    const path = parts[i + 1];
    if (!m || path === undefined || path === "") {
      return { problem: `git answered a change it was not asked for: ${head.slice(0, 80)}` };
    }
    changes.push({
      oldMode: m[1] as string,
      newMode: m[2] as string,
      oldSha: m[3] as string,
      newSha: m[4] as string,
      status: m[5] as TreeChange["status"],
      path,
    });
    i++;
  }
  return { changes };
}

export interface ExecChanges {
  /** What is carried back to the run's working copy: each path under `write`. */
  carry: { path: string; op: "write" | "delete"; sha?: string }[];
  /** Why nothing is carried: one line per change that may not be. Empty when all may. */
  refused: string[];
}

/**
 * Sort the changes a command left in the copy: a change is carried back only when its path is under `write`, it
 * makes no symbolic link or submodule and keeps the mode of the file. One refused change refuses them all.
 */
export function classifyExecChanges(
  changes: readonly TreeChange[],
  mayWrite: (path: string) => PermissionDecision,
): ExecChanges {
  const carry: ExecChanges["carry"] = [];
  const refused: string[] = [];
  for (const c of changes) {
    const shown = JSON.stringify(c.path);
    const where = runPath(c.path);
    if ("problem" in where) {
      refused.push(`${shown}: ${where.problem}`);
      continue;
    }
    if (c.status !== "D" && c.newMode === "120000") {
      refused.push(`${shown}: the command made a symbolic link`);
      continue;
    }
    if (c.newMode === "160000" || c.oldMode === "160000") {
      refused.push(`${shown}: the command changed a submodule`);
      continue;
    }
    if (c.status === "T" || (c.status === "M" && c.oldMode !== c.newMode)) {
      refused.push(`${shown}: the command changed the mode of the file`);
      continue;
    }
    if (c.status === "A" && c.newMode !== MODE_REGULAR) {
      refused.push(`${shown}: the command made an executable file`);
      continue;
    }
    if (c.status === "D" && c.oldMode === "120000") {
      refused.push(`${shown}: the command removed a symbolic link`);
      continue;
    }
    const decision = mayWrite(where.path);
    if (!decision.allowed) {
      refused.push(decision.reason);
      continue;
    }
    carry.push(
      c.status === "D"
        ? { path: where.path, op: "delete" }
        : { path: where.path, op: "write", sha: c.newSha },
    );
  }
  return refused.length > 0 ? { carry: [], refused } : { carry, refused };
}

// ---------------------------------------------------------------------------------------------- the wire

/**
 * The line a `diff` begins with when files were left out of it (the files `read` does not reach): a reader of a
 * unified diff skips it as a preamble.
 */
export const HIDDEN_PREFIX = "# kodel: hidden by permissions.read: ";

/** The text `ctx.run.diff()` returns: the diff, after a line that names the hidden files when there are any. */
export const diffWithHidden = (diff: string, hidden: readonly string[]): string =>
  hidden.length === 0 ? diff : `${HIDDEN_PREFIX}${hidden.join(", ")}\n${diff}`;

/** The positional arguments of each `ctx.run` method, before its options (the last argument, an object). */
const POSITIONAL: Record<RunMethod, readonly string[]> = {
  "host.run.read": ["path"],
  "host.run.files": ["glob"],
  "host.run.diff": [],
  "host.run.head": [],
  "host.run.write": ["path", "text"],
  "host.run.apply": ["patch"],
  "host.run.exec": ["command"],
  "host.run.push": [],
  "host.run.fetchBase": [],
};

/** The options of each method a plugin may pass besides `signal` (which stays in the process) and `repo`. */
const OPTIONS: Record<RunMethod, readonly string[]> = {
  "host.run.read": [],
  "host.run.files": ["ignored"],
  "host.run.diff": [],
  "host.run.head": [],
  "host.run.write": [],
  "host.run.apply": [],
  "host.run.exec": ["timeout_s"],
  "host.run.push": [],
  "host.run.fetchBase": [],
};

/**
 * The parameters of a call from the arguments the plugin gave its `ctx.run` method, as the host script sends them
 * (`{ args: [...] }`): `read(path, opts?)` is `{ path, repo? }`. They are then checked by `parseRunParams`.
 */
export function runParamsFromArgs(
  method: RunMethod,
  args: unknown,
): { params: Record<string, unknown> } | { problem: string } {
  if (!Array.isArray(args)) return { problem: `${method}: the arguments are not a list` };
  const names = POSITIONAL[method];
  if (args.length > names.length + 1) {
    return { problem: `${method}: takes ${names.length} arguments and an options object` };
  }
  const params: Record<string, unknown> = {};
  names.forEach((name, i) => {
    if (args[i] !== undefined) params[name] = args[i];
  });
  const opts = args[names.length];
  if (opts !== undefined && opts !== null) {
    if (typeof opts !== "object" || Array.isArray(opts)) {
      return { problem: `${method}: the last argument is an options object` };
    }
    for (const [key, value] of Object.entries(opts as Record<string, unknown>)) {
      if (key === "signal") continue;
      if (key !== "repo" && !OPTIONS[method].includes(key)) {
        return { problem: `${method}: "${key}" is not an option of this method` };
      }
      if (value !== undefined) params[key] = value;
    }
  }
  return { params };
}
