/**
 * TASK-8K3T against the real programs: Docker pulls an image and makes a workspace's own image from `before_clone`,
 * and the engines' own sign-ins print a device code without a terminal. Nobody signs in: a device code is read and the
 * login is stopped. A program that is not here is skipped with the reason printed.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deviceCodeOf,
  deviceLogin,
  dockerClientEnv,
  makeTrialWorkspace,
  prepareWorkspaceImage,
  pullImage,
  readWorkspaceRecord,
  removeTrialWorkspace,
  removeWorkspaceImage,
} from "../../packages/local/src/index";
import { DOCKER_SANDBOX_DEFAULTS } from "../../packages/pipeline-core/src/index";

const IMAGE = process.env.KODEL_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
const base = () => realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-real-")));
const has = (program: string, args: string[]) =>
  spawnSync(program, args, { encoding: "utf8", timeout: 20_000, env: process.env }).status === 0;

const docker = has("docker", ["version", "--format", "{{.Server.Version}}"]);
if (!docker) console.log("TASK-8K3T docker scenarios skipped: docker does not answer here");

describe("TASK-8K3T a workspace's image with real docker", () => {
  test.skipIf(!docker)(
    "t8k3t_real_pull_and_before_clone_make_an_image_the_hardened_container_runs",
    async () => {
      const b = base();
      await pullImage({ stateBase: b, image: IMAGE, policy: "missing" });
      const id = "0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a99";
      const lines: string[] = [];
      const image = await prepareWorkspaceImage({
        stateBase: b,
        workspaceId: id,
        docker: { image: IMAGE, ...DOCKER_SANDBOX_DEFAULTS },
        // As root, in a copy of the image: what a workspace's hardened container could never do itself.
        commands: ["mkdir -p /opt/made && echo made-by-before-clone > /opt/made/proof && id -u"],
        onLine: (l: string) => lines.push(l),
      });
      try {
        expect(lines).toContain("0");
        // The workspace's container runs it as the host's user, read-only, without capabilities: the file is there.
        const run = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user",
            "1000:1000",
            "--entrypoint",
            "sh",
            image,
            "-c",
            "cat /opt/made/proof; id -u; touch /opt/made/x 2>/dev/null && echo wrote || echo read-only",
          ],
          { encoding: "utf8", env: dockerClientEnv(), timeout: 60_000 },
        );
        expect(run.stdout.split("\n").filter(Boolean)).toEqual([
          "made-by-before-clone",
          "1000",
          "read-only",
        ]);
      } finally {
        await removeWorkspaceImage(image);
        rmSync(b, { recursive: true, force: true });
      }
    },
    300_000,
  );
});

describe("TASK-8K3T a docker workspace made by its setup, end to end", () => {
  test.skipIf(!docker)(
    "t8k3t_real_docker_workspace_runs_before_and_after_the_clone",
    async () => {
      const top = base();
      const stateBase = join(top, "state");
      const folder = join(stateBase, "projects", "app-1");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(stateBase, "projects.yaml"),
        `version: 3\nexecutor:\n  sandbox:\n    mode: docker\n    docker: { image: ${IMAGE} }\nprojects: []\n`,
      );
      const repo = join(top, "repo");
      mkdirSync(repo);
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git("add", ".");
      git("commit", "-q", "-m", "one");
      let workspace: string | undefined;
      try {
        const made = await makeTrialWorkspace({
          stateBase,
          root: repo,
          dataDir: folder,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, KODEL_SANDBOX: "docker" },
          setup: {
            version: 2,
            slug: "tool",
            name: "Tool",
            // After the clone, as the host's user in the hardened container: it uses what before_clone installed.
            post_setup: ["/opt/tool/hello > from-tool.txt"],
            sandbox: {
              docker: {
                image: IMAGE,
                before_clone: [
                  "mkdir -p /opt/tool && printf '#!/bin/sh\\necho hello from the image\\n' > /opt/tool/hello && chmod 755 /opt/tool/hello",
                ],
              },
            },
          },
        });
        workspace = made.workspace;
        const record = readWorkspaceRecord(stateBase, made.workspace);
        expect(record?.status).toBe("ready");
        expect(record?.prepared_image).toMatch(/^kodel-ws\//);
        expect(record?.setup?.map((st) => [st.stage, st.state])).toEqual([
          ["clone", "done"],
          ["image", "done"],
          ["before_clone", "done"],
          ["after_clone", "done"],
        ]);
        expect(existsSync(join(record?.path as string, "from-tool.txt"))).toBe(true);
        // The check says what answers inside: a slim image has no git, and Try it says so before a task starts there.
        const gitThere =
          spawnSync(
            "docker",
            ["run", "--rm", "--entrypoint", "sh", IMAGE, "-c", "command -v git"],
            { encoding: "utf8", env: dockerClientEnv(), timeout: 60_000 },
          ).status === 0;
        expect(made.check.git).toBe(gitThere);
      } finally {
        if (workspace !== undefined) await removeTrialWorkspace(stateBase, workspace);
        rmSync(top, { recursive: true, force: true });
      }
    },
    600_000,
  );
});

/** Starts an engine's device sign-in in a folder of its own, reads its link and code, and stops it. */
async function deviceCode(engine: string): Promise<{ url: string; code: string } | undefined> {
  const b = base();
  const login = deviceLogin(b, engine);
  if (login === undefined) return undefined;
  for (const dir of Object.values(login.env)) mkdirSync(dir, { recursive: true });
  const child = spawn(login.argv[0] as string, login.argv.slice(1), {
    env: { ...process.env, ...login.env, HOME: join(b, "home") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  try {
    return await new Promise((resolve) => {
      const take = (c: Buffer) => {
        out += c.toString("utf8");
        const found = deviceCodeOf(out);
        if (found !== undefined) resolve(found);
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      child.on("exit", () => resolve(deviceCodeOf(out)));
      setTimeout(() => resolve(undefined), 30_000).unref();
    });
  } finally {
    child.kill("SIGTERM");
    rmSync(b, { recursive: true, force: true });
  }
}

describe("TASK-8K3T engines print a device code without a terminal", () => {
  for (const engine of ["codex", "opencode"]) {
    const here = has(engine, ["--version"]);
    if (!here) console.log(`TASK-8K3T ${engine} device sign-in skipped: ${engine} is not on PATH`);
    test.skipIf(!here)(
      `t8k3t_real_${engine}_device_code_is_read`,
      async () => {
        // One more try: a login started right after another one's may be turned away for a moment.
        const found = (await deviceCode(engine)) ?? (await deviceCode(engine));
        expect(found?.url).toMatch(/^https:\/\//);
        expect(found?.code).toMatch(/^[A-Z0-9]{4,5}-[A-Z0-9]{4,6}$/);
      },
      60_000,
    );
  }
});
