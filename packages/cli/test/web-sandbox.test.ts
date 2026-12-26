// TASK-8K3T: the node's sandbox, its registry sign-ins and the workspace setups, as the window manages them.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegistryCredentials } from "@kodel-ai/local";
import { nodeSandbox } from "../src/web/sandbox";

const ID = "app-1";

function world(
  executor = "  sandbox:\n    mode: disk\n    available: [disk, docker]\n    workspace_paths: [~/caches]\n",
) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-web-")));
  const base = join(top, "state");
  const checkout = join(top, "repo");
  mkdirSync(join(base, "projects", ID), { recursive: true });
  mkdirSync(checkout);
  writeFileSync(
    join(base, "projects.yaml"),
    `version: 3\nexecutor:\n${executor}projects:\n  - { id: ${ID}, path: ${checkout}, uuid: 0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a20 }\n`,
  );
  const calls: { args: readonly string[]; input?: string }[] = [];
  let loginWorks = true;
  const sandbox = nodeSandbox({
    base,
    env: { PATH: process.env.PATH },
    makeTrial: async () => {
      await new Promise((r) => setTimeout(r, 50));
      return {
        workspace: "0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a21",
        check: { git: true, engines: ["claude"] },
      };
    },
    docker: (args, opts) => {
      calls.push({ args, ...(opts.input === undefined ? {} : { input: opts.input }) });
      if (args[0] === "version") return { code: 0, stdout: "27.0.1\n", stderr: "" };
      if (args[0] === "login") {
        return loginWorks
          ? { code: 0, stdout: "Login Succeeded\n", stderr: "" }
          : { code: 1, stdout: "", stderr: `Error: unauthorized: ${opts.input} is wrong` };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  return { top, base, checkout, sandbox, calls, failLogin: () => (loginWorks = false) };
}

describe("TASK-8K3T the node's sandbox from the window", () => {
  test("t8k3t_sandbox_view", async () => {
    const w = world();
    const r = await w.sandbox.view();
    if (!r.ok) throw new Error(r.message);
    expect(r.sandbox.mode).toBe("disk");
    expect(r.sandbox.available).toEqual(["disk", "docker"]);
    expect(r.sandbox.workspace_paths).toEqual(["~/caches"]);
    expect(r.sandbox.backends.map((b) => b.mode)).toEqual(["none", "disk", "docker"]);
    expect(r.sandbox.backends.find((b) => b.mode === "docker")?.version).toBe("27.0.1");
    expect(r.sandbox.engines.map((e) => e.engine)).toEqual(["claude", "codex", "opencode"]);
  });

  test("t8k3t_registry_sign_in_tried_first_and_password_never_returned", async () => {
    const w = world();
    const r = await w.sandbox.signIn("Registry.Acme.Dev", "ci", "pw-xyz-1", "device d1");
    if (!r.ok) throw new Error(r.message);
    expect(JSON.stringify(r)).not.toContain("pw-xyz-1");
    const login = w.calls.find((c) => c.args[0] === "login");
    expect(login?.args).toEqual(["login", "registry.acme.dev", "-u", "ci", "--password-stdin"]);
    expect(login?.input).toBe("pw-xyz-1");
    const list = await w.sandbox.registries();
    expect(JSON.stringify(list)).not.toContain("pw-xyz-1");
    expect(Object.keys(await readRegistryCredentials(w.base))).toEqual(["registry.acme.dev"]);
    w.failLogin();
    const refused = await w.sandbox.signIn("other.dev", "ci", "secret-2", "local");
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.message).not.toContain("secret-2");
    expect(Object.keys(await readRegistryCredentials(w.base))).toEqual(["registry.acme.dev"]);
    expect((await w.sandbox.signOut("registry.acme.dev")).ok).toBe(true);
    expect(await readRegistryCredentials(w.base)).toEqual({});
  });

  test("t8k3t_workspace_setups_crud", async () => {
    const w = world();
    const setup = {
      version: 2,
      slug: "mobile",
      name: "Mobile",
      post_setup: ["bun install"],
      sandbox: {
        docker: {
          image: "x:1",
          volumes: [{ path: "~/caches/gradle", to: "/root/.gradle", access: "write" }],
        },
      },
    };
    const made = await w.sandbox.putSetup(ID, setup, { create: true });
    if (!made.ok) throw new Error(made.message);
    expect(made.setup.workspaces).toBe(0);
    expect((await w.sandbox.putSetup(ID, setup, { create: true })).ok).toBe(false);
    const listed = await w.sandbox.setups(ID);
    expect(listed.ok ? listed.setups.map((s) => s.setup.slug) : []).toEqual(["mobile"]);
    // A volume outside the node's shared folders is refused at once, not at the next start.
    const outside = await w.sandbox.putSetup(
      ID,
      { ...setup, sandbox: { disk: { volumes: [{ path: "~/.ssh", access: "read" }] } } },
      { slug: "mobile" },
    );
    expect(outside.ok ? "" : outside.message).toContain("not inside a shared folder");
    // The slug of a setup does not change.
    const renamed = await w.sandbox.putSetup(ID, { ...setup, slug: "other" }, { slug: "mobile" });
    expect(renamed.ok).toBe(false);
    // A setup of format 1 is refused plainly.
    const old = await w.sandbox.putSetup(ID, { ...setup, version: 1 }, { slug: "mobile" });
    expect(old.ok ? "" : old.message).toContain("cannot read");
    expect((await w.sandbox.removeSetup(ID, "mobile")).ok).toBe(true);
    expect((await w.sandbox.removeSetup(ID, "mobile")).ok).toBe(false);
    expect((await w.sandbox.setups("nope")).ok).toBe(false);
  });

  test("t8k3t_setup_log_only_of_a_workspace_of_the_project", async () => {
    const w = world();
    const r = await w.sandbox.setupLog(ID, "0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a21");
    expect(r.ok ? 200 : r.status).toBe(404);
  });
});

describe("TASK-8K3T Try it", () => {
  test("t8k3t_one_try_per_project_and_its_end", async () => {
    const w = world();
    const setup = {
      version: 2,
      slug: "mobile",
      name: "Mobile",
      sandbox: { docker: { image: "x:1" } },
    };
    const first = await w.sandbox.startTry(ID, setup);
    if (!first.ok) throw new Error(first.message);
    expect(first.try.state).toBe("running");
    const second = await w.sandbox.startTry(ID, setup);
    expect(second.ok ? "" : second.code).toBe("try_running");
    await new Promise((r) => setTimeout(r, 120));
    const done = await w.sandbox.tryView(ID, first.try.id);
    expect(done.ok ? done.try : undefined).toMatchObject({
      state: "done",
      check: { git: true, engines: ["claude"] },
    });
    expect((await w.sandbox.tryView("other", first.try.id)).ok).toBe(false);
    const stopped = await w.sandbox.stopTry(ID, first.try.id);
    expect(stopped.ok ? stopped.try.state : "").toBe("stopped");
    expect((await w.sandbox.tryView(ID, first.try.id)).ok).toBe(false);
    // A setup called try would be shadowed by the route of Try it.
    expect((await w.sandbox.putSetup(ID, { ...setup, slug: "try" }, { create: true })).ok).toBe(
      false,
    );
  });
});
