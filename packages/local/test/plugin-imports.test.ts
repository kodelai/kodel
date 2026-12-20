import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashTree, importsLeavingTree } from "../src/plugins/tree";

async function scan(code: string, api?: number): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "kodel-plugin-imports-"));
  await writeFile(join(root, "plugin.mjs"), code);
  return importsLeavingTree(root, await hashTree(root), api === undefined ? {} : { api });
}

describe("the imports a plugin's code leaves its folder by", () => {
  test("e1_a_string_ending_in_from_is_not_read_as_an_import", async () => {
    // A bundled message that ends in "from" and a quote on a later line are not one specifier.
    const code = [
      'throw fail("the run is no longer on the version this change was made from");',
      'if (x.includes("y")) {}',
      "",
    ].join("\n");
    expect(await scan(code)).toEqual([]);
  });

  test("e1_a_real_package_import_is_still_found", async () => {
    expect(await scan('import { a } from "left-pad";\n')).toEqual([
      "plugin.mjs: left-pad is a package; bundle it into the plugin",
    ]);
  });

  test("papi3_the_plugin_api_is_the_one_package_a_plugin_of_api_2_imports", async () => {
    const code = 'import { PluginError } from "@kodel-ai/plugin-api";\nimport x from "left-pad";\n';
    expect(await scan(code, 2)).toEqual([
      "plugin.mjs: left-pad is a package; bundle it into the plugin",
    ]);
    expect(await scan(code, 1)).toEqual([
      "plugin.mjs: @kodel-ai/plugin-api is a package; bundle it into the plugin",
      "plugin.mjs: left-pad is a package; bundle it into the plugin",
    ]);
  });
});
