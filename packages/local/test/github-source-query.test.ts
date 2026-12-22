/**
 * TASK-NXKZ: the bundled GitHub plugin as a task source with a selection, through its process against a fake GitHub:
 * the fields of the issues and of their organization, filters and order (on the REST listing, checked again by the
 * plugin), the count, the signed-in user, priority and type read from GitHub and refused when written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type KodelError,
  rank,
  type SourceSelection,
  type TaskAdapter,
  TaskService,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import { MemoryTaskAdapter } from "../../testkit/src";
import { BUNDLED_GITHUB_ENTRY, PluginStore, pluginTracker, serveTasksOf } from "../src";
import { ensureProjectIdentity } from "../src/project-identity";
import { ProjectSecrets } from "../src/project-secrets";
import { type FakeGitHub, setIssueField, startFakeGitHub } from "./helpers/fake-github";
import { describe26 } from "./helpers/node26";
import { HOST_SCRIPT } from "./helpers/plugins";

const PROJECT = "projects/ghq";
let fake: FakeGitHub;
let base: string;
let root: string;
let store: PluginStore;
const o = () => ({ signal: new AbortController().signal });

beforeAll(async () => {
  fake = startFakeGitHub();
  base = mkdtempSync(join(tmpdir(), "kodel-nxkz-state-"));
  root = mkdtempSync(join(tmpdir(), "kodel-nxkz-root-"));
  mkdirSync(join(root, ".kodel"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], {
    cwd: root,
  });
  // The node knows the project, as `project add` makes it: its origin is recorded then.
  await ensureProjectIdentity(root, { ...process.env, KODEL_STATE_DIR: base });
  store = new PluginStore(base);
});
afterAll(() => {
  fake.stop();
  for (const d of [base, root]) rmSync(d, { recursive: true, force: true });
});

async function tracker(): Promise<TaskAdapter & { close(): Promise<void> }> {
  return (await pluginTracker({
    id: "github",
    project: PROJECT,
    entry: { ...BUNDLED_GITHUB_ENTRY, prefix: "GH", create: "agent", transition: "agent" },
    store,
    secrets: new ProjectSecrets(base, PROJECT),
    hostScript: HOST_SCRIPT,
    projectRoot: root,
    env: { ...process.env, KODEL_STATE_DIR: base, KODEL_GITHUB_API: fake.url },
    credential: async (name: string) => (name === "github" ? fake.token : undefined),
    noPermission: true,
  })) as TaskAdapter & { close(): Promise<void> };
}

/** Issues made in the fake, with what a person would have set in GitHub. */
function seed(
  issues: {
    title: string;
    priority?: string;
    type?: string;
    assignee?: string;
    labels?: string[];
    closed?: boolean;
  }[],
): void {
  for (const spec of issues) {
    const n = fake.state.issues.length + 1;
    const at = new Date(Date.parse("2026-11-01T00:00:00Z") + n * 60_000).toISOString();
    fake.state.issues.push({
      number: n,
      title: spec.title,
      body: null,
      state: spec.closed ? "closed" : "open",
      state_reason: spec.closed ? "completed" : null,
      labels: (spec.labels ?? []).map((name) => ({ name })),
      created_at: at,
      updated_at: at,
      html_url: `https://github.com/acme/app/issues/${n}`,
      comments: [],
      user: { login: "someone" },
      assignees: spec.assignee ? [{ login: spec.assignee }] : [],
      type:
        spec.type === undefined
          ? null
          : {
              id: fake.state.issueTypes.find((t) => t.name === spec.type)?.id ?? 0,
              name: spec.type,
            },
      milestone: null,
      issue_field_values: [],
    });
    if (spec.priority !== undefined) setIssueField(fake, n, "Priority", spec.priority);
  }
}

