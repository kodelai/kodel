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

/** A skill was saved or accepted in this window: the lists are read again, so the `/` menu offers it at once. */
export const SKILL_SAVED_EVENT = "kodel:skill-saved";
if (typeof window !== "undefined") window.addEventListener(SKILL_SAVED_EVENT, () => cache.clear());

const keyOf = (of: SkillsOf) => (of.kind === "manager" ? "manager" : `worker:${of.project}`);

function read(api: NodeClient, of: SkillsOf): Promise<readonly SkillView[]> {
  const key = keyOf(of);
  const kept = cache.get(key);
  let found = kept !== undefined && Date.now() - kept.at < KEEP_MS ? kept.list : undefined;
  if (found === undefined) {
    // A node without the route (an older kodel) has no menu: nothing is shown, nothing breaks.
    found = Promise.resolve()
      .then(() =>
        of.kind === "manager" ? api.managerSkills() : api.projectSkills("worker", of.project),
      )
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
    const again = () =>
      void read(api, of).then((list) => {
        if (live) setSkills(list);
      });
    again();
    // The cache is cleared by the same event before this runs: listeners are called in the order they were added.
    window.addEventListener(SKILL_SAVED_EVENT, again);
    return () => {
      live = false;
      window.removeEventListener(SKILL_SAVED_EVENT, again);
    };
  }, [key]);
  return skills;
}
