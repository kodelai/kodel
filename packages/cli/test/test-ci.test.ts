// The one retry of CI (scripts/test-ci.ts): it forgives a test that passes the second time, says which, and nothing else.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failedTests, planRetry } from "../../../scripts/test-ci";

const SCRIPT = join(import.meta.dir, "..", "..", "..", "scripts", "test-ci.ts");
const tops: string[] = [];
afterAll(() => {
  for (const top of tops) rmSync(top, { recursive: true, force: true });
});

/** The script over a folder with these test files. */
function ci(files: Record<string, string>) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "test-ci-")));
  tops.push(top);
  const suite = join(top, "suite");
  mkdirSync(suite);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(suite, name), text);
  const summary = join(top, "summary.md");
  writeFileSync(summary, "");
  const r = spawnSync("bun", [SCRIPT], {
    cwd: suite,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: summary,
      RUNNER_TEMP: top,
      MARK: join(top, "mark"),
    },
  });
  return { code: r.status, out: r.stdout + r.stderr, summary: readFileSync(summary, "utf8") };
}

const OK = `import { test } from "bun:test"; test("fine", () => {});`;
const BAD = `import { expect, test } from "bun:test"; test("broken", () => { expect(1).toBe(2); });`;
const FLAKY = `import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("a <b> & 'c'", () => {
  const seen = existsSync(process.env.MARK);
  writeFileSync(process.env.MARK, "");
  expect(seen).toBe(true);
});`;

describe("the one retry of CI", () => {
  test("ci_retry_a_test_that_passes_the_second_time_is_named_and_does_not_fail", () => {
    const r = ci({ "ok.test.ts": OK, "flaky.test.ts": FLAKY });
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning title=Unstable test::flaky.test.ts: a <b> & 'c'");
    expect(r.summary).toContain("- `flaky.test.ts`: a <b> & 'c'");
  });

  test("ci_retry_a_test_that_fails_twice_fails", () => {
    const r = ci({ "ok.test.ts": OK, "bad.test.ts": BAD });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("bad.test.ts failed twice");
    expect(r.summary).toBe("");
  });

  test("ci_retry_an_unstable_test_does_not_hide_a_broken_one", () => {
    const r = ci({ "bad.test.ts": BAD, "flaky.test.ts": FLAKY });
    expect(r.code).not.toBe(0);
    expect(r.summary).toBe("");
  });

  test("ci_retry_a_file_that_does_not_load_fails_without_a_retry", () => {
    const r = ci({ "flaky.test.ts": FLAKY, "load.test.ts": `import "./nowhere";` });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("Not run again");
  });

  test("ci_retry_a_passing_suite_runs_once_and_says_nothing", () => {
    const r = ci({ "ok.test.ts": OK });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("once more");
    expect(r.summary).toBe("");
  });

  test("ci_retry_refuses_what_it_cannot_account_for", () => {
    const one = (file: string) =>
      `<testcase name="t" file="${file}"><failure type="E" message="m" /></testcase>`;
    expect(planRetry(undefined, " 1 fail\n")).toHaveProperty("refused");
    expect(planRetry(one("a"), "killed")).toHaveProperty("refused");
    expect(planRetry(one("a"), " 2 fail\n")).toHaveProperty("refused");
    expect(planRetry(["a", "b", "c", "d"].map(one).join(""), " 4 fail\n")).toHaveProperty(
      "refused",
    );
    expect(planRetry(one("a") + one("a"), "\u001b[31m 2 fail\u001b[0m\n")).toMatchObject({
      files: ["a"],
    });
  });

  test("ci_retry_a_passed_test_before_a_failed_one_is_not_taken_for_it", () => {
    const xml = `<testcase name="ok" file="a" /><testcase name="bad" file="b"><failure message="x" /></testcase>`;
    expect(failedTests(xml)).toEqual([{ file: "b", name: "bad" }]);
  });
});
