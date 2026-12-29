/**
 * The folders of the programs a sandboxed process runs (TASK-M4CA): the `PATH` of the node holds folders in the
 * person's home (`~/.local/bin`, `~/.bun/bin`, an nvm node), which `disk` closes with the home. They are opened
 * read-only, and so is what their links point to (claude's `~/.local/bin/claude` is a link into
 * `~/.local/share/claude/versions`), so the engine and the toolchains still start. Only program folders are opened:
 * `~/.local` as a whole holds the sign-in of other programs.
 */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { assertSafePath, isSameOrInside, LINUX_SYSTEM_READ_PATHS } from "./policy";

/** A folder the sandbox would not show without opening it. */
const hiddenOn = (platform: "darwin" | "linux", home: string, dir: string): boolean =>
  platform === "linux"
    ? !LINUX_SYSTEM_READ_PATHS.some((root) => isSameOrInside(root, dir))
    : isSameOrInside(home, dir);

/** The root of an npm package a path is in (`…/node_modules/<pkg>` or `…/node_modules/@scope/<pkg>`). */
export function packageRootOf(path: string): string | undefined {
  const parts = path.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return undefined;
  const scoped = parts[at + 1]?.startsWith("@") === true;
  const end = at + (scoped ? 3 : 2);
  if (end > parts.length) return undefined;
  return parts.slice(0, end).join(sep) || undefined;
}

const realOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/**
 * The folders to open for the programs on `PATH`: each hidden folder of `PATH`, the folder (or package root) of
 * every link in it that points elsewhere, and the `lib/node_modules` beside a node's `bin` (npm, npx).
 */
export function programFolders(input: {
  pathEnv: string | undefined;
  home: string;
  platform: "darwin" | "linux";
}): string[] {
  const out = new Set<string>();
  const home = realOrUndefined(input.home) ?? input.home;
  for (const raw of (input.pathEnv ?? "").split(delimiter)) {
    if (raw === "" || !isAbsolute(raw)) continue;
    const dir = realOrUndefined(raw);
    if (dir === undefined || dir === home || !hiddenOn(input.platform, home, dir)) continue;
    out.add(dir);
    if (basename(dir) === "bin") {
      const modules = join(dirname(dir), "lib", "node_modules");
      if (existsSync(modules)) out.add(modules);
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.slice(0, 2_000)) {
      const entry = join(dir, name);
      try {
        if (!lstatSync(entry).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const target = realOrUndefined(entry);
      if (target === undefined || !hiddenOn(input.platform, home, target)) continue;
      out.add(packageRootOf(target) ?? dirname(target));
    }
  }
  // Never the home folder itself or a folder holding it.
  return [...out].filter((dir) => !isSameOrInside(dir, home));
}

/** A name a profile cannot hold is left out: one odd file beside the programs must not refuse every start. */
const isSafePath = (path: string): boolean => {
  try {
    assertSafePath(path, "program link");
    return true;
  } catch {
    return false;
  }
};

/** The most links followed on the way to one path, as the system's own limit. */
const MAX_LINKS = 32;

/** Every link on the way to `path`, each named by its real folder, as the system meets them when it resolves it. */
function linksOnTheWay(path: string): string[] {
  const out: string[] = [];
  let at: string = sep;
  let rest = path.split(sep).filter((part) => part !== "");
  while (rest.length > 0) {
    const [part, ...after] = rest as [string, ...string[]];
    const next = join(at, part);
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        rest = after;
        continue;
      }
      target = readlinkSync(next);
    } catch {
      return out;
    }
    out.push(next);
    if (out.length >= MAX_LINKS) return out;
    rest = [
      ...resolve(at, target)
        .split(sep)
        .filter((p) => p !== ""),
      ...after,
    ];
    at = sep;
  }
  return out;
}

/**
 * The hidden links on the way to the folders of `PATH` and to the programs in them (`~/.sdkman/candidates/java/current`
 * in `…/current/bin`). Seatbelt refuses to pass a closed link with EPERM, and Node's search for a program stops at the
 * first folder that answers so: `npm test` then never finds `sh` in `/bin` (G-02). Only the link itself is opened, to be
 * passed; where it leads stays as closed as it was.
 */
export function programLinks(input: { pathEnv: string | undefined; home: string }): string[] {
  const home = realOrUndefined(input.home) ?? input.home;
  const out = new Set<string>();
  const add = (path: string) => {
    for (const link of linksOnTheWay(path)) {
      if (isSameOrInside(home, link) && isSafePath(link)) out.add(link);
    }
  };
  for (const dir of (input.pathEnv ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    add(dir);
    const real = realOrUndefined(dir);
    if (real === undefined || !isSameOrInside(home, real)) continue;
    let names: string[] = [];
    try {
      names = readdirSync(real);
    } catch {
      continue;
    }
    for (const name of names.slice(0, 2_000)) {
      const entry = join(real, name);
      try {
        if (lstatSync(entry).isSymbolicLink()) add(entry);
      } catch {
        // gone meanwhile
      }
    }
  }
  return [...out];
}

/**
 * Where a program a start names is: an absolute path as it is, a bare name looked up in `pathEnv` (the first executable
 * file there), else undefined.
 */
export function resolveProgram(program: string, pathEnv: string | undefined): string | undefined {
  if (isAbsolute(program)) return program;
  if (program === "" || program.includes("/") || program.includes(sep)) return undefined;
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, program);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * The global packages of a Node (`<prefix>/lib/node_modules`: npm, npx), as `programFolders` opens them for a Node of
 * `PATH`. Never the whole prefix: a Node installed with `--prefix ~/.local` has `~/.local` as its prefix, whose `share`
 * holds the sign-ins of other programs, and any prefix may keep an npm token in `etc/npmrc`.
 */
function nodeModulesOf(real: string): string | undefined {
  const bin = dirname(real);
  if (basename(bin) !== "bin" || !/^node(\.exe)?$/.test(basename(real))) return undefined;
  const modules = join(dirname(bin), "lib", "node_modules");
  return existsSync(modules) ? modules : undefined;
}

/**
 * What to open for the programs the person configured (`SandboxSpawn.programs`) that the sandbox would hide: the real
 * file of each, and for a Node its global packages. A shim or a launcher script (asdf, Volta, mise) opens only itself,
 * and what it starts stays hidden: the start then fails and says so. A folder that is or holds the home folder is never
 * opened.
 */
export function configuredProgramPaths(
  programs: readonly string[],
  input: { home: string; platform: "darwin" | "linux" },
): string[] {
  const home = realOrUndefined(input.home) ?? input.home;
  const out = new Set<string>();
  for (const program of programs) {
    if (!isAbsolute(program)) continue;
    const real = realOrUndefined(program);
    if (real === undefined || !hiddenOn(input.platform, home, real)) continue;
    try {
      if (!statSync(real).isFile()) continue;
    } catch {
      continue;
    }
    out.add(real);
    const modules = nodeModulesOf(real);
    if (modules !== undefined && !isSameOrInside(modules, home)) out.add(modules);
  }
  return [...out];
}
