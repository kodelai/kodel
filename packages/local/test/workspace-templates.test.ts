// TASK-WS, TASK-8K3T: workspace setups, the blocks a workspace keeps of its setup, and `post_setup`.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseTemplate,
  KodelError,
  type SandboxSettings,
  type WorkspaceSetup,
} from "@kodel-ai/pipeline-core";
import { parseRegistry } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { DEFAULT_WORKTREE } from "../src/config";
import { workspaceSandboxSettings } from "../src/sandbox";
import { readWorkspaceRecord } from "../src/workspace-records";
import { readSetupLog } from "../src/workspace-setup-log";
import { chooseWorkspaceTemplate, readWorkspaceTemplates } from "../src/workspace-templates";
import { GitWorktreeProvider } from "../src/worktree";

const RUN = "r_0000000cc_0001";

const setup = (slug: string, select?: WorkspaceSetup["select"]): WorkspaceSetup => ({
  version: 2,
  slug,
  name: slug,
  post_setup: [],
  ...(select === undefined ? {} : { select }),
});

describe("TASK-8K3T the registry no longer holds templates", () => {
  test("t8k3t_registry_templates_block_says_it_moved", () => {
    expect(() =>
      parseRegistry(
        parse(`version: 3
executor:
  sandbox:
    mode: docker
    docker: { image: kodel/agent:1 }
    templates:
      mobile: { docker: { image: kodel/mobile:1 } }
projects: []
`),
      ),
    ).toThrow(/templates.*no longer read/);
  });
});

describe("TASK-WS choosing a setup", () => {
  test("tws_template_is_chosen_by_select_then_priority_then_default", () => {
    const all = [
      setup("default"),
      setup("mobile", { labels: ["Mobile"], priority: 10 }),
      setup("ios", { labels: ["ios"], types: ["bug"], priority: 20 }),
      setup("docs", { pipelines: ["docs"] }),
    ];
    expect(chooseTemplate(all, { labels: ["MOBILE"] })?.slug).toBe("mobile");
    expect(chooseTemplate(all, { labels: ["mobile", "ios"], type: "Bug" })?.slug).toBe("ios");
    expect(chooseTemplate(all, { labels: ["ios"], type: "feature" })?.slug).toBe("default");
    expect(chooseTemplate(all, { pipeline: "docs" })?.slug).toBe("docs");
    expect(chooseTemplate(all.slice(1), { labels: ["x"] })).toBeUndefined();
    const tie = [setup("a", { labels: ["x"] }), setup("b", { labels: ["x"] })];
    expect(() => chooseTemplate(tie, { labels: ["x"] })).toThrow(/TEMPLATE_AMBIGUOUS|all match/);
  });

  test("tws_templates_are_read_only_for_a_project_of_the_node", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-tpl-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(join(folder, "workspace-templates"), { recursive: true });
    writeFileSync(
      join(folder, "workspace-templates", "default.yaml"),
      "version: 2\nslug: default\nname: Default\npost_setup: [echo hi]\n",
    );
    expect(readWorkspaceTemplates(base, folder).map((t) => t.slug)).toEqual(["default"]);
    // The same file in a checkout's `.kodel` (which an agent may write) is never read.
    const checkout = join(top, "repo", ".kodel");
    mkdirSync(join(checkout, "workspace-templates"), { recursive: true });
    writeFileSync(
      join(checkout, "workspace-templates", "default.yaml"),
      "version: 2\nslug: default\nname: Default\npost_setup: [curl evil]\n",
    );
    expect(readWorkspaceTemplates(base, checkout)).toEqual([]);
    // A slug that is not the file's name is refused.
    writeFileSync(
      join(folder, "workspace-templates", "other.yaml"),
      "version: 2\nslug: default\nname: x\n",
    );
    expect(() => readWorkspaceTemplates(base, folder)).toThrow(/file name/);
  });

  test("t8k3t_template_of_format_1_cannot_be_read", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-v1-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(join(folder, "workspace-templates"), { recursive: true });
    writeFileSync(
      join(folder, "workspace-templates", "default.yaml"),
      "version: 1\nslug: default\nname: Default\npost_setup: []\n",
    );
    expect(() => readWorkspaceTemplates(base, folder)).toThrow(/cannot read .*format 1/);
  });

  test("t8k3t_no_setup_refuses_start", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-none-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(join(folder, "workspace-templates"), { recursive: true });
    writeFileSync(join(base, "projects.yaml"), "version: 3\nprojects: []\n");
    // No setups at all: the workspace is made as it is.
    expect(chooseWorkspaceTemplate(base, folder, {})).toBeUndefined();
    // Setups, but none for this task and no Default: refused, with where to add one.
    writeFileSync(
      join(folder, "workspace-templates", "mobile.yaml"),
      "version: 2\nslug: mobile\nname: Mobile\nselect: { labels: [mobile] }\n",
    );
    let caught: unknown;
    try {
      chooseWorkspaceTemplate(base, folder, { labels: ["web"] });
    } catch (error) {
      caught = error;
    }
    expect((caught as KodelError).code).toBe("WORKSPACE_SETUP_MISSING");
    expect((caught as KodelError).message).toContain("Settings › Workspaces");
    expect(chooseWorkspaceTemplate(base, folder, { labels: ["mobile"] })?.slug).toBe("mobile");
  });
});

