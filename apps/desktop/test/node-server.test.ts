import { expect, test } from "bun:test";
import { type Fetch, NODE_API_HEADER, NODE_API_VERSION } from "@kodel-ai/node-client";
import { nodeSection, nodeSections } from "../../../packages/ui/src/settings-menu.ts";
import { probeNode } from "../src/node/api.ts";
import { NodeTransportError } from "../src/node/ipc-fetch.ts";
import { signInError } from "../src/node/server-sign-in.tsx";

/** Kodel Server as the shell carries it: `/v1` with its version, and no `/healthz` (a 404 without the header). */
function server(projects: { status: number; body: unknown }): { fetch: Fetch; asked: string[] } {
  const asked: string[] = [];
  const fetch: Fetch = async (input) => {
    const path = new URL(input).pathname;
    asked.push(path);
    if (!path.startsWith("/v1/")) return new Response("Not Found", { status: 404 });
    return new Response(JSON.stringify(projects.body), {
      status: projects.status,
      headers: { [NODE_API_HEADER]: NODE_API_VERSION, "content-type": "application/json" },
    });
  };
  return { fetch, asked };
}

test("a server is ready by its /v1 alone: it has no /healthz of a node", async () => {
  const s = server({ status: 200, body: { ok: true, projects: [] } });
  expect(await probeNode("http://127.0.0.1:3917", s.fetch, 1000, true, true)).toEqual({
    kind: "ready",
    where: "http://127.0.0.1:3917",
  });
  expect(s.asked).toEqual(["/v1/projects"]);
});

test("a 401 of a server is a sign-in that ended there, not a device to pair", async () => {
  const s = server({
    status: 401,
    body: { ok: false, code: "unauthorized", message: "this device was disconnected" },
  });
  const state = await probeNode("http://s", s.fetch, 1000, true, true);
  expect(state).toMatchObject({ kind: "error", code: "signed_out" });
  expect(state.kind === "error" && state.message).toContain("this device was disconnected");
});

test("the shell's SERVER_SIGNED_OUT (a refused renewal) is the same signed-out state", async () => {
  const refused: Fetch = async () => {
    throw new NodeTransportError(
      "SERVER_SIGNED_OUT",
      "the server no longer lets this app in: sign in again",
    );
  };
  expect(await probeNode("http://s", refused, 1000, true, true)).toMatchObject({
    kind: "error",
    code: "signed_out",
  });
});

test("a server of another API version says so before anything is shown", async () => {
  const other: Fetch = async () =>
    new Response(JSON.stringify({ ok: false, code: "unknown_api_version" }), {
      status: 404,
      headers: { [NODE_API_HEADER]: "2" },
    });
  expect(await probeNode("http://s", other, 1000, true, true)).toEqual({
    kind: "api_mismatch",
    where: "http://s",
    got: "2",
  });
});

test("a server's settings are the app's own section only: the rest is its admin's, in its web", () => {
  expect(nodeSections(true, true, true).map((s) => s.id)).toEqual(["app"]);
  expect(nodeSections(false, true, true)).toEqual([]);
  expect(nodeSection("readiness", true, true)).toBe("app");
  expect(nodeSections(true, false, false).map((s) => s.id)).toContain("readiness");
});

test("a sign-in stopped by the person says nothing; the others say what to do", () => {
  expect(signInError({ code: "DECLINED", message: "the sign-in was stopped" })).toBeUndefined();
  expect(signInError({ code: "SERVER_SIGN_IN_REFUSED", message: "access_denied" })).toContain(
    "allow access",
  );
  expect(
    signInError({ code: "SERVER_SIGN_IN_FAILED", message: "https://x is not a Kodel Server" }),
  ).toBe("https://x is not a Kodel Server");
});
