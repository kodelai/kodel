// TASK-8K3T: the pull of a setup's image and the workspace's own image made by before_clone (docker faked).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dockerConfigFor,
  readRegistryCredentials,
  registryHostOf,
  registryPasswords,
  writeRegistryCredential,
} from "../src/registry-credentials";
import {
  type DockerStep,
  prepareWorkspaceImage,
  pullImage,
  pullProgress,
  workspaceImageOf,
} from "../src/sandbox/docker-prepare";
import { sweepPrepContainers, sweepWorkspaceImages } from "../src/sandbox/sweep";

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-prep-")));

interface Call {
  args: string[];
  env: Record<string, string>;
  config?: string;
}

const fake = (answer: (args: string[]) => { code: number; out?: string } = () => ({ code: 0 })) => {
  const calls: Call[] = [];
  const step: DockerStep = async (args, opts) => {
    const dir = opts.env.DOCKER_CONFIG;
    const config =
      dir !== undefined && existsSync(join(dir, "config.json"))
        ? readFileSync(join(dir, "config.json"), "utf8")
        : undefined;
    calls.push({ args: [...args], env: opts.env, ...(config === undefined ? {} : { config }) });
    const a = answer([...args]);
    for (const line of (a.out ?? "").split("\n")) if (line !== "") opts.onLine?.(line);
    return { code: a.code, tail: a.out ?? "", timedOut: false };
  };
  return { calls, step };
};

describe("TASK-8K3T registry hosts and sign-ins", () => {
  test("t8k3t_registry_host_from_image_name_only", () => {
    expect(registryHostOf("registry.acme.dev/android:3")).toBe("registry.acme.dev");
    expect(registryHostOf("localhost:5000/x")).toBe("localhost:5000");
    expect(registryHostOf("node:22")).toBe("docker.io");
    expect(registryHostOf("library/node:22")).toBe("docker.io");
    expect(registryHostOf("acme/app@sha256:abc")).toBe("docker.io");
  });

  test("t8k3t_registry_credentials_file_is_private", async () => {
    const b = base();
    await writeRegistryCredential(b, "Registry.Acme.Dev", {
      username: "ci",
      password: "pw-1",
      set_by: "local",
      set_at: 1,
    });
    const file = join(b, "secrets", "node", "registries.json");
    const { statSync } = await import("node:fs");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(Object.keys(await readRegistryCredentials(b))).toEqual(["registry.acme.dev"]);
    expect(await registryPasswords(b)).toEqual(["pw-1"]);
    expect(
      Object.keys(JSON.parse(dockerConfigFor("docker.io", { username: "u", password: "p" })).auths),
    ).toEqual(["https://index.docker.io/v1/"]);
  });
});

