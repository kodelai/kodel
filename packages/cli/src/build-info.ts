import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildInfo } from "@kodel-ai/local";
import pkg from "../package.json" with { type: "json" };

/** Replaced by `scripts/build-cli.mjs` with the commit the artifact is built from. */
declare const __KODEL_COMMIT__: string | undefined;

export const BUILD_COMMIT: string = typeof __KODEL_COMMIT__ === "string" ? __KODEL_COMMIT__ : "dev";

/** Set by the release builds alone (`KODEL_RELEASE=1`); a build on someone's machine is no release. */
declare const __KODEL_RELEASE__: boolean | undefined;

/** Whether this is a published release: only one sends usage data (`docs/telemetry.md`). */
export const IS_RELEASE: boolean =
  typeof __KODEL_RELEASE__ === "boolean" ? __KODEL_RELEASE__ : false;

/** The program that serves the runs: what `run_started.engine` records. */
export const BUILD: BuildInfo = { version: pkg.version, commit: BUILD_COMMIT };

/**
 * The commit of the source a program run from source was loaded from, read when this module loads (a checkout
 * that moves later does not change what this process runs). Only a run from source asks git; a built artifact
 * carries its commit.
 */
function sourceCommit(): string | undefined {
  try {
    const answer = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const commit = answer.status === 0 ? answer.stdout.trim() : "";
    return /^[0-9a-f]{7,40}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The build as one text, `<version>+<commit>`: what a node prints, and what the status record of a session it starts
 * keeps (F35), so a node on another build can tell that an agent still runs the program it was started with. A run
 * from source is `<version>+dev.<commit>`, so two checkouts of the source are told apart too (edits that are not
 * committed are not).
 */
export const BUILD_TEXT: string = (() => {
  if (BUILD_COMMIT !== "dev") return `${BUILD.version}+${BUILD_COMMIT}`;
  const commit = sourceCommit();
  return `${BUILD.version}+dev${commit === undefined ? "" : `.${commit}`}`;
})();