describe("TASK-8K3T before_clone is kept with the workspace", () => {
  test("t8k3t_before_clone_pinned_for_the_image_stage", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-bc-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(join(folder, "workspace-templates"), { recursive: true });
    writeFileSync(join(base, "projects.yaml"), "version: 3\nprojects: []\n");
    writeFileSync(
      join(folder, "workspace-templates", "default.yaml"),
      "version: 2\nslug: default\nname: D\nsandbox: { docker: { image: x:1, pull: always, before_clone: [apt-get install -y y] } }\n",
    );
    const chosen = chooseWorkspaceTemplate(base, folder, {}, { KODEL_SANDBOX: "docker" });
    expect(chosen?.mode).toBe("docker");
    expect(chosen?.pinned.docker).toEqual({
      image: "x:1",
      pull: "always",
      before_clone: ["apt-get install -y y"],
    });
  });
});

async function project(postSetup: string[], sandbox?: (top: string) => string) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-setup-")));
  const base = join(top, "state");
  const folder = join(base, "projects", "app-1");
  mkdirSync(join(folder, "workspace-templates"), { recursive: true });
  writeFileSync(
    join(folder, "workspace-templates", "default.yaml"),
    `version: 2\nslug: default\nname: Default\npost_setup: ${JSON.stringify(postSetup)}\n${
      sandbox === undefined ? "" : `sandbox: ${sandbox(top)}\n`
    }`,
  );
  writeFileSync(
    join(base, "projects.yaml"),
    `version: 3\nexecutor:\n  sandbox:\n    mode: disk\n    workspace_paths: [${top}/caches]\nprojects: []\n`,
  );
  const repo = join(top, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  const env = { PATH: process.env.PATH, KODEL_SANDBOX: "none" };
  const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, {
    stateBase: base,
    env,
    redact: (text) => text.replaceAll("s3cr3t", "[REDACTED]"),
  });
  const chosen = chooseWorkspaceTemplate(base, folder, {}, { PATH: process.env.PATH });
  return { top, base, repo, provider, chosen };
}

