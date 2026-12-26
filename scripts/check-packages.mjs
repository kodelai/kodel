// Holds the published libraries (`docs/packages.md`) to what a host installs from npm: builds them
// (scripts/build-packages.mjs), packs each with `npm pack`, installs the tarballs into a scratch Node project with
// zod 4 and the other peers from the registry, and there
//  - imports every public entry under plain Node, as ESM and with `require` (a CommonJS server: Node's require(esm)),
//  - parses with zod 4 installed and runs the MCP tools of the core on the SDK the project installed,
//  - type-checks a file that imports every entry with three consumers' settings (NodeNext ESM; CommonJS with
//    `node10` resolution, as a NestJS server; a bundler with ES2022 and the DOM, as a web app), library types included,
//  - mounts the run screen of `@kodel-ai/ui` in a DOM (happy-dom) against a fake `/v1` and waits for its gate.
// It publishes nothing. It needs the network to the npm registry.
//
//   node scripts/check-packages.mjs [--no-build] [--keep]
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const here = join(root, "scripts", "check-packages");
const args = process.argv.slice(2);
const NAMES = ["run-feed", "pipeline-core", "node-client", "ui"];

/** The peers a host brings, at the versions Kodel Server uses where it has them, and a DOM for the mount. */
const PEERS = {
  zod: "^4.0.0",
  preact: "^10.0.0",
  "@modelcontextprotocol/sdk": "^1.31.0",
  "@types/node": "^22.0.0",
  "@happy-dom/global-registrator": "^20.0.0",
};

function step(title) {
  console.log(`\n== ${title}`);
}

function run(cmd, argv, cwd) {
  const r = spawnSync(cmd, argv, { cwd, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`check-packages: ${cmd} ${argv.join(" ")} failed in ${cwd}`);
    process.exit(1);
  }
}

if (!args.includes("--no-build")) {
  step("build");
  run("node", [join(root, "scripts", "build-packages.mjs")], root);
}

const scratch = mkdtempSync(join(tmpdir(), "kodel-packages-"));
try {
  step(`pack into ${scratch}`);
  const tarballs = {};
  for (const name of NAMES) {
    const out = execFileSync(
      "npm",
      [
        "pack",
        join(root, "packages", name, "dist", "package"),
        "--pack-destination",
        scratch,
        "--json",
      ],
      { cwd: scratch, encoding: "utf8" },
    );
    const [packed] = JSON.parse(out);
    tarballs[`@kodel-ai/${name}`] = `file:./${packed.filename}`;
    console.log(`${packed.name}@${packed.version}: ${packed.filename}, ${packed.entryCount} files`);
    for (const f of packed.files)
      if (/(^|\/)(src|test)\//.test(f.path) || f.path.endsWith(".ts.map"))
        throw new Error(`${packed.name} ships ${f.path}`);
  }

  step("install with zod 4");
  const project = join(scratch, "consumer");
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify(
      {
        name: "kodel-packages-consumer",
        private: true,
        // A host pins the four to one version; npm resolves their dependencies on each other to these files.
        dependencies: { ...tarballs, ...PEERS },
        overrides: tarballs,
      },
      null,
      2,
    )}\n`,
  );
  for (const f of readdirSync(scratch))
    if (f.endsWith(".tgz")) cpSync(join(scratch, f), join(project, f));
  run(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"],
    project,
  );
  for (const f of readdirSync(here)) cpSync(join(here, f), join(project, f));
  cpSync(join(root, "examples", "pipelines", "feature.yaml"), join(project, "feature.yaml"));
  writeFileSync(join(project, "entries.json"), `${JSON.stringify(entriesOf(project))}\n`);

  step("import every entry under Node (ESM)");
  run("node", ["imports.mjs"], project);
  step("require every entry (CommonJS)");
  run("node", ["requires.cjs"], project);

  step("types, three consumers");
  writeTypesFile(project);
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  for (const config of [
    "tsconfig.nodenext.json",
    "tsconfig.node10.json",
    "tsconfig.bundler.json",
  ]) {
    console.log(config);
    run("node", [tsc, "-p", config], project);
  }

  step("mount the run screen against a fake /v1");
  run("node", ["mount.mjs"], project);
  console.log("\ncheck-packages: ok");
} finally {
  if (args.includes("--keep")) console.log(`kept ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}

/** Every subpath each installed package exports, as a host would import it. */
function entriesOf(project) {
  const entries = [];
  for (const name of NAMES) {
    const pkg = JSON.parse(
      readFileSync(join(project, "node_modules", "@kodel-ai", name, "package.json"), "utf8"),
    );
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target === "string") continue; // the stylesheet, the manifest
      entries.push(`${pkg.name}${subpath.slice(1)}`);
    }
  }
  return entries;
}

/** One file that imports every entry: each consumer's tsc reads all their types. */
function writeTypesFile(project) {
  const entries = JSON.parse(readFileSync(join(project, "entries.json"), "utf8"));
  const lines = entries.map((e, i) => `import * as m${i} from "${e}";`);
  lines.push(`export const all = [${entries.map((_, i) => `m${i}`).join(", ")}];`);
  writeFileSync(join(project, "all-entries.ts"), `${lines.join("\n")}\n`);
}
