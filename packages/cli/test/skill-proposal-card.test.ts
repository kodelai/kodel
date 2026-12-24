/** A skill the node's manager proposes is shown as a card in its conversation (`docs/skills.md`, "Proposals"). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discardSkillProposal,
  proposeSkill,
  readSkillProposal,
  skillProposalCard,
} from "@kodel-ai/local";
import {
  type CardShow,
  checkCardShow,
  LOCAL_ONLY_TOOLS,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
} from "@kodel-ai/pipeline-core";
import {
  callManagerNodeTool,
  MANAGER_NODE_TOOL_NAMES,
  type ManagerNodeDeps,
  SKILL_PROPOSE_TOOL,
} from "../src/manager-node-server";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-skp-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const PROJECTS: NodeProjectRef[] = [{ id: "etude", path: "/p/etude" }];
const managerDeps = (over: Partial<ManagerNodeDeps> = {}): ManagerNodeDeps => ({
  version: "0.0.0",
  projects: async () => PROJECTS,
  hostFor: async () => ({}),
  rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
  refusal: () => undefined,
  session: () => "m-1",
  proposeSkill: (input) =>
    proposeSkill(base, { ...input, by: { role: "manager", session: "m-1" } }),
  skillProposal: async (id) => {
    const p = await readSkillProposal(base, id);
    return p === undefined ? undefined : skillProposalCard(p);
  },
  ...over,
});

const ASK = {
  scope: "node",
  name: "release-notes",
  description: "Use when a release is cut: gather the merged PRs into notes",
  roles: ["manager"],
  body: "1. List the merged PRs.\n2. Group them.\n",
  why: "The notes are written by hand each release",
};

describe("skl6 a proposed skill as a card", () => {
  test("skl6_the_managers_proposal_is_shown_as_a_card_with_its_words_not_its_text", async () => {
    const shown: CardShow[] = [];
    const deps = managerDeps({
      showCard: async (card) => {
        shown.push(card);
      },
    });
    const answer = await callManagerNodeTool(deps, SKILL_PROPOSE_TOOL, ASK);
    expect(answer).toMatchObject({ ok: true, status: "proposed", card: "shown" });
    const id = String((answer as { proposal?: unknown }).proposal);
    expect(id).toMatch(/^skp_[0-9a-f]{12}$/);
    expect(shown).toHaveLength(1);
    const card = shown[0] as CardShow;
    expect(checkCardShow(card).ok).toBe(true);
    expect(card).toMatchObject({
      tool: "show_skill_proposal",
      uri: "ui://kodel/skill-proposal",
      args: { proposal: id },
      snapshot: {
        id,
        name: "release-notes",
        scope: "node",
        change: false,
        description: ASK.description,
        roles: ["manager"],
        by: "manager",
        files: 1,
      },
    });
    // The text is read from the node when the person opens it, not carried in the card.
    expect(JSON.stringify(card.snapshot)).not.toContain("List the merged PRs");

    // Shown again by its id while it waits; refused once the person decided it.
    expect(await callManagerNodeTool(deps, "show_skill_proposal", { proposal: id })).toMatchObject({
      ok: true,
    });
    await discardSkillProposal(base, id);
    expect(await callManagerNodeTool(deps, "show_skill_proposal", { proposal: id })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    // A settings proposal's id is not a skill's, and free text is refused before anything is read.
    for (const proposal of ["sp_0123456789ab", "write me a skill"]) {
      expect(await callManagerNodeTool(deps, "show_skill_proposal", { proposal })).toMatchObject({
        ok: false,
        code: "INVALID_ARGUMENTS",
      });
    }
  });

  test("skl6_a_session_that_cannot_show_a_card_keeps_the_proposal_and_says_so", async () => {
    const answer = await callManagerNodeTool(managerDeps(), SKILL_PROPOSE_TOOL, ASK);
    expect(answer).toMatchObject({ ok: true, card: "not shown" });
    expect((answer as { next?: string }).next).toContain("Settings › Proposals");
    const id = String((answer as { proposal?: unknown }).proposal);
    expect(await readSkillProposal(base, id)).toBeDefined();
  });

  test("skl6_the_card_tool_is_served_and_only_where_a_card_can_be_shown", () => {
    expect(MANAGER_NODE_TOOL_NAMES).toContain("show_skill_proposal");
    expect(LOCAL_ONLY_TOOLS).toContain("show_skill_proposal");
  });
});