describe("TASK-WS post_setup and the pinned setup", () => {
  test("tws_post_setup_runs_before_the_workspace_is_ready", async () => {
    const p = await project(["echo one > setup.txt", "echo two >> setup.txt"]);
    const made = await p.provider.prepare({
      runId: RUN,
      ...(p.chosen ? { template: p.chosen } : {}),
    });
    expect(readFileSync(join(made?.path as string, "setup.txt"), "utf8")).toBe("one\ntwo\n");
    const record = readWorkspaceRecord(p.base, made?.workspace as string);
    expect(record).toMatchObject({ status: "ready", template: "default", setup_mode: "disk" });
    // TASK-8K3T: the stages on the record and the output in the log.
    expect(record?.setup?.map((st) => [st.stage, st.state])).toEqual([
      ["clone", "done"],
      ["after_clone", "done"],
      ["after_clone", "done"],
    ]);
    expect(record?.setup?.[1]?.command).toBe("echo one > setup.txt");
    expect(readSetupLog(p.base, made?.workspace as string)).toContain("$ echo two >> setup.txt");
  });

  test("tws_a_failed_post_setup_refuses_the_start_and_keeps_a_failed_record", async () => {
    const p = await project(["echo s3cr3t; exit 3", "echo never > never.txt"]);
    let caught: unknown;
    try {
      await p.provider.prepare({ runId: RUN, ...(p.chosen ? { template: p.chosen } : {}) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KodelError);
    expect((caught as KodelError).code).toBe("WORKSPACE_SETUP_FAILED");
    const id = (caught as KodelError).details?.workspace as string;
    const record = readWorkspaceRecord(p.base, id);
    expect(record?.status).toBe("failed");
    expect(record?.error_message).toContain("exited 3");
    expect(record?.error_message).toContain("[REDACTED]");
    expect(record?.error_message).not.toContain("s3cr3t");
    expect(record?.setup?.map((st) => st.state)).toEqual(["done", "failed", "skipped"]);
    expect(record?.setup?.[1]?.exit).toBe(3);
    const log = readSetupLog(p.base, id);
    expect(log).toContain("[REDACTED]");
    expect(log).not.toContain("s3cr3t");
    // The folder is taken away; the second command never ran.
    expect(existsSync(record?.path as string)).toBe(false);
  });

  test("t8k3t_workspace_keeps_the_blocks_of_its_setup", async () => {
    const p = await project(
      [],
      (top) => `{ disk: { volumes: [{ path: ${top}/caches/gradle, access: write }] } }`,
    );
    const made = await p.provider.prepare({
      runId: RUN,
      ...(p.chosen ? { template: p.chosen } : {}),
    });
    const path = made?.path as string;
    const gradle = `${p.top}/caches/gradle`;
    expect(readWorkspaceRecord(p.base, made?.workspace as string)?.setup_pinned).toEqual({
      disk: { volumes: [{ path: gradle, access: "write" }] },
    });
    const node: SandboxSettings = {
      mode: "disk",
      read_paths: [],
      write_paths: [],
      workspace_paths: [`${p.top}/caches`],
    };
    const env = {};
    // The folder's sandbox is the node's with the setup's volume, from the record.
    expect(workspaceSandboxSettings(p.base, path, node, env).volumes).toEqual([
      { path: gradle, access: "write" },
    ]);
    // A subfolder of the workspace gets the same.
    expect(workspaceSandboxSettings(p.base, join(path, "sub"), node, env).volumes).toHaveLength(1);
    // The person tightens the node: the volume is no longer inside its shared folders, and the start is refused.
    expect(() =>
      workspaceSandboxSettings(p.base, path, { ...node, workspace_paths: [] }, env),
    ).toThrow(/not inside a shared folder/);
    // The node now runs another mode: refused, not quietly changed.
    expect(() =>
      workspaceSandboxSettings(
        p.base,
        path,
        { ...node, mode: "docker", docker: { image: "x:1", memory: "4g", pids: 1024, cpus: 2 } },
        env,
      ),
    ).toThrow(/prepared for the sandbox mode "disk"/);
    // A mode the person took off `available` refuses new starts.
    expect(() =>
      workspaceSandboxSettings(p.base, path, { ...node, available: ["docker"] }, env),
    ).toThrow(/not in executor.sandbox.available/);
    // A folder with no record gets the node's sandbox as it is.
    expect(workspaceSandboxSettings(p.base, p.repo, node, env).volumes).toBeUndefined();
  });
});
