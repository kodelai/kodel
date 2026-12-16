// Builds `@kodel-ai/plugin-api` as npm would ship it, into packages/plugin-api/dist/package, and checks that a plugin
// written against it type-checks there. It publishes nothing: `npm publish packages/plugin-api/dist/package` is the
// person's. The JavaScript is bundled (with the pure code of `@kodel-ai/pipeline-core` it uses), the types are one file
// of ambient modules made by tsc, so the package has no dependency at all.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "packages", "plugin-api");
const out = join(pkgDir, "dist", "package");
const src = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const run = (cmd, args, cwd = root) => {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

run("bun", [
  "build",
  join(pkgDir, "src", "index.ts"),
  join(pkgDir, "src", "testing.ts"),
  "--target",
  "node",
  "--format",
  "esm",
  "--splitting",
  "--outdir",
  out,
]);

const tmp = mkdtempSync(join(tmpdir(), "kodel-plugin-api-dts-"));
try {
  const types = join(out, "types.d.ts");
  writeFileSync(
    join(tmp, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM"],
        module: "amd",
        moduleResolution: "node10",
        declaration: true,
        emitDeclarationOnly: true,
        outFile: types,
        strict: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [join(root, "node_modules", "@types")],
        baseUrl: root,
        rootDir: join(root, "packages"),
        paths: {
          // Only the task types are read from the main entry: they live in tasks.ts.
          "@kodel-ai/pipeline-core": ["packages/pipeline-core/src/tasks.ts"],
          "@kodel-ai/pipeline-core/plugins/author": [
            "packages/pipeline-core/src/plugins/author-index.ts",
          ],
        },
      },
      files: [join(pkgDir, "src", "index.ts"), join(pkgDir, "src", "testing.ts")],
    }),
  );
  run("npx", ["tsc", "-p", join(tmp, "tsconfig.json")]);
  writeFileSync(
    join(out, "index.d.ts"),
    '/// <reference path="./types.d.ts" />\nexport * from "plugin-api/src/index";\n',
  );
  writeFileSync(
    join(out, "testing.d.ts"),
    '/// <reference path="./types.d.ts" />\nexport * from "plugin-api/src/testing";\n',
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: src.name,
      version: src.version,
      description: src.description,
      license: src.license,
      repository: src.repository,
      type: "module",
      engines: { node: ">=22.18" },
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./testing": { types: "./testing.d.ts", default: "./testing.js" },
      },
      types: "./index.d.ts",
      publishConfig: { access: "public" },
    },
    null,
    2,
  )}\n`,
);
cpSync(join(pkgDir, "README.md"), join(out, "README.md"));
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));

// A plugin written against the package as npm ships it: its types and its tests resolve with nothing else.
const consumer = mkdtempSync(join(tmpdir(), "kodel-plugin-api-consumer-"));
try {
  const fixture = join(pkgDir, "test", "fixture-weather");
  for (const f of ["kodel-plugin.json", "kodel-plugin.d.ts", "plugin.ts"])
    cpSync(join(fixture, f), join(consumer, f));
  writeFileSync(join(consumer, "package.json"), '{ "type": "module" }\n');
  mkdirSync(join(consumer, "node_modules", "@kodel-ai"), { recursive: true });
  cpSync(out, join(consumer, "node_modules", "@kodel-ai", "plugin-api"), { recursive: true });
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        resolveJsonModule: true,
        skipLibCheck: false,
        types: ["node"],
        typeRoots: [join(root, "node_modules", "@types")],
      },
      include: ["*.ts"],
    }),
  );
  execFileSync("npx", ["tsc", "-p", join(consumer, "tsconfig.json")], {
    cwd: root,
    stdio: "inherit",
  });
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
console.log(`@kodel-ai/plugin-api ${src.version} built in ${out} (not published)`);