describe("TASK-8K3T pull", () => {
  test("t8k3t_pull_missing_skips_an_image_the_node_has", async () => {
    const f = fake();
    expect(
      await pullImage({ stateBase: base(), image: "node:22", policy: "missing" }, { step: f.step }),
    ).toEqual({
      pulled: false,
    });
    expect(f.calls.map((c) => c.args[0])).toEqual(["image"]);
  });

  test("t8k3t_pull_always_failure_refuses_with_a_hint", async () => {
    const f = fake((args) =>
      args[0] === "pull"
        ? { code: 1, out: "Error response: unauthorized: authentication required" }
        : { code: 0 },
    );
    await expect(
      pullImage(
        { stateBase: base(), image: "registry.acme.dev/a:1", policy: "always" },
        { step: f.step },
      ),
    ).rejects.toThrow(/sign the node in to registry.acme.dev/);
  });

  test("t8k3t_registry_auth_only_for_image_host_and_temp_config_removed", async () => {
    const b = base();
    await writeRegistryCredential(b, "registry.acme.dev", {
      username: "ci",
      password: "s3cret-pw",
      set_by: "local",
      set_at: 1,
    });
    // An image of another host: no config of the node's, the person's own client config.
    const other = fake();
    await pullImage(
      { stateBase: b, image: "ghcr.io/x/y:1", policy: "always" },
      { step: other.step },
    );
    expect(other.calls[0]?.config).toBeUndefined();
    // An image of the host signed in: a config that names that host only, removed after the pull.
    const f = fake((args) =>
      args[0] === "pull"
        ? {
            code: 0,
            out: "a1b2c3d4e5f6: Pulling fs layer\na1b2c3d4e5f6: Pull complete\n0f0f0f0f0f0f: Already exists",
          }
        : { code: 0 },
    );
    const seen: { done: number; total: number }[] = [];
    await pullImage(
      {
        stateBase: b,
        image: "registry.acme.dev/android:3",
        policy: "always",
        onProgress: (p) => seen.push(p),
      },
      { step: f.step, contextHost: () => "unix:///var/run/docker.sock" },
    );
    const pull = f.calls.find((c) => c.args[0] === "pull");
    expect(Object.keys(JSON.parse(pull?.config ?? "{}").auths)).toEqual(["registry.acme.dev"]);
    expect(pull?.env.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
    expect(existsSync(pull?.env.DOCKER_CONFIG as string)).toBe(false);
    expect(seen.at(-1)).toEqual({ done: 2, total: 2 });
  });

  test("t8k3t_pull_progress_counts_layers", () => {
    const p = pullProgress();
    p.line("3: Pulling from library/x");
    p.line("aaaaaaaaaaaa: Pulling fs layer");
    p.line("bbbbbbbbbbbb: Pulling fs layer");
    expect(p.line("aaaaaaaaaaaa: Pull complete")).toEqual({ done: 1, total: 2 });
  });
});

describe("TASK-8K3T the workspace's own image", () => {
  const docker = { image: "node:22", memory: "4g", pids: 1024, cpus: 2 };

  test("t8k3t_prep_container_limited_root_and_removed", async () => {
    const f = fake();
    const image = await prepareWorkspaceImage(
      {
        stateBase: base(),
        workspaceId: "0B7F3C1E-9A3F-4C1E-8F7A-2B6D5E4C3A21",
        docker,
        commands: ["npm install -g @anthropic-ai/claude-code"],
      },
      { step: f.step },
    );
    expect(image).toBe(workspaceImageOf("0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a21"));
    const run = f.calls.find((c) => c.args[0] === "run")?.args.join(" ") ?? "";
    expect(run).toContain("--security-opt=no-new-privileges");
    expect(run).toContain("--memory 4g");
    expect(run).toContain("--pids-limit 1024");
    expect(run).toContain("--user 0:0");
    expect(run).not.toContain("--mount");
    expect(run).not.toContain("--privileged");
    const exec = f.calls.find((c) => c.args[0] === "exec")?.args ?? [];
    expect(exec.slice(0, 3)).toEqual(["exec", "-u", "0"]);
    expect(f.calls.some((c) => c.args[0] === "commit")).toBe(true);
    // The container of the preparation is removed at the end.
    expect(f.calls.at(-1)?.args.slice(0, 2)).toEqual(["rm", "-f"]);
  });

  test("t8k3t_before_clone_failure_keeps_no_image", async () => {
    const f = fake((args) => (args[0] === "exec" ? { code: 2, out: "token=s3cr3t" } : { code: 0 }));
    let caught: unknown;
    try {
      await prepareWorkspaceImage(
        {
          stateBase: base(),
          workspaceId: "0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a21",
          docker: { ...docker, limits: "off" },
          commands: ["apt-get install -y x", "never"],
          redact: (t) => t.replaceAll("s3cr3t", "[REDACTED]"),
        },
        { step: f.step },
      );
    } catch (error) {
      caught = error;
    }
    expect(String((caught as Error).message)).toContain("exited 2");
    expect((caught as { tail: string }).tail).toContain("[REDACTED]");
    expect(f.calls.some((c) => c.args[0] === "commit")).toBe(false);
    expect(f.calls.filter((c) => c.args[0] === "exec")).toHaveLength(1);
    expect(f.calls.find((c) => c.args[0] === "run")?.args).not.toContain("--memory");
    expect(f.calls.at(-1)?.args.slice(0, 2)).toEqual(["rm", "-f"]);
  });
});

describe("TASK-8K3T the sweep of images and preparations", () => {
  test("t8k3t_sweep_removes_orphan_ws_images_and_old_preps", () => {
    const b = base();
    const removed: string[] = [];
    const run = (args: readonly string[]) => {
      const a = [...args];
      if (a[0] === "images")
        return {
          code: 0,
          stdout: "kodel-ws/aaa:prepared\nkodel-ws/bbb:prepared\nother/x:1\n",
          stderr: "",
        };
      if (a[0] === "image" && a[1] === "inspect") {
        return { code: 0, stdout: a.at(-1)?.includes("aaa") ? "aaa\n" : "bbb\n", stderr: "" };
      }
      if (a[0] === "ps") return { code: 0, stdout: "kodel-prep-old\nkodel-prep-new\n", stderr: "" };
      if (a[0] === "inspect") {
        const at =
          a.at(-1) === "kodel-prep-old" ? "2020-01-01T00:00:00Z" : new Date().toISOString();
        return { code: 0, stdout: `${at}\n`, stderr: "" };
      }
      if (a[0] === "rmi" || a[0] === "rm") removed.push(a.at(-1) ?? "");
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(sweepWorkspaceImages(b, (id) => id === "aaa", { run })).toBe(1);
    expect(sweepPrepContainers(b, { run })).toBe(1);
    expect(removed).toEqual(["kodel-ws/bbb:prepared", "kodel-prep-old"]);
  });
});
