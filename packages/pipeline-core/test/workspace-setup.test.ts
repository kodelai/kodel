import { describe, expect, test } from "bun:test";
import {
  availableModesOf,
  decodeWorkspaceRecord,
  encodeWorkspaceRecord,
  KodelError,
  modeAllowed,
  parseWorkspaceSetup,
  pinnedSetupOf,
  resolveWorkspaceSandbox,
  type SandboxSettings,
  type WorkspaceRecord,
} from "../src/index";
import { parseRegistry, registryText } from "../src/node/registry";

const node = (over: Partial<SandboxSettings> = {}): SandboxSettings => ({
  mode: "docker",
  read_paths: ["~/tools"],
  write_paths: [],
  workspace_paths: ["~/caches"],
  docker: { image: "node:22", memory: "4g", pids: 1024, cpus: 2 },
  ...over,
});

const setup = (sandbox: unknown, extra: Record<string, unknown> = {}) =>
  parseWorkspaceSetup(
    { version: 2, slug: "mobile", name: "Mobile", sandbox, ...extra },
    "mobile.yaml",
  );

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof KodelError ? error.code : `not a KodelError: ${String(error)}`;
  }
  return undefined;
};

describe("TASK-8K3T available modes", () => {
  test("t8k3t_available_defaults_to_all_modes", () => {
    expect(availableModesOf({})).toEqual(["none", "disk", "docker"]);
    expect(modeAllowed({ mode: "none" })).toBe(true);
  });

  test("t8k3t_mode_outside_available_still_reads", () => {
    // The person took the node's own mode off the list: the registry still reads, so running sessions go on.
    const registry = parseRegistry({
      version: 3,
      projects: [],
      executor: {
        sandbox: { mode: "none", available: ["disk", "docker"], docker: { image: "node:22" } },
      },
    });
    expect(registry.executor?.sandbox?.available).toEqual(["disk", "docker"]);
    expect(modeAllowed(registry.executor?.sandbox ?? { mode: "disk" })).toBe(false);
    expect(registryText(registry)).toContain("available:");
  });

  test("t8k3t_available_names_a_mode_once", () => {
    expect(() =>
      parseRegistry({
        version: 3,
        projects: [],
        executor: { sandbox: { mode: "disk", available: ["disk", "disk"] } },
      }),
    ).toThrow(/twice/);
  });

  test("t8k3t_mode_outside_available_refused_at_start", () => {
    expect(
      codeOf(() =>
        resolveWorkspaceSandbox({ node: node({ mode: "none", available: ["docker"] }) }),
      ),
    ).toBe("SANDBOX_MODE_UNAVAILABLE");
  });

  test("t8k3t_env_mode_overrides_available", () => {
    const resolved = resolveWorkspaceSandbox({
      node: node({ available: ["docker"] }),
      envMode: "none",
    });
    expect(resolved.mode).toBe("none");
    expect(modeAllowed({ mode: "none", available: ["docker"] }, "none")).toBe(true);
  });
});

