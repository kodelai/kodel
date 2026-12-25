/**
 * A fake GitHub API for the tests of the bundled GitHub plugin: issues and their comments, pull requests, check runs,
 * commit statuses, branch protection, rulesets, Actions runs and job logs, and the one GraphQL mutation the plugin
 * sends. It accepts only `Bearer <token>` with the current `token`, so a test can sign the node in again.
 */

type Json = Record<string, unknown>;

export interface FakeIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: { name: string }[];
  created_at: string;
  updated_at: string;
  html_url: string;
  pull_request?: Json;
  comments: { id: number; body: string; created_at: string; user: { login: string } }[];
  user?: { login: string };
  assignees?: { login: string }[];
  type?: { id: number; name: string } | null;
  milestone?: { number: number; title: string } | null;
  /** As GitHub answers them: `{ issue_field_id, issue_field_name, data_type, value, single_select_option }`. */
  issue_field_values?: Json[];
}

/** An issue field of the organization, as `GET /orgs/{org}/issue-fields` answers it. */
export interface FakeIssueField {
  id: number;
  name: string;
  data_type: "single_select" | "multi_select" | "text" | "number" | "date";
  options: { id: number; name: string }[] | null;
}

export interface FakePull {
  number: number;
  node_id: string;
  title: string;
  body: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  draft: boolean;
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  mergeable: boolean | null;
  html_url: string;
  requested_reviewers?: { login: string }[];
  additions?: number;
  deletions?: number;
  changed_files?: number;
  commits?: number;
}

export interface FakeGitHubState {
  owner: string;
  repo: string;
  defaultBranch: string;
  issues: FakeIssue[];
  pulls: FakePull[];
  checkRuns: Record<string, Json[]>;
  statuses: Record<string, Json[]>;
  /** Branch -> required contexts; a branch absent is not protected; `forbidden` answers 403. */
  protection: Record<string, string[] | "forbidden">;
  rules: Record<string, string[]>;
  workflowRuns: Record<string, Json[]>;
  jobLogs: Record<string, string>;
  reruns: string[];
  /** The reviews of a pull request, by its number, as GitHub lists them. */
  reviews: Record<number, { user: { login: string }; state: string }[]>;
  /** The job logs are behind a redirect to the log storage (as on github.com), served there without a sign-in. */
  logRedirect?: boolean;
  /** A path prefix that answers 403 with a used-up rate limit. */
  rateLimited?: string;
  /** The answer of the merge endpoint, when a test wants another than a merge. */
  mergeAnswer?: { status: number; body: Json };
  /** The organization's issue types and issue fields; `forbidden` answers 403 (a sign-in without read:org). */
  issueTypes: { id: number; name: string; description: string | null; is_enabled: boolean }[];
  issueFields: FakeIssueField[] | "forbidden";
  /** The users an issue may be assigned to, and the repository's labels and milestones. */
  assignable: string[];
  repoLabels: string[];
  milestones: { number: number; title: string }[];
  requests: string[];
}

/** Set the value of an issue field on an issue, as the window of GitHub would. */
export function setIssueField(
  fake: FakeGitHub,
  number: number,
  field: string,
  value: string,
): void {
  const fields = fake.state.issueFields;
  if (fields === "forbidden") throw new Error("the fields are forbidden");
  const def = fields.find((f) => f.name === field);
  const issue = fake.state.issues.find((i) => i.number === number);
  if (def === undefined || issue === undefined) throw new Error(`no ${field} or #${number}`);
  const option = def.options?.find((o) => o.name === value);
  const entry: Json = {
    issue_field_id: def.id,
    issue_field_name: def.name,
    data_type: def.data_type,
    value,
    single_select_option: option === undefined ? null : { id: option.id, name: option.name },
  };
  issue.issue_field_values = [
    ...(issue.issue_field_values ?? []).filter((v) => v.issue_field_id !== def.id),
    entry,
  ];
}

export interface FakeGitHub {
  url: string;
  /** Answer one request as the server does: for a plugin run in this process (`createTestHost`). */
  handle(req: Request): Promise<Response>;
  token: string | undefined;
  state: FakeGitHubState;
  reset(): void;
  stop(): void;
}

