/**
 * The folders under a node's state base that name one project each (`projects/<id>`, `checkouts/<key>`, and the same
 * under `trust/`), read the way the migration of the plugins writes them (TASK-Y5R7). A base can hold links there: an
 * older id of a project linked to its folder, say. One folder is listed once, by its real path, so its settings are
 * moved and locked once; the folder itself wins over a link to it. A link that leads out of the base, or nowhere, is
 * left out: nothing outside the base is written through it.
 */
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { realPath } from "../real-path";

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/**
 * The entries of `<base>/<parent>/<kind>` for each kind, as `<kind>/<name>` (sorted), one per real path, none outside
 * the base. `keep` filters the names before anything is read.
 */
export async function baseFolders(
  base: string,
  parent: string[],
  kinds: readonly string[],
  keep: (folder: string) => boolean = () => true,
): Promise<string[]> {
  const root = await realPath(base).catch(() => base);
  const found: { folder: string; real: string; link: boolean }[] = [];
  for (const kind of kinds) {
    let names: string[];
    try {
      names = await readdir(join(base, ...parent, kind));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const folder = `${kind}/${name}`;
      if (!keep(folder)) continue;
      const path = join(base, ...parent, kind, name);
      const info = await lstat(path).catch(() => undefined);
      const real = await realPath(path).catch(() => undefined);
      if (info === undefined || real === undefined || !inside(root, real)) continue;
      found.push({ folder, real, link: info.isSymbolicLink() });
    }
  }
  const chosen = new Map<string, (typeof found)[number]>();
  for (const f of found) {
    const had = chosen.get(f.real);
    if (had === undefined || (had.link && !f.link)) chosen.set(f.real, f);
  }
  return found.filter((f) => chosen.get(f.real) === f).map((f) => f.folder);
}
