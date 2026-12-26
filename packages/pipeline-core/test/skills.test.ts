/** Skills (`docs/skills.md`): names, the folder's rules, the `skills` field, the catalog and what a step is given. */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  type CatalogSkill,
  evaluateSkillList,
  type PinnedSkill,
  parsePipeline,
  parseSkillEntry,
  parseSkillHead,
  renderSkillText,
  resolveSkillCatalog,
  type SkillEntry,
  skillAgentName,
  skillContentKey,
  skillFilesProblems,
  skillListProblems,
  skillNameProblem,
  skillsOfStep,
  skillsToPin,
  stepSkillsFromPinned,
  validatePipeline,
} from "../src";
import { parseManifest } from "../src/plugins";

const entry = (over: Partial<SkillEntry> & Pick<SkillEntry, "name">): SkillEntry => ({
  source: "project",
  description: `about ${over.name}`,
  roles: ["worker"],
  hash: `h-${over.name}`,
  ...over,
});

const catalogOf = (...entries: SkillEntry[]): CatalogSkill[] =>
  resolveSkillCatalog(entries, { role: "worker" }).skills;

describe("skl1a skill names", () => {
  test("skl1a_names_are_lowercase_words_with_single_dashes", () => {
    expect(skillNameProblem("migrations")).toBeUndefined();
    expect(skillNameProblem("fix-findings")).toBeUndefined();
    expect(skillNameProblem("Fix")).toBeDefined();
    expect(skillNameProblem("a--b")).toBeDefined();
    expect(skillNameProblem("end-")).toBeDefined();
    expect(skillNameProblem("kodel-mine")).toContain("kodel's own");
  });

  test("skl1a_an_agent_sees_one_name_in_every_engine", () => {
    expect(skillAgentName("project", "migrations")).toBe("migrations");
    expect(skillAgentName("node", "triage")).toBe("triage");
    expect(skillAgentName("kodel", "design")).toBe("kodel-design");
    expect(skillAgentName("plugin", "fix-findings", "analyzer")).toBe("analyzer-fix-findings");
  });
});

describe("skl1a the folder of a skill", () => {
  const md =
    "---\nname: migrations\ndescription: How we write migrations.\n---\nUse up and down.\n";

  test("skl1a_the_frontmatter_gives_name_description_and_roles", () => {
    const read = parseSkillHead(md, parse);
    if ("problems" in read) throw new Error(read.problems.join("; "));
    expect(read.head).toEqual({
      name: "migrations",
      description: "How we write migrations.",
      roles: ["worker"],
      body: "Use up and down.\n",
    });
    const both = parseSkillHead(
      "---\nname: triage\ndescription: d\nroles: [manager, worker]\nexplicit: true\n---\nx",
      parse,
    );
    if ("problems" in both) throw new Error("refused");
    expect(both.head.roles).toEqual(["manager", "worker"]);
    expect(both.explicit).toBe(true);
  });

  test("skl1a_a_skill_without_frontmatter_or_description_is_refused", () => {
    expect("problems" in parseSkillHead("no frontmatter", parse)).toBe(true);
    expect("problems" in parseSkillHead("---\nname: x1\n---\n", parse)).toBe(true);
    expect("problems" in parseSkillHead("---\nname: Bad\ndescription: d\n---\n", parse)).toBe(true);
  });

  test("skl1a_files_are_text_with_safe_paths_and_no_secret", () => {
    const keep = (t: string) => t;
    expect(skillFilesProblems([{ path: "SKILL.md", text: md }], keep)).toEqual([]);
    expect(skillFilesProblems([{ path: "notes.md", text: "x" }], keep)).toContain(
      "there is no SKILL.md",
    );
    const bad = skillFilesProblems(
      [
        { path: "SKILL.md", text: md },
        { path: "../out.md", text: "x" },
        { path: "bin", text: "a\u0000b" },
      ],
      keep,
    );
    expect(bad.some((p) => p.includes("not a path inside"))).toBe(true);
    expect(bad.some((p) => p.includes("is not text"))).toBe(true);
    const secret = skillFilesProblems([{ path: "SKILL.md", text: md }], (t) =>
      t.replace("up", "[x]"),
    );
    expect(secret[0]).toContain("looks like a secret");
  });

  test("skl1a_the_content_key_does_not_depend_on_the_order_of_files", () => {
    const a = { path: "a.md", text: "1" };
    const b = { path: "SKILL.md", text: "2" };
    expect(skillContentKey([a, b])).toBe(skillContentKey([b, a]));
    expect(skillContentKey([a, b])).not.toBe(skillContentKey([{ ...a, text: "3" }, b]));
  });

  test("skl1a_render_names_the_skill_for_the_agent_and_fills_tool_templates", () => {
    const text = "---\nname: fix\ndescription: d\n---\nCall {{tool:findings}} and {{tool:gone}}.";
    const out = renderSkillText(text, "analyzer-fix", (t) =>
      t === "findings" ? "analyzer__findings" : undefined,
    );
    expect(out).toContain("name: analyzer-fix\n");
    expect(out).toContain("Call analyzer__findings and {{tool:gone}}.");
  });
});