describe("TASK-8K3T workspace setups", () => {
  test("t8k3t_setup_v1_cannot_be_read", () => {
    expect(() =>
      parseWorkspaceSetup({ version: 1, slug: "a", name: "A", post_setup: [] }, "a.yaml"),
    ).toThrow(/cannot read a\.yaml.*format 1/);
  });

  test("t8k3t_setup_refuses_unknown_keys", () => {
    expect(() => setup({ docker: { image: "x", registry: "evil.example" } })).toThrow(/registry/);
  });

  test("t8k3t_block_from_setup_then_default_then_node_image", () => {
    const own = setup({ docker: { image: "registry.acme.dev/android:3", pull: "always" } });
    const def = parseWorkspaceSetup(
      {
        version: 2,
        slug: "default",
        name: "Default",
        sandbox: { disk: { volumes: [{ path: "~/caches/bun", access: "write" }] } },
      },
      "default.yaml",
    );
    const pinned = pinnedSetupOf(own, def);
    expect(pinned.docker?.image).toBe("registry.acme.dev/android:3");
    expect(pinned.disk?.volumes?.[0]?.path).toBe("~/caches/bun");

    const docker = resolveWorkspaceSandbox({ node: node(), pinned });
    expect(docker.docker?.image).toBe("registry.acme.dev/android:3");
    expect(docker.docker?.pull).toBe("always");

    const disk = resolveWorkspaceSandbox({ node: node({ mode: "disk" }), pinned });
    expect(disk.volumes).toEqual([{ path: "~/caches/bun", access: "write" }]);

    // No docker block anywhere: the node's default image.
    const plain = resolveWorkspaceSandbox({ node: node(), pinned: pinnedSetupOf(undefined, def) });
    expect(plain.docker?.image).toBe("node:22");
    expect(plain.docker?.pull).toBe("missing");
  });

  test("t8k3t_docker_without_any_image_refused", () => {
    const { docker: _d, ...noImage } = node();
    expect(codeOf(() => resolveWorkspaceSandbox({ node: noImage, pinned: {} }))).toBe(
      "WORKSPACE_SETUP_MISSING",
    );
  });

  test("t8k3t_shared_folders_taken_from_node_each_start", () => {
    const pinned = pinnedSetupOf(setup({ docker: { image: "x:1" } }), undefined);
    const first = resolveWorkspaceSandbox({ node: node(), pinned });
    const later = resolveWorkspaceSandbox({ node: node({ read_paths: ["~/other"] }), pinned });
    expect(first.read_paths).toEqual(["~/tools"]);
    expect(later.read_paths).toEqual(["~/other"]);
  });

  test("t8k3t_mode_changed_workspace_refused", () => {
    const pinned = pinnedSetupOf(setup({ docker: { image: "x:1" } }), undefined);
    expect(
      codeOf(() =>
        resolveWorkspaceSandbox({ node: node({ mode: "disk" }), pinned, preparedIn: "docker" }),
      ),
    ).toBe("WORKSPACE_MODE_CHANGED");
  });

  test("t8k3t_volume_outside_workspace_paths_refused", () => {
    const pinned = pinnedSetupOf(
      setup({ docker: { volumes: [{ path: "~/.ssh", access: "read" }] } }),
      undefined,
    );
    expect(() => resolveWorkspaceSandbox({ node: node(), pinned })).toThrow(
      /not inside a shared folder/,
    );
  });

  test("t8k3t_volume_dotdot_refused", () => {
    const pinned = pinnedSetupOf(
      setup({ disk: { volumes: [{ path: "~/caches/../.ssh", access: "read" }] } }),
      undefined,
    );
    expect(() => resolveWorkspaceSandbox({ node: node({ mode: "disk" }), pinned })).toThrow(
      /not inside a shared folder/,
    );
  });

  test("t8k3t_volume_target_validated", () => {
    for (const to of ["relative", "/", "/tmp/x", "/etc", "/proc/self", "/a/../etc"]) {
      expect(() =>
        setup({ docker: { volumes: [{ path: "~/caches/a", to, access: "read" }] } }),
      ).toThrow();
    }
    const ok = setup({
      docker: { volumes: [{ path: "~/caches/gradle", to: "/root/.gradle", access: "write" }] },
    });
    const resolved = resolveWorkspaceSandbox({
      node: node(),
      pinned: pinnedSetupOf(ok, undefined),
    });
    expect(resolved.volumes).toEqual([
      { path: "~/caches/gradle", to: "/root/.gradle", access: "write" },
    ]);
  });

  test("t8k3t_limits_off_and_defaults", () => {
    const off = resolveWorkspaceSandbox({
      node: node(),
      pinned: pinnedSetupOf(setup({ docker: { image: "x:1", limits: "off" } }), undefined),
    });
    expect(off.docker?.limits).toBe("off");
    const own = resolveWorkspaceSandbox({
      node: node(),
      pinned: pinnedSetupOf(
        setup({ docker: { image: "x:1", limits: { memory: "6g" } } }),
        undefined,
      ),
    });
    expect(own.docker).toMatchObject({ memory: "6g", cpus: 2, pids: 1024 });
    expect(own.docker?.limits).toBeUndefined();
  });

  test("t8k3t_before_clone_kept_in_docker_block_only", () => {
    expect(() => setup({ disk: { before_clone: ["apt-get install -y x"] } })).toThrow(
      /before_clone/,
    );
    const resolved = resolveWorkspaceSandbox({
      node: node(),
      pinned: pinnedSetupOf(
        setup({ docker: { image: "x:1", before_clone: ["npm i -g x"] } }),
        undefined,
      ),
    });
    expect(resolved.docker?.before_clone).toEqual(["npm i -g x"]);
  });
});

describe("TASK-8K3T workspace record", () => {
  test("t8k3t_record_keeps_pinned_setup_and_stages", () => {
    const record: WorkspaceRecord = {
      v: 1,
      id: "0b7f3c1e-9a3f-4c1e-8f7a-2b6d5e4c3a21",
      project: "/p",
      status: "preparing",
      path: "/w",
      isolation: "worktree",
      owner: { kind: "session", wid: "w0000abcd" },
      setup_pinned: { docker: { image: "x:1", pull: "always" } },
      setup_mode: "docker",
      setup: [
        { stage: "image", state: "done", note: "on the node" },
        {
          stage: "before_clone",
          command: "npm i -g x",
          state: "running",
          started_at: new Date(0).toISOString(),
        },
      ],
      repos: [],
      users: [{ kind: "session", wid: "w0000abcd" }],
      created_at: new Date(0).toISOString(),
      last_activity_at: new Date(0).toISOString(),
    };
    const back = decodeWorkspaceRecord(encodeWorkspaceRecord(record));
    expect(back?.setup?.[1]?.state).toBe("running");
    expect(back?.setup_pinned?.docker?.pull).toBe("always");
  });
});
