// A workspace's sidecar in the manifest (`sidecar.scope`, `sidecar.lifetime`), a plugin's options on a step
// (`step_options`), and the pipeline's blocks that set them (`defaults.plugins`, a step's `plugins`).
import { describe, expect, test } from "bun:test";
import { parsePipeline, pluginOptionsOfStep, pluginsOfStep } from "../src";
import { parseManifest, SIDECAR_LIFETIME_DEFAULT } from "../src/plugins";

const manifest = (sidecar: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "browser",
    api: 1,
    version: "0.1.0",
    permissions: { sidecar: true },
    tools: [
      {
        name: "navigate",
        description: "go",
        input: { type: "object", properties: {} },
        runs_in: "sidecar",
      },
    ],
    sidecar: { entry: "sidecar.ts", sandbox: { none: {} }, ...sidecar },
    ...extra,
  });

const refused = (text: string): string[] => {
  try {
    parseManifest(text);
    return [];
  } catch (e) {
    return ((e as { details?: { issues?: string[] } }).details?.issues ?? []) as string[];
  }
};

describe("wsbr a workspace's sidecar and a plugin's options on a step", () => {
  test("wsbr_a_manifest_names_a_workspace_scope_and_its_lifetime", () => {
    const m = parseManifest(
      manifest({
        scope: "workspace",
        lifetime: { idle_stop_s: 600, keep_while: ["session", "held"] },
      }),
    );
    expect(m.sidecar?.scope).toBe("workspace");
    expect(m.sidecar?.lifetime).toEqual({
      start: "on_call",
      idle_stop_s: 600,
      keep_while: ["session", "held"],
    });
    // A lifetime takes the defaults for what it does not name.
    expect(parseManifest(manifest({ scope: "workspace", lifetime: {} })).sidecar?.lifetime).toEqual(
      SIDECAR_LIFETIME_DEFAULT,
    );
    expect(refused(manifest({ scope: "machine" })).join()).toContain("sidecar.scope");
    expect(refused(manifest({ lifetime: {} })).join()).toContain("workspace's sidecar");
    expect(
      refused(manifest({ scope: "workspace", lifetime: { idle_stop_s: 5 } })).join(),
    ).toContain("idle_stop_s");
    expect(
      refused(manifest({ scope: "workspace", lifetime: { keep_while: ["forever"] } })).join(),
    ).toContain("keep_while");
  });

  test("wsbr_step_options_take_plain_values_only", () => {
    const m = parseManifest(
      manifest(
        {},
        {
          step_options: {
            type: "object",
            properties: {
              context: { type: "string", enum: ["shared", "fresh"], default: "shared" },
            },
          },
        },
      ),
    );
    expect(m.step_options?.properties?.context).toBeDefined();
    const secret = manifest(
      {},
      { step_options: { type: "object", properties: { key: { type: "string", secret: true } } } },
    );
    expect(refused(secret).length).toBeGreaterThan(0);
  });

  test("wsbr_a_pipeline_sets_plugin_options_for_every_step_and_one_step_over_them", () => {
    const spec = parsePipeline(`name: shop
defaults:
  plugins:
    browser: { context: shared, width: 1280 }
nodes:
  - slug: export
    kind: agent
    prompt: Export the orders.
  - slug: login
    kind: agent
    prompt: Sign in from nothing.
    plugins:
      browser: { context: fresh }
edges:
  - { from: export, to: login }
`);
    expect(pluginOptionsOfStep(spec, "export", "browser")).toEqual({
      context: "shared",
      width: 1280,
    });
    expect(pluginOptionsOfStep(spec, "login", "browser")).toEqual({
      context: "fresh",
      width: 1280,
    });
    expect(pluginsOfStep(spec, "login")).toEqual({ browser: { context: "fresh", width: 1280 } });
    expect(pluginOptionsOfStep(spec, "export", "github")).toEqual({});
    expect(() =>
      parsePipeline(`name: bad
nodes:
  - slug: a
    kind: agent
    prompt: x
    plugins:
      Browser!: {}
`),
    ).toThrow();
  });
});
