/**
 * The skills a session's agent may be given (`docs/skills.md`): the `/` menu of a field reads them. A manager's are the
 * node's; a worker's are its project's. Read once per place and kept for the tab.
 */
import type { NodeClient, SkillView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";

/** Whose skills: the node's manager, or a worker of a project. */
export type SkillsOf = { kind: "manager" } | { kind: "worker"; project: string };

/** A list read is kept this long: a skill accepted since shows up at the next look. */
const KEEP_MS = 30_000;
const cache = new Map<string, { at: number; list: Promise<readonly SkillView[]> }>();

const keyOf = (of: SkillsOf) => (of.kind === "manager" ? "manager" : `worker:${of.project}`);

function read(api: NodeClient, of: SkillsOf): Promise<readonly SkillView[]> {
  const key = keyOf(of);
  const kept = cache.get(key);
  let found = kept !== undefined && Date.now() - kept.at < KEEP_MS ? kept.list : undefined;
  if (found === undefined) {
    // A node without the route (an older kodel) has no menu: nothing is shown, nothing breaks.
    found = (of.kind === "manager" ? api.managerSkills() : api.projectSkills("worker", of.project))
      .then((r) => r.skills ?? [])
      .catch(() => {
        cache.delete(key);
        return [];
      });
    cache.set(key, { at: Date.now(), list: found });
  }
  return found;
}

/** The skills of a place; empty until read, and for a place with none. */
export function useSkills(of: SkillsOf | undefined): readonly SkillView[] {
  const api = useClient();
  const [skills, setSkills] = useState<readonly SkillView[]>([]);
  const key = of === undefined ? "" : keyOf(of);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `of`
  useEffect(() => {
    if (of === undefined || (of.kind === "worker" && of.project === "")) {
      setSkills([]);
      return;
    }
    let live = true;
    void read(api, of).then((list) => {
      if (live) setSkills(list);
    });
    return () => {
      live = false;
    };
  }, [key]);
  return skills;
}

/** The skills a field's text asks for: it is `/` and the start of a name, nothing after it yet. */
export function skillsMatching(text: string, skills: readonly SkillView[]): readonly SkillView[] {
  const m = /^\/([a-z0-9-]*)$/.exec(text);
  if (m === null) return [];
  const typed = m[1] ?? "";
  return skills.filter((s) => s.agent_name.startsWith(typed));
}
