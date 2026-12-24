/** Skills on a run (`docs/skills.md`): pinned at the start, handed out by the answer of a step, read from the store. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type JournalRecord,
  KodelError,
  type RunHandle,
  type StatsRun,
  skillStatsOf,
  summarizeRun,
} from "@kodel-ai/pipeline-core";
import {
  acceptSkillProposal,
  currentSkillFiles,
  currentSkillVersion,
  discardSkillProposal,
  firstTurnWithSkill,
  LocalPipelineHost,
  LocalSkills,
  listSkillProposals,
  projectHome,
  proposeSkill,
  readEditableSkill,
  readSkillDir,
  saveSkill,
  skillProposalCard,
  sourceSkills,
  updateProjectSettings,
  writeSkillDir,
} from "../src";

let dir: string;
let state: string;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
const skills = () =>
  new LocalSkills({
    root: dir,
    env: env(),
    builtin: [
      {
        name: "design",
        roles: ["worker", "manager"],
        files: [
          {
            path: "SKILL.md",
            text: "---\nname: design\ndescription: Design a pipeline.\n---\nBuilt in.\n",
          },
        ],
      },
    ],
  });
const host = () =>
  new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env(), skills: skills() });

const md = (name: string, body: string, extra = "") =>
  `---\nname: ${name}\ndescription: About ${name}.\n${extra}---\n${body}\n`;

async function homeSkill(
  name: string,
  body: string,
  extra = "",
  more: Record<string, string> = {},
) {
  const home = await projectHome(dir, env());
  const folder = join(home.folder, "skills", name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), md(name, body, extra));
  for (const [path, text] of Object.entries(more)) await writeFile(join(folder, path), text);
}

const pipeline = (stepSkills: string, top = "") =>
  [
    "version: 1",
    "name: dev",
    ...(top === "" ? [] : [`skills: ${top}`]),
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: x",
    ...(stepSkills === "" ? [] : [`    skills: ${stepSkills}`]),
    "",
  ].join("\n");

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-skills-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-skills-state-")));
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(
    join(dir, ".kodel", "config.yaml"),
    "worktree:\n  mode: off\nhistory:\n  changes:\n    enabled: false\n",
  );
});
afterEach(async () => {
  for (const d of [dir, state]) await rm(d, { recursive: true, force: true });
});

const readOf = (run: RunHandle) => {
  const read = run.readSkill?.bind(run);
  if (read === undefined) throw new Error("the run reads no skills");
  return read;
};

const agentStep = (answer: unknown) => {
  const node = (answer as { node?: Record<string, unknown> }).node;
  if (node === undefined) throw new Error(`no step: ${JSON.stringify(answer)}`);
  return node as { skills?: Record<string, unknown>[]; skills_instruction?: string };
};

describe("skl1a skills on a run", () => {
  test("skl1a_pin_refuses_missing_skill", async () => {
    await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), pipeline('["project.gone"]'));
    const refused = await host()
      .start({ pipeline: "dev", task: "t", restart: false })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(KodelError);
    expect((refused as KodelError).code).toBe("SKILL_UNAVAILABLE");
    expect((refused as KodelError).message).toContain("project.gone");
    const optional = pipeline("[{ use: project.gone, optional: true }]");
    await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), optional);
    expect((await host().start({ pipeline: "dev", task: "t", restart: false })).status).toBe(
      "started",
    );
  });

  test("skl1a_an_invoked_skill_comes_with_its_text_an_issued_one_by_name", async () => {
    await homeSkill("migrations", "Write up and down.");
    await homeSkill("review", "Read every file.");
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ use: project.migrations, invoke: true }]", '["project.*"]'),
    );
    const started = await host().start({ pipeline: "dev", task: "t", restart: false });
    const step = agentStep(await started.run.nextStep({ serve: {} }));
    expect(step.skills_instruction).toContain("pipeline_skill_read");
    const byName = new Map(step.skills?.map((s) => [s.name, s]));
    expect(byName.get("project.migrations")).toMatchObject({
      agent_name: "migrations",
      invoked: true,
    });
    expect(String(byName.get("project.migrations")?.text)).toContain("Write up and down.");
    expect(byName.get("project.review")).toMatchObject({ invoked: false });
    expect(byName.get("project.review")?.text).toBeUndefined();
    // Kodel's own skills are for sessions and buttons: never given implicitly to a step.
    expect(byName.has("kodel.design")).toBe(false);
  });

  test("skl1a_a_changed_skill_does_not_change_what_a_running_run_gives", async () => {
    await homeSkill("migrations", "Version one.");
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ use: project.migrations, invoke: true }]"),
    );
    const h = host();
    const started = await h.start({ pipeline: "dev", task: "t", restart: false });
    await homeSkill("migrations", "Version two.");
    const step = agentStep(await started.run.nextStep({ serve: {} }));
    expect(String(step.skills?.[0]?.text)).toContain("Version one.");
    const read = await readOf(started.run)({ name: "migrations" });
    expect(read?.text).toContain("Version one.");
  });

  test("skl1a_two_versions_in_two_runs_are_told_apart_by_the_journal", async () => {
    await homeSkill("migrations", "Version one.");
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ use: project.migrations, invoke: true }]"),
    );
    const first = await host().start({ pipeline: "dev", task: "one", restart: false });
    await first.run.nextStep({ serve: {} });
    await homeSkill("migrations", "Version two.");
    const second = await host().start({ pipeline: "dev", task: "two", restart: false });
    await second.run.nextStep({ serve: {} });
    const hashOf = async (runId: string) => {
      const runDir = join(dir, ".kodel", "runs", runId);
      const journal = (await readFile(join(runDir, "journal.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const started = journal.find((r) => r.event === "run_started") as {
        skills: { hash: string }[];
      };
      const served = await readdir(join(runDir, "served"));
      const record = JSON.parse(
        await readFile(join(runDir, "served", served[0] ?? ""), "utf8"),
      ) as {
        answer: { skills?: { hash: string; text?: string }[] };
      };
      const servedSkills = record.answer.skills ?? [];
      expect(servedSkills.length).toBe(1);
      // What the agent was shown is kept by version: no text in the record.
      expect(servedSkills.every((s) => s.text === undefined)).toBe(true);
      expect(servedSkills[0]?.hash).toBe(started.skills[0]?.hash);
      return started.skills[0]?.hash;
    };
    const a = await hashOf(first.run.runId);
    const b = await hashOf(second.run.runId);
    expect(a).toBeDefined();
    expect(a).not.toBe(b);
    // Both versions stay in the store.
    const store = skills().store;
    expect(await store.get(a ?? "")).toBeDefined();
    expect(await store.get(b ?? "")).toBeDefined();
  });

  test("skl1a_read_skill_gives_only_a_pinned_skill_of_an_open_step", async () => {
    await homeSkill("migrations", "Main.", "", { "rules.md": "Rule one." });
    await homeSkill("other", "Other.", "explicit: true\n");
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline('["project.migrations"]'),
    );
    const started = await host().start({ pipeline: "dev", task: "t", restart: false });
    await started.run.nextStep({ serve: {} });
    const read = await readOf(started.run)({ name: "project.migrations", file: "rules.md" });
    expect(read).toMatchObject({
      path: "rules.md",
      text: "Rule one.",
      files: ["SKILL.md", "rules.md"],
    });
    const refused = async (input: { name: string; file?: string }) =>
      ((await readOf(started.run)(input).catch((e: unknown) => e)) as KodelError).code;
    expect(await refused({ name: "project.other" })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ name: "migrations", file: "../../etc/passwd" })).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await refused({ name: "migrations", file: "gone.md" })).toBe("INVALID_ARGUMENTS");
  });

  test("skl1a_a_project_skill_in_the_repository_is_read_from_the_committed_head", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    await mkdir(join(dir, ".kodel", "skills", "migrations"), { recursive: true });
    await writeFile(
      join(dir, ".kodel", "skills", "migrations", "SKILL.md"),
      md("migrations", "Committed."),
    );
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ use: project.migrations, invoke: true }]"),
    );
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    // Kept in the repository by the person's choice; the committed version waits for the person first.
    const home = await projectHome(dir, env());
    await updateProjectSettings(home, (s) => ({ ...s, skills: { ...s.skills, store: "project" } }));
    const pending = await host()
      .start({ pipeline: "dev", task: "t0", restart: false })
      .catch((e: unknown) => e);
    expect((pending as KodelError).code).toBe("SKILL_UNAVAILABLE");
    expect((await skills().catalog()).problems[0]?.pending).toBeDefined();
    await skills().acceptCommitted("migrations");
    // An agent's edit of the working tree is not what a run is given.
    await writeFile(
      join(dir, ".kodel", "skills", "migrations", "SKILL.md"),
      md("migrations", "Edited by an agent."),
    );
    const started = await host().start({ pipeline: "dev", task: "t", restart: false });
    const step = agentStep(await started.run.nextStep({ serve: {} }));
    expect(String(step.skills?.[0]?.text)).toContain("Committed.");
    expect((await skills().place())?.store).toBe("project");
    // A new commit of the skill (an agent's, say) is not given until a person accepts it.
    await writeFile(
      join(dir, ".kodel", "skills", "migrations", "SKILL.md"),
      md("migrations", "Agent's."),
    );
    git("commit", "-q", "-am", "change");
    expect((await skills().catalog("worker")).skills.map((s) => s.ref)).not.toContain(
      "project.migrations",
    );
  });

  test("skl1a_a_folder_that_breaks_a_rule_is_left_out_and_named", async () => {
    await homeSkill("good", "Fine.");
    const home = await projectHome(dir, env());
    await mkdir(join(home.folder, "skills", "bad"), { recursive: true });
    await writeFile(join(home.folder, "skills", "bad", "SKILL.md"), "no frontmatter");
    const catalog = await skills().catalog("worker");
    expect(catalog.skills.map((s) => s.ref)).toContain("project.good");
    expect(catalog.skills.map((s) => s.ref)).toContain("kodel.design");
    expect(catalog.problems.map((p) => p.ref)).toEqual(["project.bad"]);
    expect("problems" in (await readSkillDir(join(home.folder, "skills", "missing")))).toBe(true);
  });
});

describe("skl3 proposals of skills", () => {
  const ask = {
    scope: "project" as const,
    project: "app",
    name: "migrations",
    description: "How we write migrations.",
    body: "Every migration has an up and a down step.",
    why: "The last two runs wrote migrations without a down step.",
    by: { role: "manager" as const },
  };

  test("skl3_a_proposal_waits_and_no_agent_is_given_it_before_it_is_accepted", async () => {
    const kept = await proposeSkill(state, ask);
    expect(kept.id).toMatch(/^skp_[0-9a-f]{12}$/);
    expect((await listSkillProposals(state)).map((p) => p.id)).toEqual([kept.id]);
    expect((await skills().catalog("worker")).skills.map((s) => s.ref)).not.toContain(
      "project.migrations",
    );
    const done = await acceptSkillProposal(state, kept.id, skills());
    expect(done.ref).toBe("project.migrations");
    expect(done.commit).toBeUndefined();
    const catalog = await skills().catalog("worker");
    expect(catalog.skills.map((s) => s.ref)).toContain("project.migrations");
    expect(await listSkillProposals(state)).toEqual([]);
  });

  test("skl3_a_node_skill_goes_to_the_node_and_a_dropped_one_nowhere", async () => {
    const node = await proposeSkill(state, {
      ...ask,
      scope: "node",
      project: undefined,
      name: "triage",
      roles: ["manager"],
    });
    await acceptSkillProposal(state, node.id);
    expect((await skills().catalog("manager")).skills.map((s) => s.ref)).toContain("node.triage");
    const dropped = await proposeSkill(state, { ...ask, name: "other" });
    expect(await discardSkillProposal(state, dropped.id)).toBe(true);
    expect(await discardSkillProposal(state, dropped.id)).toBe(false);
  });

  test("skl3_a_bad_name_or_a_secret_is_refused_not_kept", async () => {
    const refused = async (over: Partial<typeof ask>) =>
      ((await proposeSkill(state, { ...ask, ...over }).catch((e: unknown) => e)) as KodelError)
        .code;
    expect(await refused({ name: "Bad Name" })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ name: "kodel-mine" })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ body: "Use the key AKIAIOSFODNN7EXAMPLE to reach the bucket." })).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await listSkillProposals(state)).toEqual([]);
  });
});

describe("skl5 the history of skills", () => {
  test("skl5_stats_count_each_skill_and_tell_its_versions_apart", async () => {
    await homeSkill("migrations", "Version one.");
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ use: project.migrations, invoke: true }]"),
    );
    const runs: StatsRun[] = [];
    for (const [i, body] of ["Version one.", "Version two."].entries()) {
      await homeSkill("migrations", body);
      const started = await host().start({ pipeline: "dev", task: `t${i}`, restart: false });
      await started.run.nextStep({ serve: {} });
      await started.run.completeStep("write", 1, "done");
      const runDir = join(dir, ".kodel", "runs", started.run.runId);
      const journal = (await readFile(join(runDir, "journal.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as JournalRecord);
      runs.push({
        runId: started.run.runId,
        at: i,
        report: summarizeRun(await started.run.state(), journal),
      });
    }
    const [stats] = skillStatsOf(runs);
    expect(stats).toMatchObject({ ref: "project.migrations", runs: 2, attempts: 2, invoked: 2 });
    expect(stats?.firstTry).toEqual({ passed: 2, steps: 2 });
    expect(stats?.versions.length).toBe(2);
  });
});

describe("skl3 a proposal never replaces a skill unseen", () => {
  const ask = {
    scope: "node" as const,
    name: "triage",
    description: "How the backlog is sorted.",
    body: "Sort by risk.",
    why: "Asked by the person.",
    by: { role: "manager" as const },
  };

  test("skl3_a_new_proposal_of_a_name_that_exists_is_refused_and_a_stale_change_too", async () => {
    await acceptSkillProposal(state, (await proposeSkill(state, ask)).id);
    // A second "new" skill of the same name would replace the first unseen.
    const again = await proposeSkill(state, { ...ask, body: "Sort by age." });
    const refused = (await acceptSkillProposal(state, again.id).catch(
      (e: unknown) => e,
    )) as KodelError;
    expect(refused.message).toContain("exists already");
    // A change names the version there is now; once the skill moved on, it is refused.
    const now = await currentSkillVersion(state, "node", "triage");
    expect(now).toBeDefined();
    const change = await proposeSkill(state, {
      ...ask,
      body: "Sort by risk, then age.",
      changes: now as string,
    });
    const other = await proposeSkill(state, { ...ask, body: "Other.", changes: now as string });
    await acceptSkillProposal(state, change.id);
    const stale = (await acceptSkillProposal(state, other.id).catch(
      (e: unknown) => e,
    )) as KodelError;
    expect(stale.message).toContain("changed since");
  });

  test("skl3_a_change_keeps_the_files_and_keys_the_agent_did_not_name", async () => {
    const folder = join(state, "skills", "node", "changelog");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "SKILL.md"),
      "---\nname: changelog\ndescription: Use for a changelog\nroles: [ manager, worker ]\nlicense: MIT\n---\n\n1. Read.\n",
    );
    await writeFile(join(folder, "checklist.md"), "- keep it short\n");
    const current = await currentSkillFiles(state, "node", "changelog");
    expect(current?.map((f) => f.path).sort()).toEqual(["SKILL.md", "checklist.md"]);
    const p = await proposeSkill(state, {
      ...ask,
      name: "changelog",
      description: "Use for a changelog",
      body: "1. Read.\n2. Link each entry to its PR.",
      changes: await currentSkillVersion(state, "node", "changelog"),
      current,
    });
    const md = p.files.find((f) => f.path === "SKILL.md")?.text ?? "";
    expect(md).toContain("license: MIT");
    expect(md).toContain("roles: [ manager, worker ]");
    expect(md).toContain("2. Link each entry to its PR.");
    expect(p.files.find((f) => f.path === "checklist.md")?.text).toBe("- keep it short\n");
    await acceptSkillProposal(state, p.id);
    expect(await readFile(join(folder, "checklist.md"), "utf8")).toBe("- keep it short\n");
    expect(skillProposalCard(p)).toMatchObject({
      change: true,
      roles: ["manager", "worker"],
      files: 2,
    });
  });

  test("skl3_a_link_planted_on_the_way_refuses_the_write", async () => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "kodel-skills-elsewhere-")));
    await mkdir(join(state, "skills"), { recursive: true });
    await symlink(elsewhere, join(state, "skills", "node"));
    const p = await proposeSkill(state, ask);
    const refused = (await acceptSkillProposal(state, p.id).catch((e: unknown) => e)) as KodelError;
    expect(refused.message).toContain("not a folder of its own");
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(elsewhere, { recursive: true, force: true });
  });
});

describe("skl1b a skill called behind kodel's text", () => {
  test("skl1b_the_first_turn_writes_out_a_call_the_engine_would_not_see", async () => {
    const folder = join(dir, "catalog");
    await mkdir(join(folder, ".claude", "skills", "triage"), { recursive: true });
    await writeFile(
      join(folder, ".claude", "skills", "triage", "SKILL.md"),
      md("triage", "Sort by risk."),
    );
    const rules = "Kodel manager session rules.\n\n";
    const out = firstTurnWithSkill(`${rules}/triage stand-app`, "/triage stand-app", {
      dir: folder,
    });
    expect(out.startsWith(rules)).toBe(true);
    expect(out).toContain('<skill name="triage">');
    expect(out).toContain("Sort by risk.");
    expect(out.endsWith("stand-app")).toBe(true);
    // The person's words alone: the engine calls the skill itself.
    expect(firstTurnWithSkill("/triage x", "/triage x", { dir: folder })).toBe("/triage x");
    // Not a skill of the session: left as it is.
    expect(firstTurnWithSkill(`${rules}/other x`, "/other x", { dir: folder })).toBe(
      `${rules}/other x`,
    );
  });
});

describe("skl4 a person writes a skill in the window", () => {
  const edit = {
    scope: "project" as const,
    name: "release-notes",
    description: "Use when asked for release notes: list what changed.",
    roles: ["worker" as const],
    body: "1. Read the log.\n2. Write the notes.",
  };

  test("skl4_a_new_skill_is_given_at_once_and_a_second_of_the_name_is_refused", async () => {
    const done = await saveSkill(state, edit, skills());
    expect(done).toMatchObject({ ref: "project.release-notes" });
    expect(done.commit).toBeUndefined();
    const listed = (await skills().catalog("worker")).skills.find((s) => s.ref === done.ref);
    expect(listed?.description).toBe(edit.description);
    const again = (await saveSkill(state, edit, skills()).catch((e: unknown) => e)) as KodelError;
    expect(again.message).toContain("exists already");
    const node = await saveSkill(state, { ...edit, scope: "node", roles: ["manager"] });
    expect(node.ref).toBe("node.release-notes");
    expect((await skills().catalog("manager")).skills.map((s) => s.ref)).toContain(node.ref);
  });

  test("skl4_a_change_keeps_other_keys_and_files_and_refuses_a_stale_version", async () => {
    await homeSkill("migrations", "Old text.", "license: MIT\n", {
      "checklist.md": "- up\n- down\n",
    });
    const open = await readEditableSkill(state, "project", "migrations", skills());
    expect(open).toMatchObject({
      ref: "project.migrations",
      body: "Old text.\n",
      roles: ["worker"],
    });
    expect(open?.files.map((f) => f.path)).toEqual(["checklist.md"]);
    if (open === undefined) throw new Error("not readable");
    await saveSkill(
      state,
      {
        ...edit,
        name: "migrations",
        body: "New text.",
        roles: ["worker", "manager"],
        explicit: true,
        version: open.version,
      },
      skills(),
    );
    const home = await projectHome(dir, env());
    const folder = join(home.folder, "skills", "migrations");
    const text = await readFile(join(folder, "SKILL.md"), "utf8");
    expect(text).toContain("license: MIT");
    expect(text).toContain("roles: [ worker, manager ]");
    expect(text).toContain(`description: "${edit.description}"`);
    expect(text).toContain("explicit: true");
    expect(text).toContain("New text.");
    expect(await readFile(join(folder, "checklist.md"), "utf8")).toBe("- up\n- down\n");
    const stale = (await saveSkill(
      state,
      { ...edit, name: "migrations", version: open.version },
      skills(),
    ).catch((e: unknown) => e)) as KodelError;
    expect(stale.message).toContain("changed since you opened it");
  });

  test("skl4_a_bad_name_a_secret_or_an_empty_text_is_refused_and_nothing_written", async () => {
    const refused = async (over: Partial<typeof edit>) =>
      (
        (await saveSkill(state, { ...edit, ...over }, skills()).catch(
          (e: unknown) => e,
        )) as KodelError
      ).code;
    expect(await refused({ name: "../escape" })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ name: "Bad Name" })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ body: "Use the key AKIAIOSFODNN7EXAMPLE to reach it." })).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await refused({ body: "  " })).toBe("INVALID_ARGUMENTS");
    expect(await refused({ roles: [] })).toBe("INVALID_ARGUMENTS");
    expect((await skills().catalog("worker")).skills.map((s) => s.ref)).not.toContain(
      "project.release-notes",
    );
    await expect(readEditableSkill(state, "node", "../../x", skills())).rejects.toThrow();
  });

  test("skl4_in_the_repository_a_saved_skill_is_accepted_and_given_once_committed", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const home = await projectHome(dir, env());
    await updateProjectSettings(home, (s) => ({ ...s, skills: { ...s.skills, store: "project" } }));
    const done = await saveSkill(state, edit, skills());
    expect(done.commit).toBe(".kodel/skills/release-notes");
    git("add", "-A");
    git("commit", "-q", "-m", "skill");
    const catalog = await skills().catalog("worker");
    expect(catalog.skills.map((s) => s.ref)).toContain("project.release-notes");
    expect(catalog.problems).toEqual([]);
  });

  test("skl6_a_source_read_follows_no_link_out_of_its_folder", async () => {
    const away = await realpath(await mkdtemp(join(tmpdir(), "kodel-skills-away-")));
    await mkdir(join(away, "secret"), { recursive: true });
    await writeFile(join(away, "secret", "SKILL.md"), "---\nname: secret\ndescription: x\n---\n");
    // The node's folder of skills a link: nothing of where it leads is read.
    await mkdir(join(state, "skills"), { recursive: true });
    await symlink(away, join(state, "skills", "node"));
    expect(await sourceSkills(state, "node")).toEqual([]);
    expect(await currentSkillFiles(state, "node", "secret")).toBeUndefined();
    // A skill's own folder a link: not read either.
    await rm(join(state, "skills", "node"));
    await mkdir(join(state, "skills", "node"));
    await symlink(join(away, "secret"), join(state, "skills", "node", "secret"));
    expect(await currentSkillFiles(state, "node", "secret")).toBeUndefined();
    await rm(away, { recursive: true, force: true });
  });

  test("skl6_a_write_of_a_skill_going_on_is_hidden_from_every_listing", async () => {
    const node = join(state, "skills", "node");
    await writeSkillDir(join(node, "notes"), [
      { path: "SKILL.md", text: "---\nname: notes\ndescription: Use for notes\n---\n" },
    ]);
    await writeSkillDir(join(node, "notes"), [
      { path: "SKILL.md", text: "---\nname: notes\ndescription: Use for notes, again\n---\n" },
    ]);
    // No `<name>.<id>.tmp` or `.old` beside it: a write keeps them hidden and removes them.
    expect(await readdir(node)).toEqual(["notes"]);
    expect((await sourceSkills(state, "node")).map((s) => s.name)).toEqual(["notes"]);
  });
});
