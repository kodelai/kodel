/**
 * The window's Download of what a plugin's sidecar needs (`/v1/node/plugins/installed/{plugin}/sidecar`): the plan the
 * person reads first, the install the node runs in the background as the terminal's would, the plan sent back checked
 * against what would run now, one install at a time, and Cancel, which keeps nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sidecarPlatform } from "@kodel-ai/local";
import { NODE25 } from "../../local/test/helpers/node25";
import type { AdminResult } from "../src/web/admin";
import { nodeInstalled } from "../src/web/installed";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const device = { local: false, device: "d1" };
const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-sidecar-dl-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A plugin whose tool runs in its sidecar, with an installer that leaves one file (or waits, `slow`). */
async function kit(id: string, slow = false): Promise<string> {
  const dir = join(base, "src", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "kodel-plugin.json"),
    JSON.stringify({
      id,
      version: "0.1.0",
      api: 1,
      title: "Kit",
      entry: "plugin.mjs",
      permissions: { sidecar: true },
      sidecar: {
        entry: "sidecar.mjs",
        install: {
          label: "Install the kit",
          command: ["node", "install.mjs"],
          network: ["example.org"],
          outputs: { [sidecarPlatform()]: [{ path: "bin/tool", sha256: sha("the tool") }] },
        },
        sandbox: { none: {}, disk: {} },
      },
      tools: [
        {
          name: "go",
          description: "Go.",
          runs_in: "sidecar",
          input: { type: "object", properties: {} },
        },
      ],
    }),
  );
  await writeFile(join(dir, "plugin.mjs"), "export default {};\n");
  await writeFile(join(dir, "sidecar.mjs"), "export default {};\n");
  await writeFile(
    join(dir, "install.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
console.log("fetching the kit");
${slow ? "await new Promise((r) => setTimeout(r, 60_000));" : ""}
const out = process.env.KODEL_INSTALL_DIR;
mkdirSync(join(out, "bin"), { recursive: true });
writeFileSync(join(out, "bin", "tool"), "the tool");
console.log("done");
`,
  );
  return dir;
}

const until = async (check: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

describe.skipIf(NODE25 === undefined && process.env.KODEL_NODE === undefined)(
  "the window's Download of a sidecar",
  () => {
    const port = (audit: string[]) =>
      nodeInstalled({
        base,
        env: { ...process.env, KODEL_STATE_DIR: base },
        rootOf: async () => undefined,
        audit: (line) => audit.push(line),
      });
    const trusted = async (p: ReturnType<typeof port>, id: string, slow = false) => {
      const v = ok(await p.install({ folder: await kit(id, slow) }, device)).plugin;
      if (v.shown === undefined) throw new Error("not read");
      ok(await p.trust(id, { shown: v.shown }, device));
    };

    test("wsbr_the_window_downloads_what_a_sidecar_needs_as_the_terminal_would", async () => {
      const audit: string[] = [];
      const p = port(audit);
      await trusted(p, "kit");
      const before = ok(await p.sidecar("kit"));
      expect(before.sidecar.installed).toBe(false);
      expect(before.sidecar.problem).toMatch(/not installed/);
      expect(before.sidecar.plan).toMatchObject({
        kind: "install",
        label: "Install the kit",
        command: ["node", "install.mjs"],
        hosts: ["example.org"],
        files: 1,
      });
      // A plan that is not what would run now is refused before anything runs.
      const plan = before.sidecar.plan;
      if (plan.kind !== "install") throw new Error("not an install");
      // the plan names the version of the code it is of
      expect(plan.code).toMatch(/^[0-9a-f]{64}$/);
      expect(
        await p.sidecarStart(
          "kit",
          { plan: { ...plan, hosts: ["evil.example"] }, confirmed: true },
          device,
        ),
      ).toMatchObject({ ok: false, code: "plugin_invalid" });
      expect(ok(await p.sidecar("kit")).job).toBeUndefined();

      const started = ok(await p.sidecarStart("kit", { plan, confirmed: true }, device));
      expect(started.job).toMatchObject({ state: "running", by: "device d1" });
      expect(await until(async () => ok(await p.sidecar("kit")).job?.state === "done")).toBe(true);
      const after = ok(await p.sidecar("kit"));
      expect(after.sidecar.installed).toBe(true);
      expect(after.job?.lines).toContain("fetching the kit");
      expect(
        audit.some((l) => l.includes("started the install of the sidecar of plugin kit")),
      ).toBe(true);
      expect(
        audit.some((l) => l.includes("the install of the sidecar of plugin kit is done")),
      ).toBe(true);
    }, 60_000);

    test("wsbr_one_download_runs_at_a_time_and_cancel_keeps_nothing", async () => {
      const p = port([]);
      await trusted(p, "slowkit", true);
      const plan = ok(await p.sidecar("slowkit")).sidecar.plan;
      ok(await p.sidecarStart("slowkit", { plan, confirmed: true }, device));
      expect(await p.sidecarStart("slowkit", { plan, confirmed: true }, device)).toMatchObject({
        ok: false,
        status: 409,
        code: "install_running",
      });
      expect(
        await until(async () =>
          (ok(await p.sidecar("slowkit")).job?.lines ?? []).includes("fetching the kit"),
        ),
      ).toBe(true);
      expect(ok(await p.sidecarCancel("slowkit")).cancelled).toBe(true);
      expect(
        await until(async () => ok(await p.sidecar("slowkit")).job?.state === "cancelled"),
      ).toBe(true);
      expect(ok(await p.sidecar("slowkit")).sidecar.installed).toBe(false);
      // Nothing runs any more: a second cancel finds nothing.
      expect(ok(await p.sidecarCancel("slowkit")).cancelled).toBe(false);
    }, 60_000);

    test("wsbr_a_plugin_with_no_sidecar_has_nothing_to_download", async () => {
      const p = port([]);
      expect(await p.sidecar("nope")).toMatchObject({ ok: false, code: "plugin_not_found" });
    });
  },
);