describe("skl1a the skills field", () => {
  test("skl1a_entries_name_a_source_and_a_skill", () => {
    expect(parseSkillEntry("project.migrations")).toMatchObject({
      source: "project",
      mask: "migrations",
    });
    expect(parseSkillEntry({ use: "kodel.design", invoke: true })).toMatchObject({ invoke: true });
    expect(typeof parseSkillEntry("migrations")).toBe("string");
    expect(typeof parseSkillEntry({ use: "project.*", invoke: true })).toBe("string");
    expect(typeof parseSkillEntry({ use: "!project.x", optional: true })).toBe("string");
  });

  test("skl1a_list_problems_are_found_as_for_tools", () => {
    expect(skillListProblems(undefined, ["!project.x"])[0]?.message).toContain("takes out nothing");
    expect(skillListProblems(["project.a"], ["project.b", "!*"])[0]?.message).toContain(
      "comes first",
    );
    expect(skillListProblems(["project.a", "project.a"], undefined)[0]?.message).toContain("twice");
  });

  test("skl1a_a_pipeline_reads_skills_and_refuses_them_on_a_step_no_agent_works", () => {
    const spec = parsePipeline(
      [
        "version: 1",
        "name: dev",
        'skills: ["project.*"]',
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: x",
        '    skills: ["!project.noisy", { use: project.migrations, invoke: true }]',
        "",
      ].join("\n"),
    );
    expect(skillsOfStep(spec, "write")).toEqual([
      "project.*",
      "!project.noisy",
      { use: "project.migrations", invoke: true },
    ]);
    const bad = validatePipeline(
      [
        "version: 1",
        "name: dev",
        "nodes:",
        "  - slug: check",
        "    kind: command",
        "    command: 'true'",
        '    skills: ["project.x"]',
        "",
      ].join("\n"),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.map((i) => i.message)).toContain(
        'node "check": only a step an agent works through the tools takes skills',
      );
    }
  });
});

