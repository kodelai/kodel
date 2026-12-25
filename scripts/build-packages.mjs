// Builds the libraries a host of `/v1` installs from npm (Kodel Server: `docs/packages.md`) as npm would ship them,
// each into packages/<name>/dist/package: `@kodel-ai/run-feed`, `@kodel-ai/pipeline-core`, `@kodel-ai/node-client` and
// `@kodel-ai/ui`. It publishes nothing: `npm publish packages/<name>/dist/package` is the person's.
//
// The JavaScript of each subpath is built by Bun (ESM, split into shared chunks so a class has one identity across the
// subpaths of a package; the agent docs and the price table inlined, other packages left as imports), the types by tsc
// next to it. A package's own `package.json` keeps pointing at `src` for the workspace; the one in dist/package points
// at the built files. `node scripts/check-packages.mjs` packs them and installs them into a scratch project.
//
//   node scripts/build-packages.mjs [run-feed|pipeline-core|node-client|ui ...]
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * The published packages in the order they build (each one's types read those of the ones before it). `skip`: the
 * subpaths of the workspace's exports that are not published (`./web` is the page a node serves, which renders itself
 * into `#app` of that page); `browser`: what the code is built for.
 */
export const PACKAGES = [
  { name: "run-feed", lib: ["ES2023", "DOM"] },
  { name: "pipeline-core", lib: ["ES2023", "DOM"] },
  { name: "node-client", lib: ["ES2023", "DOM", "DOM.Iterable"] },
  {
    name: "ui",
    lib: ["ES2023", "DOM", "DOM.Iterable"],
    browser: true,
    skip: ["./web", "./app.css"],
    css: { from: "src/app.css", as: "styles.css" },
  },
];

/** Every package that is published carries the CLI's version: they are released together. */
function version() {
  const cli = readJson(join(root, "packages", "cli", "package.json")).version;
  for (const name of [...PACKAGES.map((p) => p.name), "plugin-api"]) {
    const v = readJson(join(root, "packages", name, "package.json")).version;
    if (v !== cli) fail(`@kodel-ai/${name} is at ${v}, the CLI at ${cli}: the versions must match`);
  }
  return cli;
}

function fail(message) {
  console.error(`build-packages: ${message}`);
  process.exit(1);
}

function run(cmd, args, cwd = root) {
  // In production mode Bun builds JSX for `preact/jsx-runtime`, not the dev runtime.
  const env = { ...process.env, NODE_ENV: "production" };
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env });
  if (r.status !== 0) fail(`${cmd} ${args.slice(0, 2).join(" ")} failed`);
}

/** `./mcp` → `mcp`, `.` → `index`: where a subpath's built file lies, from the file its source export names. */
function entriesOf(pkgDir, pkg, skip) {
  const entries = [];
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (skip.includes(subpath)) continue;
    if (typeof target !== "string" || !/\.tsx?$/.test(target))
      fail(`${pkg.name} ${subpath}: ${target}`);
    const src = resolve(pkgDir, target);
    const out = relative(join(pkgDir, "src"), src).replace(/\.tsx?$/, "");
    entries.push({ subpath, src, out });
  }
  return entries;
}

/** The `paths` that send an import of an already built package to its types in dist/package. */
function pathsOfBuilt(names) {
  const paths = {};
  for (const name of names) {
    const out = join(root, "packages", name, "dist", "package");
    const built = readJson(join(out, "package.json"));
    for (const [subpath, target] of Object.entries(built.exports)) {
      if (typeof target === "string") continue;
      paths[`@kodel-ai/${name}${subpath.slice(1)}`] = [join(out, target.types)];
    }
  }
  return paths;
}

/**
 * tsc keeps the workspace's extensionless relative imports (`./pipeline`); Node's ESM resolution and a consumer's
 * `moduleResolution: node16|nodenext` need the file: `./pipeline.js`, or `./serve/index.js` for a folder.
 */