const fresh = (): FakeGitHubState => ({
  owner: "acme",
  repo: "app",
  defaultBranch: "main",
  issues: [],
  pulls: [],
  checkRuns: {},
  statuses: {},
  protection: {},
  rules: {},
  workflowRuns: {},
  jobLogs: {},
  reruns: [],
  reviews: {},
  issueTypes: [
    { id: 1, name: "Bug", description: "Something is broken", is_enabled: true },
    { id: 2, name: "Feature", description: null, is_enabled: true },
    { id: 3, name: "Old", description: null, is_enabled: false },
  ],
  issueFields: [
    {
      id: 11,
      name: "Priority",
      data_type: "single_select",
      options: [
        { id: 111, name: "Urgent" },
        { id: 112, name: "High" },
        { id: 113, name: "Medium" },
        { id: 114, name: "Low" },
      ],
    },
    { id: 12, name: "Target date", data_type: "date", options: null },
    { id: 13, name: "Notes", data_type: "text", options: null },
  ],
  assignable: ["someone", "octodev"],
  repoLabels: ["bug", "design", "wontfix"],
  milestones: [{ number: 1, title: "Beta" }],
  requests: [],
});

let clock = Date.parse("2026-12-01T00:00:00Z");
const now = (): string => {
  clock += 1000;
  return new Date(clock).toISOString();
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

const notFound = () => json(404, { message: "Not Found" });

/** `serve: false`: no server, only `handle` (a plugin run in this process; no port to open). */
export function startFakeGitHub(o: { serve?: boolean } = {}): FakeGitHub {
  const fake: FakeGitHub = {
    url: "",
    handle: async () => notFound(),
    token: "gho_first_token_value",
    state: fresh(),
    reset() {
      fake.state = fresh();
    },
    stop() {
      server?.stop(true);
    },
  };

  const issueOut = (i: FakeIssue) => {
    const { comments, ...rest } = i;
    return { ...rest, comments: comments.length };
  };

  const handle = async (req: Request): Promise<Response> => {
    const s = fake.state;
    const url = new URL(req.url);
    const path = url.pathname;
    s.requests.push(`${req.method} ${path}${url.search}`);
    // The log storage a job's log redirects to: a signed address of its own, no sign-in.
    const stored = /^\/logs\/(\d+)$/.exec(path);
    if (stored && req.method === "GET") {
      const log = s.jobLogs[stored[1] as string];
      return log === undefined
        ? notFound()
        : new Response(log, { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (fake.token === undefined || req.headers.get("authorization") !== `Bearer ${fake.token}`) {
      return json(401, { message: "Bad credentials" });
    }
    if (s.rateLimited && path.startsWith(s.rateLimited)) {
      return json(
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-remaining": "0",
          "retry-after": "42",
        },
      );
    }
    const body = req.method === "GET" ? undefined : ((await req.json().catch(() => ({}))) as Json);
    if (path === "/graphql") {
      const id = (body?.variables as Json | undefined)?.id;
      const pr = s.pulls.find((p) => p.node_id === id);
      if (!pr) return json(200, { errors: [{ message: "Could not resolve to a node" }] });
      pr.draft = false;
      return json(200, {
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }
    // The sign-in is the one who writes the comments (and so the marks of runs).
    if (path === "/user" && req.method === "GET") return json(200, { login: "someone" });
    if (path === `/orgs/${s.owner}/issue-types` && req.method === "GET") {
      return json(200, s.issueTypes);
    }
    if (path === `/orgs/${s.owner}/issue-fields` && req.method === "GET") {
      if (s.issueFields === "forbidden") return json(403, { message: "Must have admin rights" });
      return json(200, s.issueFields);
    }
    if (path === "/search/issues" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      if (q !== `repo:${s.owner}/${s.repo} is:issue is:open`) {
        return json(422, { message: "Validation Failed" });
      }
      return json(200, {
        total_count: s.issues.filter((i) => i.state === "open").length,
        incomplete_results: false,
        items: [],
      });
    }
    const prefix = `/repos/${s.owner}/${s.repo}`;
    if (!path.startsWith(prefix)) return notFound();
    const rest = path.slice(prefix.length);
    const page = Number(url.searchParams.get("page") ?? "1");
    const per = Number(url.searchParams.get("per_page") ?? "30");
    const paged = <T>(items: T[]): T[] => items.slice((page - 1) * per, page * per);

    if (rest === "" && req.method === "GET") {
      return json(200, {
        full_name: `${s.owner}/${s.repo}`,
        default_branch: s.defaultBranch,
        has_issues: true,
      });
    }

    // ── issues
    if (rest === "/issues" && req.method === "POST") {
      const n = s.issues.length + s.pulls.length + 1;
      const at = now();
      const issue: FakeIssue = {
        number: n,
        title: String(body?.title ?? ""),
        body: typeof body?.body === "string" ? body.body : null,
        state: "open",
        state_reason: null,
        labels: Array.isArray(body?.labels)
          ? (body.labels as string[]).map((name) => ({ name }))
          : [],
        created_at: at,
        updated_at: at,
        html_url: `https://github.com/${s.owner}/${s.repo}/issues/${n}`,
        comments: [],
        user: { login: "someone" },
        assignees: Array.isArray(body?.assignees)
          ? (body.assignees as string[]).map((login) => ({ login }))
          : [],
        type: null,
        milestone: null,
        issue_field_values: [],
      };
      s.issues.push(issue);
      return json(201, issueOut(issue));
    }
    if (rest === "/issues" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const p = url.searchParams;
      const assignee = p.get("assignee");
      const creator = p.get("creator");
      const labels = p.get("labels")?.split(",") ?? [];
      const milestone = p.get("milestone");
      const type = p.get("type");
      const list = s.issues
        .filter((i) => state === "all" || i.state === state)
        .filter(
          (i) =>
            (assignee === null ||
              (assignee === "none"
                ? (i.assignees ?? []).length === 0
                : (i.assignees ?? []).some((a) => a.login === assignee))) &&
            (creator === null || i.user?.login === creator) &&
            labels.every((l) => i.labels.some((x) => x.name === l)) &&
            (milestone === null ||
              (milestone === "none" ? !i.milestone : String(i.milestone?.number) === milestone)) &&
            (type === null || (type === "none" ? !i.type : i.type?.name === type)),
        )
        .sort((a, b) => a.number - b.number);
      return json(200, paged(list).map(issueOut));
    }
    if (rest === "/assignees" && req.method === "GET") {
      return json(
        200,
        s.assignable.map((login) => ({ login })),
      );
    }
    if (rest === "/labels" && req.method === "GET") {
      return json(
        200,
        s.repoLabels.map((name) => ({ name, description: null })),
      );
    }
    if (rest === "/milestones" && req.method === "GET") return json(200, s.milestones);
    let m = /^\/issues\/(\d+)$/.exec(rest);
    if (m) {
      const issue = s.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) return notFound();
      if (req.method === "GET") return json(200, issueOut(issue));
      if (req.method === "PATCH") {
        if (typeof body?.title === "string") issue.title = body.title;
        if (typeof body?.body === "string") issue.body = body.body === "" ? null : body.body;
        if (body?.state === "open" || body?.state === "closed") {
          issue.state = body.state;
          issue.state_reason =
            body.state === "closed" ? String(body.state_reason ?? "completed") : "reopened";
        }
        if (Array.isArray(body?.labels)) {
          issue.labels = (body.labels as string[]).map((name) => ({ name }));
        }
        issue.updated_at = now();
        return json(200, issueOut(issue));
      }
    }
    m = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (m) {
      const issue = s.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) return notFound();
      if (req.method === "GET") return json(200, paged(issue.comments));
      const comment = {
        id: issue.comments.length + 1,
        body: String(body?.body ?? ""),
        created_at: now(),
        user: { login: "someone" },
      };
      issue.comments.push(comment);
      issue.updated_at = comment.created_at;
      return json(201, comment);
    }

    // ── pull requests
    if (rest === "/pulls" && req.method === "GET") {
      const head = url.searchParams.get("head");
      const state = url.searchParams.get("state") ?? "open";
      const list = s.pulls.filter(
        (p) =>
          (state === "all" || p.state === state) &&
          (head === null || `${s.owner}:${p.head.ref}` === head),
      );
      if (state === "all") list.reverse();
      return json(200, list);
    }
    if (rest === "/pulls" && req.method === "POST") {
      const head = String(body?.head ?? "");
      if (s.pulls.some((p) => p.state === "open" && p.head.ref === head)) {
        return json(422, { message: "Validation Failed: A pull request already exists" });
      }
      const n = s.issues.length + s.pulls.length + 1;
      const pr: FakePull = {
        number: n,
        node_id: `PR_${n}`,
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
        head: { ref: head, sha: "a".repeat(40) },
        base: { ref: String(body?.base ?? s.defaultBranch) },
        draft: body?.draft === true,
        state: "open",
        merged: false,
        merged_at: null,
        merge_commit_sha: null,
        mergeable: null,
        html_url: `https://github.com/${s.owner}/${s.repo}/pull/${n}`,
      };
      s.pulls.push(pr);
      return json(201, pr);
    }
    m = /^\/pulls\/(\d+)$/.exec(rest);
    if (m && req.method === "GET") {
      const pr = s.pulls.find((p) => p.number === Number(m?.[1]));
      return pr ? json(200, pr) : notFound();
    }
    if (m && req.method === "PATCH") {
      const pr = s.pulls.find((p) => p.number === Number(m?.[1]));
      if (!pr) return notFound();
      if (typeof body?.title === "string") pr.title = body.title;
      if (typeof body?.body === "string") pr.body = body.body;
      return json(200, pr);
    }
    m = /^\/pulls\/(\d+)\/reviews$/.exec(rest);
    if (m && req.method === "GET") return json(200, paged(s.reviews[Number(m[1])] ?? []));
    m = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (m && req.method === "PUT") {
      const pr = s.pulls.find((p) => p.number === Number(m?.[1]));
      if (!pr) return notFound();
      if (s.mergeAnswer) return json(s.mergeAnswer.status, s.mergeAnswer.body);
      if (body?.sha !== pr.head.sha) {
        return json(409, { message: "Head branch was modified. Review and try the merge again." });
      }
      pr.state = "closed";
      pr.merged = true;
      pr.merged_at = now();
      pr.merge_commit_sha = "c".repeat(40);
      return json(200, { merged: true, sha: pr.merge_commit_sha, message: "Pull Request merged" });
    }

    // ── commits, checks, protection
    m = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(rest);
    if (m)
      return json(
        200,
        s.pulls.filter((p) => p.head.sha === m?.[1]),
      );
    m = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest);
    if (m) {
      const runs = s.checkRuns[m[1] as string] ?? [];
      return json(200, { total_count: runs.length, check_runs: paged(runs) });
    }
    m = /^\/commits\/([0-9a-f]{40})\/status$/.exec(rest);
    if (m) return json(200, { state: "pending", statuses: s.statuses[m[1] as string] ?? [] });
    m = /^\/branches\/([^/]+)\/protection\/required_status_checks$/.exec(rest);
    if (m) {
      const p = s.protection[decodeURIComponent(m[1] as string)];
      if (p === undefined) return json(404, { message: "Branch not protected" });
      if (p === "forbidden")
        return json(403, { message: "Resource not accessible by integration" });
      return json(200, { strict: false, contexts: p, checks: p.map((context) => ({ context })) });
    }
    m = /^\/rules\/branches\/([^/]+)$/.exec(rest);
    if (m) {
      const contexts = s.rules[decodeURIComponent(m[1] as string)] ?? [];
      return json(
        200,
        contexts.length === 0
          ? []
          : [
              {
                type: "required_status_checks",
                parameters: { required_status_checks: contexts.map((context) => ({ context })) },
              },
            ],
      );
    }

    // ── Actions
    if (rest === "/actions/runs" && req.method === "GET") {
      const runs = s.workflowRuns[url.searchParams.get("head_sha") ?? ""] ?? [];
      return json(200, { total_count: runs.length, workflow_runs: paged(runs) });
    }
    m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest);
    if (m && req.method === "POST") {
      s.reruns.push(m[1] as string);
      return json(201, {});
    }
    m = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest);
    if (m && s.logRedirect) {
      return new Response(null, {
        status: 302,
        headers: { location: `https://productionresultssa1.blob.core.windows.net/logs/${m[1]}` },
      });
    }
    if (m) {
      const log = s.jobLogs[m[1] as string];
      if (log === undefined) return notFound();
      return new Response(log, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return notFound();
  };

  const server =
    o.serve === false ? undefined : Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handle });
  fake.url = server === undefined ? "https://api.github.com" : `http://127.0.0.1:${server.port}`;
  fake.handle = handle;
  return fake;
}
