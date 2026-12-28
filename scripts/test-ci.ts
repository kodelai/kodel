// The whole test suite as CI runs it: `bun test --parallel`, and then each file with a failed test once more, alone and
// in a process of its own. A file that passes then does not fail the job, but its tests are named as unstable in a
// warning and in the summary of the run. Bun's own `--retry` is not used: it says nothing of a test that hung and
// then passed, and it repeats a test in the process whose state may be what broke it.
// Anything the report of the first run does not account for (a file that did not load, no report) fails the job.
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** More broken files than this are a broken change, not bad luck. */
export const MAX_RETRIED_FILES = 3;

export interface FailedTest {
  file: string;
  name: string;
}

const unescapeXml = (text: string): string =>
  text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const attribute = (tag: string, name: string): string | undefined => {
  const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return found === undefined ? undefined : unescapeXml(found);
};

/** The failed tests of a JUnit report bun wrote. */
export function failedTests(xml: string): FailedTest[] {
  const failed: FailedTest[] = [];
  for (const [, tag, rest] of xml.matchAll(/(<testcase\s[^>]*[^/>])>([\s\S]*?)<\/testcase>/g)) {
    if (tag === undefined || !/<(failure|error)\b/.test(rest ?? "")) continue;
    failed.push({ file: attribute(tag, "file") ?? "", name: attribute(tag, "name") ?? "" });
  }
  return failed;
}

/** How many failures bun counted at the end of its output; `undefined` when it did not get that far. */
export function countedFailures(output: string): number | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the colours of the output
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const last = [...plain.matchAll(/^\s*(\d+) fail\s*$/gm)].at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
}

/** The files to run once more, or why the failure stands. */
export function planRetry(
  xml: string | undefined,
  output: string,
): { files: string[]; tests: FailedTest[] } | { refused: string } {
  if (xml === undefined) return { refused: "the run left no report" };
  const tests = failedTests(xml);
  const counted = countedFailures(output);
  if (tests.length === 0 || counted !== tests.length || tests.some((t) => t.file === ""))
    return {
      refused: "the report does not account for every failure (a file may not have loaded)",
    };
  const files = [...new Set(tests.map((t) => t.file))];
  if (files.length > MAX_RETRIED_FILES)
    return { refused: `${files.length} files failed, more than ${MAX_RETRIED_FILES}` };
  return { files, tests };
}

const run = (args: string[]): Promise<{ code: number; output: string }> =>
  new Promise((resolve) => {
    const child = spawn("bun", ["test", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString("utf8");
    });
    child.on("error", (error) => resolve({ code: 1, output: `${output}${error.message}\n` }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });

const readReport = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const report = (tests: FailedTest[]): void => {
  for (const t of tests) {
    const line = `${t.file}: ${t.name}`.replace(/%/g, "%25").replace(/\r?\n/g, " ");
    console.log(`::warning title=Unstable test::${line}`);
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary === undefined || summary === "") return;
  const lines = tests.map((t) => `- \`${t.file}\`: ${t.name.replace(/\r?\n/g, " ")}`);
  appendFileSync(
    summary,
    `### Unstable tests\n\nFailed once and passed when run again:\n\n${lines.join("\n")}\n`,
  );
};

/** `args` narrows the first run (file filters); CI passes none. */
export async function main(args: string[]): Promise<number> {
  // Not in the tests' temporary directory: some of them list it.
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "kodel-test-ci-"));
  try {
    const xml = join(dir, "junit.xml");
    const first = await run([
      "--parallel",
      "--timeout",
      "20000",
      "--reporter",
      "junit",
      "--reporter-outfile",
      xml,
      ...args,
    ]);
    if (first.code === 0) return 0;
    const plan = planRetry(readReport(xml), first.output);
    if ("refused" in plan) {
      console.log(`\nNot run again: ${plan.refused}.`);
      return first.code;
    }
    for (const file of plan.files) {
      console.log(`\nRunning ${file} once more, alone.`);
      const again = await run(["--timeout", "20000", `./${file}`]);
      if (again.code !== 0) {
        console.log(`\n${file} failed twice.`);
        return again.code;
      }
    }
    report(plan.tests);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
