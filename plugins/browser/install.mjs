// The installer of the browser plugin's sidecar (`sidecar.install.command`): `kodel plugin sidecar install browser`
// runs it in the node's sandbox, with the folder to fill as its working folder (KODEL_INSTALL_DIR) and a copy of the
// plugin's files (KODEL_PLUGIN_DIR). It installs the packages the lock file pins (npm checks each one's integrity), with
// no install script of any package, then the headless Chromium of that Playwright. Kodel checks what it left against
// `sidecar.install.outputs` before the sidecar may run.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = process.env.KODEL_INSTALL_DIR;
const plugin = process.env.KODEL_PLUGIN_DIR;
if (!dir || !plugin) {
  console.error(
    "install.mjs: run by kodel plugin sidecar install, which sets KODEL_INSTALL_DIR and KODEL_PLUGIN_DIR",
  );
  process.exit(2);
}
for (const file of ["package.json", "package-lock.json"])
  copyFileSync(join(plugin, file), join(dir, file));

// npm of the Node that runs this script: the one kodel runs plugins with.
const prefix = dirname(dirname(process.execPath));
const npm = [
  join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
].find(existsSync);
if (npm === undefined) {
  console.error(`install.mjs: no npm beside ${process.execPath}`);
  process.exit(2);
}
const env = {
  ...process.env,
  npm_config_cache: join(dir, ".npm-cache"),
  npm_config_update_notifier: "false",
};
execFileSync(
  process.execPath,
  [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev"],
  {
    cwd: dir,
    env,
    stdio: "inherit",
  },
);
execFileSync(
  process.execPath,
  [join(dir, "node_modules", "playwright-core", "cli.js"), "install", "--only-shell", "chromium"],
  { cwd: dir, env: { ...env, PLAYWRIGHT_BROWSERS_PATH: join(dir, "browsers") }, stdio: "inherit" },
);
// The download cache is not part of the install.
rmSync(join(dir, ".npm-cache"), { recursive: true, force: true });
