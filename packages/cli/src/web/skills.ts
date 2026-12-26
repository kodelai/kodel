/** The skills of a project and of the node's manager as the window reads them (`docs/skills.md`). */
import type { LocalSkills } from "@kodel-ai/local";
import type { SkillsAnswer, SkillView } from "@kodel-ai/node-client";
import { BUILTIN_SKILLS } from "../skills";

/** The catalog of a role as the window shows it: kodel's own skills with their label and arguments. */
export async function skillsAnswer(
  skills: LocalSkills,
  role?: "worker" | "manager",
): Promise<SkillsAnswer> {
  const catalog = await skills.catalog(role);
  return {
    skills: catalog.skills.map((s): SkillView => {
      const own = s.source === "kodel" ? BUILTIN_SKILLS.find((d) => d.name === s.name) : undefined;
      return {
        ref: s.ref,
        agent_name: s.agent_name,
        source: s.source,
        ...(s.plugin === undefined ? {} : { plugin: s.plugin }),
        description: s.description,
        roles: s.roles,
        ...(s.explicit === true ? { explicit: true } : {}),
        version: s.hash.slice(0, 12),
        ...(own?.args === undefined ? {} : { args: own.args }),
        ...(own === undefined ? {} : { title: own.title }),
        ...(own?.with_person === undefined ? {} : { with_person: true as const }),
      };
    }),
    shadowed: catalog.shadowed,
    problems: await Promise.all(
      catalog.problems.map(async (p) => {
        if (p.pending === undefined) return p;
        const files = await skills.committedFiles(p.ref.slice("project.".length));
        return files === undefined ? p : { ...p, files };
      }),
    ),
  };
}
