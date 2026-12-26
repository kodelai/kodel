/**
 * TASK-PGNM: how the bundled GitHub plugin reads the issues of a list. The pages GitHub names in its `link` header are
 * asked for at once and joined in their order; lists of the same set at the same moment share one read; the login of
 * the sign-in is kept a few minutes; and the first page of a list still reads GitHub anew (NXKZ).
 */
import { afterEach, describe, expect, test } from "bun:test";
import plugin from "../../../plugins/github/plugin";
import type { PluginTracker } from "../../pipeline-core/src/plugins/api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const API = "https://api.test";
const ISSUES = "/repos/acme/app/issues";

interface Fake {
  tracker: PluginTracker;
  /** A list with the caller's own signal, as one request of the node gives it. */
  listWith(filter: Record<string, unknown>, signal: AbortSignal): Promise<Listed>;
  /** `path?query` of every request. */
  seen: string[];
  /** The most reads of the issues that were under way at the same time. */
  peak(): number;
  issues: { number: number; title: string; state: "open" | "closed" }[];
}

/** A GitHub of `count` open issues, newest first, that pages them 100 a page and names the last page when `link`. */
function fake(count: number, o: { link?: boolean; delayMs?: number } = {}): Fake {
  const seen: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const issues = Array.from({ length: count }, (_, i) => ({
    number: count - i,
    title: `issue ${count - i}`,
    state: "open" as "open" | "closed",
  }));
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    seen.push(`${url.pathname}${url.search}`);
    const counted = url.pathname === ISSUES;
    if (counted) inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((r) => setTimeout(r, o.delayMs ?? 5));
      const json = (body: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json", ...headers },
        });
      if (url.pathname === "/user") return json({ login: "someone" });
      if (url.pathname === ISSUES) {
        const state = url.searchParams.get("state") ?? "open";
        const page = Number(url.searchParams.get("page") ?? "1");
        const list = issues.filter((i) => state === "all" || i.state === state);
        const last = Math.max(1, Math.ceil(list.length / 100));
        const at = (n: number) => {
          const u = new URL(url);
          u.searchParams.set("page", String(n));
          return u.href;
        };
        const link =
          o.link === true && last > 1
            ? { link: `<${at(Math.min(page + 1, last))}>; rel="next", <${at(last)}>; rel="last"` }
            : undefined;
        return json(
          list.slice((page - 1) * 100, page * 100).map((i) => ({ ...i, labels: [] })),
          link,
        );
      }
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    } finally {
      if (counted) inFlight -= 1;
    }
  }) as unknown as typeof fetch;
  let tracker: PluginTracker | undefined;
  plugin.setup({
    log: () => {},
    storageDir: "/nonexistent",
    tasks: { provide: (t: PluginTracker) => (tracker = t) },
    code: { provide: () => {} },
    tools: { handle: () => {}, result: (r: unknown) => r },
    checks: { handle: () => {} },
    steps: { define: () => {} },
  } as never);
  if (tracker === undefined) throw new Error("the plugin provided no tracker");
  const ctx = {
    options: { api_url: API },
    prefix: "GH-",
    project: { id: "p", repos: [{ name: "app", remotes: ["git@github.com:acme/app.git"] }] },
  };
  const t = tracker;
  const withCtx = new Proxy(t, {
    get(target, name) {
      const fn = (target as unknown as Record<string | symbol, unknown>)[name];
      if (typeof fn !== "function") return fn;
      return (...args: unknown[]) =>
        (fn as (...a: unknown[]) => unknown).call(target, ...args, {
          ...ctx,
          signal: new AbortController().signal,
        });
    },
  });
  const listWith = (filter: Record<string, unknown>, signal: AbortSignal) =>
    (t.list as unknown as (filter: unknown, ctx: unknown) => Promise<Listed>).call(t, filter, {
      ...ctx,
      signal,
    });
  return { tracker: withCtx, listWith, seen, peak: () => peak, issues };
}

