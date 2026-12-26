/**
 * `kodel plugin catalog build` (TASK-Y5R7): the index of the plugin catalog, from the catalog repository's
 * `plugins/<id>.yaml` files. Its CI runs it: `--check` on a pull request, a full build on `main`. It fetches and reads
 * the plugins as data and runs none of their code, trusts nothing and installs nothing, so it is the agent's as much
 * as the person's.
 */
import { resolve } from "node:path";
import { buildCatalog, readPreviousIndex, writeCatalog } from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { Command } from "commander";
import type { PluginContext } from "./plugin-commands";

export function registerCatalogCommands(plugin: Command, ctx: PluginContext): void {
  const here = (p: string) => resolve(ctx.cwd ?? process.cwd(), p);
  const catalog = plugin
    .command("catalog")
    .description("The plugin catalog: build its index from the catalog repository");

  catalog
    .command("build <dir>")
    .description(
      "Read every plugins/<id>.yaml of <dir>, fetch each version at its commit, check it as a node would and write index.json and its files to --out",
    )
    .option(
      "--out <dir>",
      "where to write index.json and a/ (an earlier index there keeps its dates)",
    )
    .option("--check", "only check: every plugin would install and has what the catalog shows")
    .action(async (dir: string, opts: { out?: string; check?: boolean }) => {
      if (opts.out === undefined && !opts.check) ctx.fail("give --out <dir>, or --check");
      const out = opts.out === undefined ? undefined : here(opts.out);
      try {
        const previous = out === undefined ? undefined : await readPreviousIndex(out);
        const build = await buildCatalog({
          dir: here(dir),
          ...(previous === undefined ? {} : { previous }),
          ...(ctx.now === undefined ? {} : { now: ctx.now() }),
        });
        const versions = build.index.plugins.reduce((n, p) => n + p.versions.length, 0);
        const summary = `${build.index.plugins.length} plugin(s), ${versions} version(s), ${build.assets.size} file(s)`;
        if (opts.check || out === undefined) {
          ctx.out(`the catalog is valid: ${summary}\n`);
          return;
        }
        await writeCatalog(build, out);
        ctx.out(`wrote ${out}/index.json: ${summary}\n`);
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
    });
}