describe("skl1a the catalog and the grant", () => {
  test("skl1a_the_source_first_in_precedence_wins_a_name", () => {
    const resolved = resolveSkillCatalog(
      [entry({ name: "triage", source: "node" }), entry({ name: "triage", source: "project" })],
      { role: "worker" },
    );
    expect(resolved.skills.map((s) => s.ref)).toEqual(["project.triage"]);
    expect(resolved.shadowed).toEqual([{ ref: "node.triage", by: "project.triage" }]);
    const nodeFirst = resolveSkillCatalog(
      [entry({ name: "triage", source: "node" }), entry({ name: "triage", source: "project" })],
      { role: "worker", precedence: ["node", "project", "plugin", "kodel"] },
    );
    expect(nodeFirst.skills.map((s) => s.ref)).toEqual(["node.triage"]);
  });

  test("skl1a_a_role_sees_only_its_skills_and_never_a_disabled_one", () => {
    const entries = [
      entry({ name: "triage", roles: ["manager"] }),
      entry({ name: "migrations" }),
      entry({ name: "old" }),
    ];
    expect(
      resolveSkillCatalog(entries, { role: "worker", disabled: ["project.old"] }).skills.map(
        (s) => s.ref,
      ),
    ).toEqual(["project.migrations"]);
    expect(resolveSkillCatalog(entries, { role: "manager" }).skills.map((s) => s.ref)).toEqual([
      "project.triage",
    ]);
  });

  test("skl1a_the_implicit_grant_skips_explicit_skills", () => {
    const catalog = catalogOf(entry({ name: "a" }), entry({ name: "b", explicit: true }));
    expect(evaluateSkillList(undefined, catalog).skills).toEqual([
      { ref: "project.a", invoked: false },
    ]);
    expect(evaluateSkillList(["*"], catalog).skills).toEqual([
      { ref: "project.a", invoked: false },
    ]);
    expect(evaluateSkillList(["project.b"], catalog).skills).toEqual([
      { ref: "project.b", invoked: false },
    ]);
  });

  test("skl1a_invoke_and_negation_apply_in_order", () => {
    const catalog = catalogOf(entry({ name: "a" }), entry({ name: "b" }));
    const grant = evaluateSkillList(
      ["project.*", "!project.b", { use: "project.a", invoke: true }],
      catalog,
    );
    expect(grant.skills).toEqual([{ ref: "project.a", invoked: true }]);
  });

  test("skl1a_a_named_skill_that_is_not_there_is_missing_unless_optional", () => {
    const catalog = catalogOf(entry({ name: "a" }));
    expect(evaluateSkillList(["project.gone"], catalog).missing).toEqual(["project.gone"]);
    expect(evaluateSkillList([{ use: "project.gone", optional: true }], catalog).missing).toEqual(
      [],
    );
  });

  test("skl1a_pin_keeps_what_any_step_may_be_given_once", () => {
    const catalog = catalogOf(
      entry({ name: "a" }),
      entry({ name: "b" }),
      entry({ name: "c", explicit: true }),
    );
    const { pinned, missing } = skillsToPin([["project.a"], undefined, ["project.gone"]], catalog);
    expect(pinned.map((p) => p.ref).sort()).toEqual(["project.a", "project.b"]);
    expect(missing).toEqual(["project.gone"]);
  });

  test("skl1a_a_step_is_given_its_skills_from_what_the_run_pinned", () => {
    const pinned: PinnedSkill[] = catalogOf(entry({ name: "a" }), entry({ name: "b" })).map(
      (s) => ({
        ref: s.ref,
        name: s.name,
        agent_name: s.agent_name,
        source: s.source,
        description: s.description,
        hash: s.hash,
      }),
    );
    const out = stepSkillsFromPinned([{ use: "project.a", invoke: true }, "project.new"], pinned);
    expect(out.skills).toEqual([
      { name: "project.a", agent_name: "a", description: "about a", invoked: true, hash: "h-a" },
    ]);
    expect(out.unpinned).toEqual(["project.new"]);
  });
});

describe("skl4 skills of a plugin", () => {
  const manifest = (over: Record<string, unknown>) =>
    JSON.stringify({ id: "analyzer", version: "1.0.0", api: 1, ...over });

  test("skl4_a_plugin_of_skills_alone_needs_no_entry", () => {
    const m = parseManifest(
      manifest({
        skills: [
          { name: "fix-findings", path: "skills/fix-findings", roles: ["worker"], explicit: true },
        ],
      }),
    );
    expect(m.entry).toBeUndefined();
    expect(m.skills).toEqual([
      { name: "fix-findings", path: "skills/fix-findings", roles: ["worker"], explicit: true },
    ]);
  });

  test("skl4_a_bad_skill_refuses_the_manifest", () => {
    const refused = (skills: unknown) => {
      try {
        parseManifest(manifest({ skills }));
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(refused([{ name: "Fix", path: "s", roles: ["worker"] }])).toContain("not a skill name");
    expect(refused([{ name: "fix", path: "../out", roles: ["worker"] }])).toContain("inside");
    expect(refused([{ name: "fix", path: "s" }])).toContain("roles");
    expect(refused([{ name: "fix", path: "s", roles: ["worker"], extra: 1 }])).toContain("extra");
    // A plugin of an id kodel names sources by cannot bring skills.
    expect(() =>
      parseManifest(
        JSON.stringify({
          id: "node",
          version: "1.0.0",
          api: 1,
          skills: [{ name: "fix", path: "s", roles: ["worker"] }],
        }),
      ),
    ).toThrow("source of skills");
  });

  test("skl4_a_step_of_the_plugin_hands_its_own_skills", () => {
    const m = parseManifest(
      manifest({
        entry: "plugin.mjs",
        skills: [{ name: "fix-findings", path: "skills/fix", roles: ["worker"] }],
        steps: [{ name: "fix", base: "agent", skills: ["self.fix-findings"] }],
      }),
    );
    expect(m.steps?.[0]?.skills).toEqual(["analyzer.fix-findings"]);
    expect(() =>
      parseManifest(
        manifest({
          entry: "plugin.mjs",
          steps: [{ name: "fix", base: "agent", skills: ["other.x"] }],
        }),
      ),
    ).toThrow("not a skill of this plugin");
  });
});