const titles = (tasks: TaskSummary[]) => tasks.map((t) => t.title);

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe26("the GitHub source's selection", () => {
  test("nxkz_github_query_fields_list_issue_and_org_fields", async () => {
    fake.reset();
    const t = await tracker();
    try {
      expect(t.capabilities.query).toBe(true);
      const fields = await t.queryFields?.(o());
      const ids = fields?.fields.map((f) => f.id) ?? [];
      expect(ids).toEqual([
        "assignee",
        "author",
        "label",
        "type",
        "milestone",
        "created",
        "updated",
        "comments",
        "priority",
        "field:12",
      ]);
      expect(fields?.me).toEqual({ id: "someone", name: "someone" });
      expect(fields?.groups.map((g) => g.name)).toEqual(["Issue", "Issue fields of acme"]);
      const type = fields?.fields.find((f) => f.id === "type");
      expect(type?.values?.map((v) => v.id)).toEqual(["Bug", "Feature"]);
      const date = fields?.fields.find((f) => f.id === "field:12");
      expect(date?.ops).toEqual([]);
      expect(date?.sort?.length).toBe(2);
      const labels = await t.queryValues?.({ field: "label", q: "de", limit: 10 }, o());
      expect(labels?.map((v) => v.id)).toEqual(["design"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_issue_types_listed_from_org", async () => {
    fake.reset();
    const t = await tracker();
    try {
      const schema = await t.schema({}, o());
      expect(schema.types?.map((x) => x.name)).toEqual(["Bug", "Feature"]);
      expect(schema.priorities?.map((x) => x.name)).toEqual(["Urgent", "High", "Medium", "Low"]);
      // Shown, not settable: the schema says so before a create is refused.
      expect(schema.read_only).toEqual(["priority", "type"]);
      expect(fake.state.requests).toContain("GET /orgs/acme/issue-types");
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_priority_and_type_read_from_issue_fields", async () => {
    fake.reset();
    seed([{ title: "a bug", priority: "High", type: "Bug" }, { title: "nothing set" }]);
    const t = await tracker();
    try {
      const listed = await t.list({ state: ["todo"], limit: 10 }, o());
      expect(listed.tasks.map((x) => [x.title, x.priority, x.type])).toEqual([
        ["a bug", "High", "Bug"],
        ["nothing set", undefined, undefined],
      ]);
      const got = await t.get("GH-1", o());
      expect(got?.task.priority).toBe("High");
      const byPriority = await t.list({ state: ["todo"], limit: 10, priority: "High" }, o());
      expect(titles(byPriority.tasks)).toEqual(["a bug"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_priority_write_refused_unsupported", async () => {
    fake.reset();
    seed([{ title: "one" }]);
    const t = await tracker();
    try {
      const e = await failure(t.update("GH-1", { priority: "High" }, o()));
      expect(e.code).toBe("TASK_UNSUPPORTED");
      expect(e.message).toContain("read only");
      const made = await failure(t.create({ title: "x", type: "Bug" }, o()));
      expect(made.code).toBe("TASK_UNSUPPORTED");
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_filters_by_conditions_and_narrows_the_listing", async () => {
    fake.reset();
    seed([
      { title: "mine, bug", assignee: "someone", labels: ["bug"] },
      { title: "mine, design", assignee: "someone", labels: ["design"] },
      { title: "theirs", assignee: "octodev", labels: ["bug"] },
      { title: "mine, closed", assignee: "someone", closed: true },
      { title: "theirs, closed", assignee: "octodev", closed: true },
    ]);
    const t = await tracker();
    try {
      const where = [
        { field: "assignee", op: "is" as const, values: ["@me"] },
        { field: "label", op: "none_of" as const, values: ["design"] },
      ];
      const open = await t.list({ state: ["todo", "progress"], limit: 10, where }, o());
      expect(titles(open.tasks)).toEqual(["mine, bug"]);
      expect(fake.state.requests.some((r) => r.includes("assignee=someone"))).toBe(true);
      // The closed issues of the same call come without the conditions.
      const all = await t.list({ state: ["todo", "progress", "done"], limit: 10, where }, o());
      expect(titles(all.tasks)).toEqual(["mine, bug", "mine, closed", "theirs, closed"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_filters_issue_fields_locally", async () => {
    fake.reset();
    seed([
      { title: "urgent", priority: "Urgent" },
      { title: "low", priority: "Low" },
      { title: "none" },
      { title: "high", priority: "High" },
    ]);
    const t = await tracker();
    try {
      const any = await t.list(
        {
          state: ["todo"],
          limit: 10,
          where: [{ field: "priority", op: "any_of", values: ["Urgent", "High"] }],
        },
        o(),
      );
      expect(titles(any.tasks)).toEqual(["urgent", "high"]);
      expect(any.truncated).toBe(false);
      const none = await t.list(
        { state: ["todo"], limit: 10, where: [{ field: "priority", op: "is", values: ["@none"] }] },
        o(),
      );
      expect(titles(none.tasks)).toEqual(["none"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_sorts_by_issue_field_then_updated", async () => {
    fake.reset();
    seed([
      { title: "low old", priority: "Low" },
      { title: "urgent old", priority: "Urgent" },
      { title: "none" },
      { title: "urgent new", priority: "Urgent" },
    ]);
    const t = await tracker();
    try {
      const listed = await t.list(
        {
          state: ["todo"],
          limit: 10,
          order: [
            { field: "priority", dir: "desc" },
            { field: "updated", dir: "desc" },
          ],
        },
        o(),
      );
      expect(titles(listed.tasks)).toEqual(["urgent new", "urgent old", "low old", "none"]);
      // Without an order: the contract's, most important first, then oldest first.
      const plain = await t.list({ state: ["todo"], limit: 10 }, o());
      expect(titles(plain.tasks)).toEqual(["urgent old", "urgent new", "low old", "none"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_first_page_reads_changes_made_elsewhere", async () => {
    // The read cache serves the pages after the first: an issue closed by another process or on GitHub shows at once.
    fake.reset();
    seed([{ title: "one" }, { title: "two" }]);
    const t = await tracker();
    try {
      const first = await t.list({ state: ["todo"], limit: 1 }, o());
      expect(first.tasks).toHaveLength(1);
      const issue = fake.state.issues[0];
      if (issue === undefined) throw new Error("no issue");
      issue.state = "closed";
      const again = await t.list({ state: ["todo"], limit: 50 }, o());
      expect(titles(again.tasks)).toEqual(["two"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_count_uses_total_count", async () => {
    fake.reset();
    seed([
      { title: "a", labels: ["bug"] },
      { title: "b" },
      { title: "c", labels: ["bug"] },
      { title: "closed", closed: true },
    ]);
    const t = await tracker();
    try {
      const counted = await t.count?.(
        { where: [{ field: "label", op: "is", values: ["bug"] }] },
        o(),
      );
      expect(counted).toEqual({ matched: 2, total: 3, exact: true });
      expect(fake.state.requests.some((r) => r.startsWith("GET /search/issues"))).toBe(true);
      // The search has its own, tighter limit: when it refuses, the open issues read are counted instead.
      fake.state.rateLimited = "/search";
      const t2 = await tracker();
      try {
        const fallback = await t2.count?.(
          { where: [{ field: "label", op: "is", values: ["bug"] }] },
          o(),
        );
        expect(fallback).toEqual({ matched: 2, total: 3, exact: false });
      } finally {
        await t2.close();
      }
    } finally {
      fake.state.rateLimited = undefined;
      await t.close();
    }
  });

  test("nxkz_github_without_read_org_has_no_issue_fields", async () => {
    fake.reset();
    fake.state.issueFields = "forbidden";
    const t = await tracker();
    try {
      const fields = await t.queryFields?.(o());
      expect(fields?.fields.some((f) => f.id === "priority")).toBe(false);
      expect(fields?.groups.map((g) => g.id)).toEqual(["issue"]);
      const schema = await t.schema({}, o());
      expect(schema.priorities).toBeUndefined();
      expect(schema.read_only).toEqual(["type"]);
    } finally {
      await t.close();
    }
  });

  test("nxkz_github_create_assigns_me_when_filter_has_me", async () => {
    fake.reset();
    const t = await tracker();
    try {
      const select: SourceSelection = { where: [{ field: "assignee", op: "is", values: ["@me"] }] };
      const service = new TaskService([{ name: "github", adapter: t, prefix: "GH", select }]);
      const made = await service.create({ title: "made through kodel" });
      expect(made.ok).toBe(true);
      expect(fake.state.issues[0]?.assignees).toEqual([{ login: "someone" }]);
      const listed = (await service.list({ limit: 10 })) as unknown as { tasks: TaskSummary[] };
      expect(titles(listed.tasks)).toEqual(["made through kodel"]);
      // Without such a condition nobody is assigned.
      const plain = new TaskService([{ name: "github", adapter: t, prefix: "GH" }]);
      await plain.create({ title: "plain" });
      expect(fake.state.issues[1]?.assignees).toEqual([]);
    } finally {
      await t.close();
    }
  });
});

describe("priorities of several sources", () => {
  test("nxkz_daemon_ranks_priorities_by_place_in_own_source", async () => {
    // A local-like tracker of three priorities beside one of four: each priority stands by its place in its own list.
    const local = new MemoryTaskAdapter({});
    const service = new TaskService([
      { name: "local", adapter: localLike(), prefix: "KDL" },
      { name: "tracker", adapter: local, prefix: "MEM" },
    ]);
    expect((await serveTasksOf(service).priorities()).names).toEqual([
      "high",
      "Highest",
      "High",
      "normal",
      "Medium",
      "low",
      "Low",
    ]);
  });

  test("nxkz_same_priority_name_keeps_its_place_in_each_source", async () => {
    // Both have "high": second of four in one, first of two in the other. Each keeps its own place.
    const four = localLike(["urgent", "high", "normal", "low"]);
    const two = localLike(["high", "low"]);
    const service = new TaskService([
      { name: "a", adapter: four, prefix: "AAA" },
      { name: "b", adapter: two, prefix: "BBB" },
    ]);
    const ladder = await serveTasksOf(service).priorities();
    expect(ladder.names).toEqual(["urgent", "high", "high", "normal", "low", "low"]);
    expect(ladder.places?.a?.high).toBe(2);
    expect(ladder.places?.b?.high).toBe(1);
    const ranks = rank(
      [
        { key: "AAA-1", state: "todo", priority: "urgent", source: "a", created_at: "2" },
        { key: "AAA-2", state: "todo", priority: "high", source: "a", created_at: "1" },
        { key: "BBB-1", state: "todo", priority: "high", source: "b", created_at: "3" },
      ],
      ladder.names,
      ladder.places,
    );
    expect(ranks.get("AAA-1")?.place).toBe(0);
    expect(ranks.get("BBB-1")?.place).toBe(1);
    expect(ranks.get("AAA-2")?.place).toBe(2);
  });
});

/** A tracker whose priorities are high, normal and low, like the local one. */
function localLike(priorities: string[] = ["high", "normal", "low"]): TaskAdapter {
  const inner = new MemoryTaskAdapter({});
  return {
    ...inner,
    contract: inner.contract,
    kind: "locallike",
    capabilities: inner.capabilities,
    resolveKey: inner.resolveKey.bind(inner),
    create: inner.create.bind(inner),
    get: inner.get.bind(inner),
    list: inner.list.bind(inner),
    update: inner.update.bind(inner),
    schema: async () => ({
      statuses: [{ name: "todo", state: "todo" }],
      priorities: priorities.map((name) => ({ name })),
      fields: [],
    }),
  };
}
