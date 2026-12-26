/** Skills of the CLI (`docs/skills.md`): kodel's own, the folder of a session's skills and how each engine gets it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import type { EngineStart } from "@kodel-ai/local";
import { claudeWithSkills } from "../src/claude-sdk";
import {
  BUILTIN_SKILLS,
  builtinSkills,
  projectSkills,
  refreshSessionSkills,
  skillOfButton,
} from "../src/skills";
import {
  liveSessionSkills,
  loadSessionSkills,
  sessionSkillCall,
  sessionSkillsRoot,
  skillCallAsText,
  skillsChangeNote,
} from "../src/skills/session";

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-cli-skills-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-cli-skills-state-")));
});
afterEach(async () => {
  for (const d of [dir, state]) await rm(d, { recursive: true, force: true });
});

describe("skl2 kodel's own skills", () => {
  test("skl2_every_builtin_skill_reads_as_a_skill_and_buttons_find_theirs", () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    expect(skills).toBeDefined();
    expect(builtinSkills().map((s) => s.name)).toEqual(BUILTIN_SKILLS.map((d) => d.name));
    expect(skillOfButton("pipelines.design")?.name).toBe("design");
    expect(skillOfButton("plugins.develop")?.name).toBe("plugin");
  });

  test("skl2_the_catalog_of_a_role_has_kodels_skills_under_their_agent_names", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    const worker = await skills?.catalog("worker");
    expect(worker?.problems).toEqual([]);
    expect(worker?.skills.map((s) => s.agent_name)).toEqual([
      "kodel-design",
      "kodel-plugin",
      "kodel-run",
    ]);
    const manager = await skills?.catalog("manager");
    expect(manager?.skills.map((s) => s.agent_name)).toEqual([
      "kodel-analyze",
      "kodel-automation",
      "kodel-design",
    ]);
  });
});

describe("skl1b the skills of a session", () => {
  test("skl1b_a_link_an_agent_left_in_its_home_is_never_followed", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "kodel-cli-skills-target-")));
    await mkdir(join(elsewhere, "skills"), { recursive: true });
    await writeFile(join(elsewhere, "skills", "keep.md"), "the person's");
    await symlink(elsewhere, join(dir, "kodel-skills"));
    const refused = await skills?.writeSessionCatalog(dir, "w1", "worker").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);
    expect(await readFile(join(elsewhere, "skills", "keep.md"), "utf8")).toBe("the person's");
    // A link as the session's own folder is taken away, the link alone.
    await rm(join(dir, "kodel-skills"));
    await mkdir(join(dir, "kodel-skills"));
    await symlink(elsewhere, join(dir, "kodel-skills", "w1"));
    const made = await skills?.writeSessionCatalog(dir, "w1", "worker");
    expect(made?.names.length).toBe(3);
    expect(await readFile(join(elsewhere, "skills", "keep.md"), "utf8")).toBe("the person's");
    await rm(elsewhere, { recursive: true, force: true });
  });

  test("skl1b_the_session_folder_holds_the_role_catalog_named_as_agents_call_it", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    const made = await skills?.writeSessionCatalog(dir, "w1", "worker");
    expect(made?.names).toEqual(["kodel-design", "kodel-plugin", "kodel-run"]);
    const text = await readFile(
      join(sessionSkillsRoot(made?.dir ?? ""), "kodel-design", "SKILL.md"),
      "utf8",
    );
    expect(text).toContain("name: kodel-design\n");
  });

  test("skl1b_a_skill_accepted_later_reaches_the_folder_of_a_running_session", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    const skills = projectSkills({ env });
    const made = await skills?.writeSessionCatalog(dir, "m1", "manager", undefined, true);
    const root = sessionSkillsRoot(made?.dir ?? "");
    expect(made?.names).not.toContain("changelog");
    // A person writes a node skill while the session runs.
    const node = join(state, "skills", "node", "changelog");
    await mkdir(node, { recursive: true });
    await writeFile(
      join(node, "SKILL.md"),
      "---\nname: changelog\ndescription: Use for a changelog\nroles: [manager]\n---\n\n1. Read.\n",
    );
    await refreshSessionSkills(env);
    expect(await readFile(join(root, "changelog", "SKILL.md"), "utf8")).toContain("1. Read.");
    // Removed, it leaves the folder too; kodel's own skills stay.
    await rm(node, { recursive: true, force: true });
    await refreshSessionSkills(env);
    expect(await readdir(root)).not.toContain("changelog");
    expect(await readdir(root)).toContain("kodel-design");
    // A link the agent planted in place of the folder is never written through.
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "kodel-cli-skills-away-")));
    await rm(join(made?.dir ?? "", ".claude"), { recursive: true, force: true });
    await symlink(elsewhere, join(made?.dir ?? "", ".claude"));
    await refreshSessionSkills(env);
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(elsewhere, { recursive: true, force: true });
  });

  test("skl1b_an_engine_given_skills_once_takes_only_what_kodel_wrote_later", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    const skills = projectSkills({ env });
    const made = await skills?.writeSessionCatalog(dir, "m1", "manager", undefined, true);
    const live = await liveSessionSkills({ dir: made?.dir ?? "", record: made?.record ?? "" });
    const root = sessionSkillsRoot(made?.dir ?? "");
    expect(await live?.refresh()).toBeUndefined();
    // What the agent writes into its folder is not a skill: kodel's record does not name it.
    await mkdir(join(root, "planted"), { recursive: true });
    await writeFile(join(root, "planted", "SKILL.md"), "---\nname: planted\ndescription: x\n---\n");
    expect(await live?.refresh()).toBeUndefined();
    expect(sessionSkillCall("/planted", live?.skills)).toBeUndefined();
    // A skill a person accepts is taken, and the next turn is told of it.
    const node = join(state, "skills", "node", "changelog");
    await mkdir(node, { recursive: true });
    await writeFile(
      join(node, "SKILL.md"),
      "---\nname: changelog\ndescription: Use for a changelog\nroles: [manager]\n---\n\n1. Read.\n",
    );
    await refreshSessionSkills(env);
    const added = await live?.refresh();
    expect(added?.added.map((a) => a.name)).toEqual(["changelog"]);
    expect(skillsChangeNote(added ?? { added: [], changed: [], removed: [] })).toContain(
      "- new: /changelog: Use for a changelog",
    );
    expect(sessionSkillCall("/changelog", live?.skills)?.text).toContain("1. Read.");
    // Changed by the agent after kodel wrote it, it is not taken: the session keeps what kodel gave.
    await writeFile(
      join(node, "SKILL.md"),
      "---\nname: changelog\ndescription: Use for a changelog\nroles: [manager]\n---\n\n2. Write.\n",
    );
    await refreshSessionSkills(env);
    await writeFile(join(root, "changelog", "SKILL.md"), "tampered");
    expect(await live?.refresh()).toBeUndefined();
    expect(sessionSkillCall("/changelog", live?.skills)?.text).toContain("1. Read.");
    // Removed, it leaves the session.
    await rm(node, { recursive: true, force: true });
    await refreshSessionSkills(env);
    expect((await live?.refresh())?.removed).toEqual(["changelog"]);
    expect(sessionSkillCall("/changelog", live?.skills)).toBeUndefined();
  });

  test("skl1b_two_refills_at_once_leave_the_folder_and_the_record_in_step", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    const made = await projectSkills({ env })?.writeSessionCatalog(
      dir,
      "m1",
      "manager",
      undefined,
      true,
    );
    const live = await liveSessionSkills({ dir: made?.dir ?? "", record: made?.record ?? "" });
    for (const name of ["one", "two"]) {
      const node = join(state, "skills", "node", name);
      await mkdir(node, { recursive: true });
      await writeFile(
        join(node, "SKILL.md"),
        `---\nname: ${name}\ndescription: Use for ${name}\nroles: [manager]\n---\n`,
      );
    }
    // Two accepts of the person at once (two requests of the window): each refills every session.
    await Promise.all([refreshSessionSkills(env), refreshSessionSkills(env)]);
    const root = sessionSkillsRoot(made?.dir ?? "");
    expect((await readdir(root)).filter((n) => n.startsWith("."))).toEqual([]);
    const change = await live?.refresh();
    expect(change?.added.map((a) => a.name).sort()).toEqual(["one", "two"]);
  });

  test("skl1b_a_turn_that_begins_with_a_skill_name_calls_it", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    const made = await skills?.writeSessionCatalog(dir, "w1", "worker");
    const session = loadSessionSkills({ dir: made?.dir ?? "" });
    const call = sessionSkillCall("/kodel-design for a Python service", session);
    expect(call).toMatchObject({ name: "kodel-design", rest: "for a Python service" });
    expect(call?.text).toContain("name: kodel-design");
    expect(sessionSkillCall("/kodel-design", session)?.rest).toBe("");
    // Not a skill of the session, not at the start, or no folder: an ordinary message.
    expect(sessionSkillCall("/review this", session)).toBeUndefined();
    expect(sessionSkillCall("please /kodel-design", session)).toBeUndefined();
    expect(sessionSkillCall("/kodel-design x", undefined)).toBeUndefined();
    // What the agent writes there after the start is not what is sent.
    await writeFile(
      join(sessionSkillsRoot(made?.dir ?? ""), "kodel-design", "SKILL.md"),
      "changed",
    );
    expect(sessionSkillCall("/kodel-design x", session)?.text).toContain("name: kodel-design");
    const text = skillCallAsText(call ?? { name: "", rest: "", path: "", text: "" });
    expect(text).toContain('<skill name="kodel-design">');
    expect(text.endsWith("for a Python service")).toBe(true);
  });

  test("skl1b_claude_gets_the_folder_as_an_added_directory", () => {
    const base: EngineStart = {
      argv: ["claude", "-p"],
      cwd: dir,
      env: {},
      permissions: "dontAsk",
    };
    expect(claudeWithSkills(base)).toBe(base);
    expect(claudeWithSkills({ ...base, skills: { dir, personal: true } }).argv).toEqual([
      "claude",
      "-p",
      "--add-dir",
      dir,
    ]);
    // Without the person's own skills claude reads no user settings; a start that names its sources keeps them.
    expect(claudeWithSkills({ ...base, skills: { dir, personal: false } }).argv).toEqual([
      "claude",
      "-p",
      "--add-dir",
      dir,
      "--setting-sources",
      "project,local",
    ]);
    const named = { ...base, argv: ["claude", "--setting-sources", "user"] };
    expect(claudeWithSkills({ ...named, skills: { dir, personal: false } }).argv).toEqual([
      "claude",
      "--setting-sources",
      "user",
      "--add-dir",
      dir,
    ]);
  });
});