type Listed = { tasks: { key: string }[]; next?: string; truncated: boolean };
// The proxy gives the call's ctx as the last argument, as the node does.
const list = (f: Fake, filter: Record<string, unknown>) =>
  (f.tracker.list as unknown as (filter: unknown) => Promise<Listed>)(filter);
const issueReads = (f: Fake) => f.seen.filter((s) => s.startsWith(`${ISSUES}?`));

describe("pgnm the GitHub plugin's reads", () => {
  test("pgnm_github_pages_are_asked_a_few_at_a_time", async () => {
    const f = fake(1050, { link: true });
    await list(f, { state: ["todo"], limit: 2000 });
    expect(issueReads(f)).toHaveLength(10);
    expect(f.peak()).toBeLessThanOrEqual(3);
  });

  test("pgnm_github_a_shared_read_outlives_the_caller_that_started_it", async () => {
    const f = fake(30, { delayMs: 40 });
    const first = new AbortController();
    const a = f.listWith({ state: ["todo"], limit: 50 }, first.signal);
    const b = list(f, { state: ["todo"], limit: 50 });
    first.abort(new Error("the page was closed"));
    await expect(a).rejects.toThrow("the page was closed");
    // the other caller still gets the read, and no second one was started
    expect((await b).tasks).toHaveLength(30);
    expect(issueReads(f)).toHaveLength(1);
  });

  test("pgnm_github_pages_named_by_link_are_read_at_once_in_order", async () => {
    const f = fake(450, { link: true });
    const got = await list(f, { state: ["todo"], limit: 1000 });
    expect(issueReads(f).map((s) => new URL(s, API).searchParams.get("page"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(f.peak()).toBeGreaterThan(1);
    // Oldest first, as the contract orders them: the same answer as page by page.
    expect(got.tasks.map((t) => t.key)).toEqual(
      Array.from({ length: 450 }, (_, i) => `GH-${i + 1}`),
    );
    expect(got.truncated).toBe(false);
  });

  test("pgnm_github_without_link_pages_one_after_another_as_before", async () => {
    const f = fake(250);
    const got = await list(f, { state: ["todo"], limit: 1000 });
    expect(issueReads(f)).toHaveLength(3);
    expect(f.peak()).toBe(1);
    expect(got.tasks).toHaveLength(250);
  });

  test("pgnm_github_past_the_limit_of_pages_is_truncated_as_before", async () => {
    const f = fake(1050, { link: true });
    const got = await list(f, { state: ["todo"], limit: 2000 });
    expect(issueReads(f)).toHaveLength(10);
    expect(got.truncated).toBe(true);
    expect(got.tasks).toHaveLength(1000);
  });

  test("pgnm_github_lists_at_the_same_moment_share_one_read", async () => {
    const f = fake(30, { delayMs: 30 });
    const [a, b] = await Promise.all([
      list(f, { state: ["todo"], limit: 50 }),
      list(f, { state: ["todo"], limit: 50 }),
    ]);
    expect(issueReads(f)).toHaveLength(1);
    expect(a.tasks).toEqual(b.tasks);
  });

  test("pgnm_github_first_page_after_a_read_still_reads_anew", async () => {
    const f = fake(2);
    await list(f, { state: ["todo"], limit: 50 });
    (f.issues[0] as { state: string }).state = "closed";
    const again = await list(f, { state: ["todo"], limit: 50 });
    expect(again.tasks.map((t) => t.key)).toEqual(["GH-1"]);
    expect(issueReads(f)).toHaveLength(2);
  });

  test("pgnm_github_login_of_the_sign_in_is_asked_once_for_lists_by_me", async () => {
    const f = fake(3);
    const mine = {
      state: ["todo", "done"],
      limit: 50,
      where: [{ field: "assignee", op: "is", values: ["@me"] }],
    };
    await list(f, mine);
    await list(f, mine);
    expect(f.seen.filter((s) => s === "/user")).toHaveLength(1);
    // Open and closed are read at once, each anew.
    expect(issueReads(f).filter((s) => s.includes("state=closed"))).toHaveLength(2);
    expect(issueReads(f).filter((s) => s.includes("state=open"))).toHaveLength(2);
  });
});
