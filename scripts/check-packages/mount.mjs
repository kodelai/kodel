// Mounts the run screen of the packed `@kodel-ai/ui` in a DOM (happy-dom), as a page of another host would: its own
// client of a fake `/v1` (a bearer token, another origin) and no platform. Passes when the run's gate is on screen.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "https://web.server.test/runs/r1" });

const { createNodeClient } = await import("@kodel-ai/node-client");
const { RunScreen, mountScreen } = await import("@kodel-ai/ui");
const { h } = await import("preact");

const BASE = "https://api.server.test";
const TOKEN = "kdt_check";
const now = Date.now();

const session = {
  id: "r1",
  title: "Say hello",
  pipeline: "feature",
  status: "waiting",
  need: "gate",
  step: "review",
  since: now - 60_000,
  decisions: [
    { kind: "gate", node: "review", attempt: 1, prompt: "Ship it?", command: "kodel gate r1" },
  ],
};
const run = {
  runId: "r1",
  pipelineName: "feature",
  status: "waiting",
  steps: [
    { slug: "plan", name: "Plan", status: "done", attempt: 1, holder: null },
    {
      slug: "review",
      name: "Review",
      status: "waiting",
      attempt: 1,
      holder: { kind: "human", roles: [] },
    },
  ],
};

/** The answers of the fake host, by path (the query dropped). */
const answers = {
  "/v1/projects": {
    ok: true,
    projects: [
      { id: "other", uuid: "u0", state: "active", repositories: [] },
      { id: "app", uuid: "u1", state: "active", repositories: [] },
    ],
  },
  "/v1/projects/app/me": {
    ok: true,
    device: { id: "d", name: "browser" },
    project: "app",
    source: "project",
    canDecide: true,
    canComment: true,
    canAsk: true,
    canCommentTask: true,
    canCreateTask: true,
    canCancel: true,
    canStartTask: true,
    canStopAgent: true,
    canChat: true,
  },
  "/v1/projects/app/runs": { ok: true, proposals: 0, sessions: [session] },
  "/v1/projects/app/runs/r1/feed": { ok: true, run, start: null, events: [], turns: [] },
  "/v1/projects/app/runs/r1": {
    ok: true,
    detail: {
      kind: "gate",
      node: "review",
      attempt: 1,
      position: "gate 1 of 1",
      prompt: "Ship it?",
      visits: [],
      checks: [],
      changedAfterChecks: [],
      journal: [],
      freshness: "fresh",
    },
  },
  "/v1/inbox": { ok: true, entries: [] },
  "/v1/managers": { ok: true, managers: [] },
};

const asked = [];
const fetch = async (url, init) => {
  const u = new URL(url);
  if (u.origin !== BASE) throw new Error(`a call left the host: ${url}`);
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`)
    throw new Error(`a call without the token: ${url}`);
  asked.push(`${init?.method ?? "GET"} ${u.pathname}`);
  const body = answers[u.pathname];
  if (body !== undefined) return Response.json(body);
  // The streams stay open and quiet; what the fake host does not serve, it refuses as an older host would.
  if (u.pathname.endsWith("/events")) return new Response(new ReadableStream({ start() {} }));
  return Response.json({ ok: false, code: "not_found", message: "Not here." }, { status: 404 });
};

const box = document.createElement("div");
document.body.appendChild(box);
const client = createNodeClient({ baseUrl: BASE, auth: { kind: "bearer", token: TOKEN }, fetch });
const unmount = mountScreen(box, h(RunScreen, { project: "app", runId: "r1" }), { client });

const deadline = Date.now() + 10_000;
const gateShown = () => box.textContent.includes("Ship it?") || box.textContent.includes("Approve");
while (!gateShown() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
const text = box.textContent.replace(/\s+/g, " ").trim();
console.log(`asked: ${[...new Set(asked)].join(", ")}`);
console.log(`screen: ${text.slice(0, 300)}`);
if (!gateShown()) {
  console.error("the run's gate did not show");
  process.exit(1);
}
if (box.querySelector(".ws-hosted") === null) throw new Error("the screen has no hosted box");
if (box.querySelector("#tf-run-toggle") !== null)
  throw new Error("a hosted screen offers the run's window, which it does not have");
if (localStorage.getItem("kodel.project") !== null)
  throw new Error("a hosted screen remembered the project in the page's storage");
unmount();
await GlobalRegistrator.unregister();
console.log("the run screen shows its gate");
process.exit(0);
