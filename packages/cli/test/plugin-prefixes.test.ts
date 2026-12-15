/** TASK-DRME: the spaces of a tracker one source holds, chosen from the window. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePlugin } from "../../local/test/helpers/plugins";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins } from "../src/web/plugins";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

/** A tracker of three spaces: it offers them to the form and knows nothing more. */
const SOURCE = `
const none = async () => undefined;
export default {
  setup(host) {
    host.tasks.provide({
      resolveKey: async (i) => (host.prefixes.some((p) => i.startsWith(p + "-")) ? i : undefined),
      schema: async () => ({ statuses: [], priorities: [], types: [], fields: [] }),
      create: none, get: none, update: none,
      list: async () => ({ tasks: [], truncated: false, problems: [] }),
      keyPrefixOptions: async () => [
        { id: "MDA", name: "MDA" },
        { id: "OSA", name: "MDA OSA" },
        { id: "bad space", name: "not a prefix" },
      ],
    });
  },
};
`;

let state: string;
let root: string;
let folder: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-prefixes-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-prefixes-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  folder = writePlugin(join(state, "plugins", "local", "trk"), "trk", SOURCE, {
    tasks: {
      capabilities: {
        subtasks: false,
        runs: "none",
        comment: "none",
        fields: false,
        priority: false,
        types: false,
        prefixes: true,
      },
    },
  });
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  const devices = new DeviceStore(join(state, "web"));
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: () => {},
    plugins: nodePlugins({
      base: state,
      env: { KODEL_STATE_DIR: state, HOME: process.env.HOME ?? "" },
      rootOf: async (id) => (id === "a" ? root : undefined),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const call = (method: string, path: string, body?: unknown) =>
    handler.handle({
      method,
      path,
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        cookie: `kodel_device=${paired?.credential ?? ""}`,
        ...(method === "GET"
          ? {}
          : { origin: `http://${HOST}`, "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  const plugin = async () =>
    ((
      bodyOf(await call("GET", "/v1/projects/a/plugins")).plugins as Record<string, unknown>[]
    )[0] ?? {}) as {
      state: string;
      key_prefixes?: string[];
      multi_prefix?: boolean;
      summary: { hashes: unknown };
    };
  const added = bodyOf(await call("POST", "/v1/projects/a/plugins", { folder }));
  expect(added.ok).toBe(true);
  const trust = async () =>
    expect(
      bodyOf(
        await call("POST", "/v1/projects/a/plugins/trk/trust", {
          hashes: (await plugin()).summary.hashes,
        }),
      ).ok,
    ).toBe(true);
  await trust();
  return { call, plugin, trust };
}

describe("TASK-DRME: the spaces of a source from the window", () => {
  test("drme_form_reads_the_spaces_and_saves_the_choice", async () => {
    const { call, plugin, trust } = await setup();
    expect((await plugin()).multi_prefix).toBe(true);
    expect((await plugin()).key_prefixes).toEqual(["TRK"]);
    const options = bodyOf(
      await call("POST", "/v1/projects/a/source-query/prefixes", { source: "trk" }),
    );
    // What is not a key prefix is left out.
    expect(options.options).toEqual([
      { id: "MDA", name: "MDA" },
      { id: "OSA", name: "MDA OSA" },
    ]);
    const saved = bodyOf(
      await call("POST", "/v1/projects/a/plugins/trk/prefixes", {
        prefix: "MDA",
        prefixes: ["OSA"],
      }),
    );
    expect(saved.ok).toBe(true);
    // The prefixes are part of what the person trusted: a third-party plugin is off until trusted again.
    expect((await plugin()).key_prefixes).toEqual(["MDA", "OSA"]);
    expect((await plugin()).state).toBe("changed");
    await trust();
    // Other changes of the source keep them.
    bodyOf(await call("POST", "/v1/projects/a/plugins/trk/options", { options: {} }));
    expect((await plugin()).key_prefixes).toEqual(["MDA", "OSA"]);
  });

  test("drme_a_prefix_of_another_source_is_refused_on_save", async () => {
    const { call, plugin } = await setup();
    const r = await call("POST", "/v1/projects/a/plugins/trk/prefixes", {
      prefix: "MDA",
      prefixes: ["TASK"],
    });
    expect(r.status).toBe(422);
    expect(String(bodyOf(r).message)).toContain(
      'the sources "local" and "trk" both have the prefix TASK',
    );
    expect((await plugin()).key_prefixes).toEqual(["TRK"]);
  });
});