function fixSpecifiers(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      fixSpecifiers(path);
      continue;
    }
    if (!name.endsWith(".d.ts")) continue;
    const text = readFileSync(path, "utf8");
    const fixed = text.replace(
      /((?:from|import)\s*\(?\s*)(["'])(\.{1,2}(?:\/[^"']*)?)\2/g,
      (whole, lead, quote, spec) => {
        if (/\.(js|json)$/.test(spec)) return whole;
        const base = resolve(dirname(path), spec);
        if (existsSync(`${base}.d.ts`)) return `${lead}${quote}${spec}.js${quote}`;
        if (existsSync(join(base, "index.d.ts")))
          return `${lead}${quote}${spec.replace(/\/$/, "")}/index.js${quote}`;
        fail(`${relative(root, path)}: cannot resolve ${spec}`);
        return whole;
      },
    );
    // A module, not a string that ends in `.md` (`SKILL_FILE = "SKILL.md"`): `from "x.md"`, `import("x.md")`.
    if (/(?:\bfrom\s*|\bimport\s*\(?\s*)["'][^"']*\.md["']/.test(fixed))
      fail(`${relative(root, path)} names a .md module`);
    if (fixed !== text) writeFileSync(path, fixed);
  }
}

function build(spec, v, built) {
  const pkgDir = join(root, "packages", spec.name);
  const pkg = readJson(join(pkgDir, "package.json"));
  const out = join(pkgDir, "dist", "package");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const entries = entriesOf(pkgDir, pkg, spec.skip ?? []);

  run("bun", [
    "build",
    ...entries.map((e) => e.src),
    "--root",
    join(pkgDir, "src"),
    "--outdir",
    out,
    "--target",
    spec.browser ? "browser" : "node",
    "--format",
    "esm",
    "--splitting",
    "--packages",
    "external",
    "--chunk-naming",
    "chunks/[name]-[hash].[ext]",
  ]);

  const tmp = mkdtempSync(join(tmpdir(), `kodel-${spec.name}-dts-`));
  try {
    const ambient = join(root, "packages", "pipeline-core", "src", "md.d.ts");
    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          lib: spec.lib,
          module: "ESNext",
          moduleResolution: "Bundler",
          resolveJsonModule: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: out,
          rootDir: join(pkgDir, "src"),
          strict: true,
          noUncheckedIndexedAccess: true,
          verbatimModuleSyntax: true,
          isolatedModules: true,
          skipLibCheck: true,
          types: [],
          typeRoots: [join(root, "node_modules", "@types")],
          ...(spec.browser ? { jsx: "react-jsx", jsxImportSource: "preact" } : {}),
          paths: pathsOfBuilt(built),
        },
        files: [...entries.map((e) => e.src), ...(spec.name === "pipeline-core" ? [ambient] : [])],
      }),
    );
    run("npx", ["tsc", "-p", join(tmp, "tsconfig.json")]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  fixSpecifiers(out);

  const exportsMap = {};
  const typesVersions = {};
  for (const e of entries) {
    const js = `./${e.out}.js`;
    const dts = `./${e.out}.d.ts`;
    for (const f of [js, dts])
      if (!existsSync(join(out, f))) fail(`${pkg.name} ${e.subpath}: ${f} was not built`);
    exportsMap[e.subpath] = { types: dts, default: js };
    if (e.subpath !== ".") typesVersions[e.subpath.slice(2)] = [dts];
  }
  if (spec.css) {
    cpSync(join(pkgDir, spec.css.from), join(out, spec.css.as));
    exportsMap[`./${spec.css.as}`] = `./${spec.css.as}`;
  }
  exportsMap["./package.json"] = "./package.json";

  const pinned = (deps) =>
    deps === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(deps).map(([k, val]) => [k, val.startsWith("workspace:") ? v : val]),
        );
  writeFileSync(
    join(out, "package.json"),
    `${JSON.stringify(
      {
        name: pkg.name,
        version: v,
        description: pkg.description,
        license: pkg.license,
        repository: pkg.repository,
        type: "module",
        engines: { node: ">=22.12" },
        sideEffects: spec.css ? ["*.css"] : false,
        main: "./index.js",
        types: "./index.d.ts",
        exports: exportsMap,
        // A consumer on `moduleResolution: node10` (a CommonJS NestJS server) does not read `exports`.
        typesVersions: Object.keys(typesVersions).length > 0 ? { "*": typesVersions } : undefined,
        files: ["**/*.js", "**/*.d.ts", ...(spec.css ? [spec.css.as] : []), "README.md", "LICENSE"],
        dependencies: pinned(pkg.dependencies),
        peerDependencies: pkg.peerDependencies,
        peerDependenciesMeta: pkg.peerDependenciesMeta,
        publishConfig: { access: "public" },
      },
      null,
      2,
    )}\n`,
  );
  cpSync(join(pkgDir, "README.md"), join(out, "README.md"));
  cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
  console.log(`${pkg.name} ${v} built in ${relative(root, out)} (not published)`);
}

const asked = process.argv.slice(2);
for (const name of asked)
  if (!PACKAGES.some((p) => p.name === name)) fail(`no published package ${name}`);
const v = version();
const built = [];
for (const spec of PACKAGES) {
  // A package's types read those of the packages before it, so those are built first whatever was asked.
  const needed =
    asked.length === 0 ||
    PACKAGES.slice(PACKAGES.indexOf(spec)).some((p) => asked.includes(p.name));
  if (needed) build(spec, v, built);
  built.push(spec.name);
}
