/** Skills of the CLI (`docs/skills.md`): kodel's own, the folder of a session's skills and how each engine gets it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineStart } from "@kodel-ai/local";
import { claudeWithSkills } from "../src/claude-sdk";
import { BUILTIN_SKILLS, builtinSkills, projectSkills, skillOfButton } from "../src/skills";
import { sessionSkillCall, sessionSkillsRoot, skillCallAsText } from "../src/skills/session";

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
    expect(manager?.skills.map((s) => s.agent_name)).toEqual(["kodel-design"]);
  });
});

describe("skl1b the skills of a session", () => {
  test("skl1b_the_session_folder_holds_the_role_catalog_named_as_agents_call_it", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    const names = await skills?.writeSessionCatalog(dir, "worker");
    expect(names).toEqual(["kodel-design", "kodel-plugin", "kodel-run"]);
    const text = await readFile(join(sessionSkillsRoot(dir), "kodel-design", "SKILL.md"), "utf8");
    expect(text).toContain("name: kodel-design\n");
  });

  test("skl1b_a_turn_that_begins_with_a_skill_name_calls_it", async () => {
    const skills = projectSkills({ env: { ...process.env, KODEL_STATE_DIR: state } });
    await skills?.writeSessionCatalog(dir, "worker");
    const call = sessionSkillCall("/kodel-design for a Python service", { dir });
    expect(call).toMatchObject({ name: "kodel-design", rest: "for a Python service" });
    expect(call?.text).toContain("name: kodel-design");
    expect(sessionSkillCall("/kodel-design", { dir })?.rest).toBe("");
    // Not a skill of the session, not at the start, or no folder: an ordinary message.
    expect(sessionSkillCall("/review this", { dir })).toBeUndefined();
    expect(sessionSkillCall("please /kodel-design", { dir })).toBeUndefined();
    expect(sessionSkillCall("/kodel-design x", undefined)).toBeUndefined();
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
