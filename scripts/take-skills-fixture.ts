// The run of `fixtures/formats/v3-skills/` (docs/skills.md): a run that pinned two skills of the project at its start,
// handed one out invoked (its text in the step's answer) and one issued (read with pipeline_skill_read), and finished.
// Drives `LocalPipelineHost` with nothing replaced; the agent's part is played here.
//
//   bun scripts/take-skills-fixture.ts            # prints the run's directory
//   node scripts/take-format-fixture.mjs v3-skills <that directory>
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun, LocalSkills, projectHome } from "../packages/local/src";

const PIPELINE = [
  "version: 1",
  "name: demo",
  'skills: ["project.*"]',
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: Write the migration.",
  "    skills: [{ use: project.migrations, invoke: true }]",
  "",
].join("\n");

for (const name of Object.keys(process.env))
  if (name.startsWith("CLAUDE")) delete process.env[name];
const dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-skills-fixture-")));
process.env.KODEL_STATE_DIR = await realpath(
  await mkdtemp(join(tmpdir(), "kodel-skills-fixture-state-")),
);
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
git("init", "-q");
git("config", "user.email", "fixture@example.com");
git("config", "user.name", "Kodel Fixture");
await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), PIPELINE);
await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
git("add", "-A");
git("commit", "-q", "-m", "initial");

const home = await projectHome(dir, process.env);
const skill = async (name: string, body: string) => {
  await mkdir(join(home.folder, "skills", name), { recursive: true });
  await writeFile(
    join(home.folder, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: How we write ${name}.\n---\n${body}\n`,
  );
};
await skill("migrations", "Every migration has an up and a down step.");
await skill("review", "Read every changed file before you hand in.");

const host = () =>
  new LocalPipelineHost({
    root: dir,
    heartbeatMs: 0,
    skills: new LocalSkills({ root: dir, env: process.env }),
  });
const { run: first } = await host().start({ pipeline: "demo", task: "t", restart: false });
const run = (await host().open(first.runId)) as LocalRun;
await run.nextStep({ serve: {} });
await run.readSkill({ name: "project.review" });
await run.completeStep("write", 1, "written");
await run.settle();
await run.nextStep({});
console.log(join(dir, ".kodel", "runs", run.runId));
