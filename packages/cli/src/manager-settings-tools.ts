/**
 * The settings tools of the node's manager (TASK-9W9E, `docs/settings.md`): it reads the docs of the settings and
 * their values, and proposes a change the person accepts, edits or discards in a card. No tool applies one: the
 * person does, from a paired device. A credential's value never passes here: a proposal names the line and the
 * person types it in the card.
 */
import type { SettingsService } from "@kodel-ai/local";
import { failure, type ToolResult } from "@kodel-ai/pipeline-core";
import { MAX_PROPOSAL_LINES } from "@kodel-ai/pipeline-core/settings";
// The prose of the topics is text imported by the build: only the server reads it, not every user of the catalog.
import { settingsTopic, settingsTopicIndex } from "@kodel-ai/pipeline-core/settings/topics";
import { z } from "zod/v3";

export const SETTINGS_DOCS_TOOL = "settings_docs";
export const SETTINGS_GET_TOOL = "settings_get";
export const SETTINGS_PROPOSE_TOOL = "settings_propose_change";
export const SETTINGS_TOOLS = [
  SETTINGS_DOCS_TOOL,
  SETTINGS_GET_TOOL,
  SETTINGS_PROPOSE_TOOL,
] as const;

/** What the manager's server needs of the settings: it reads and proposes, nothing else. */
export type ManagerSettings = Pick<SettingsService, "view" | "propose" | "proposal">;

const id = z.string().min(1).max(200);
const scope = z
  .enum(["node", "project"])
  .describe(
    "`project`: the settings of one project (name it); `node`: the node's, for every project.",
  );
const project = z.string().min(1).max(64).describe("The id of a project of the node.");
const value = z.union([z.boolean(), z.number(), z.string().max(8_192), z.null()]);

export const SETTINGS_SHAPES = {
  [SETTINGS_DOCS_TOOL]: {
    topic: z
      .string()
      .min(1)
      .max(64)
      .describe("A topic; without it, the list of topics.")
      .optional(),
  },
  [SETTINGS_GET_TOOL]: {
    scope,
    project: project.optional(),
    section: z.string().min(1).max(64).describe("Only the settings of this section.").optional(),
    topic: z.string().min(1).max(64).describe("Only the settings of this topic.").optional(),
    ids: z.array(id).min(1).max(40).describe("Only these settings, by id.").optional(),
  },
  [SETTINGS_PROPOSE_TOOL]: {
    scope,
    project: project.optional(),
    title: z
      .string()
      .min(1)
      .max(120)
      .describe("What the change does, in the person's words: one line."),
    summary: z
      .string()
      .max(4_000)
      .describe("Why, in a sentence or two; the person reads it in the chat."),
    changes: z
      .array(
        z.union([
          z.object({ setting: id, to: value }).strict(),
          z.object({ setting: id, stored: z.enum(["set", "remove"]) }).strict(),
          z.object({ setting: id, plate: z.literal(true) }).strict(),
        ]),
      )
      .min(1)
      .max(MAX_PROPOSAL_LINES)
      .describe(
        'Each line: { setting, to } for a value (`null` empties an optional one); { setting, stored: "set" | "remove" } for a credential the person types in the card; { setting, plate: true } for a button to a screen (a token is made there). Never a credential\'s value.',
      ),
  },
} as const;

export const SETTINGS_TOOL_INFO: Readonly<
  Record<(typeof SETTINGS_TOOLS)[number], { title: string; description: string; readOnly: boolean }>
> = {
  [SETTINGS_DOCS_TOOL]: {
    title: "The docs of the node's and projects' settings",
    description:
      "Use it when the person asks how kodel is set up or what a setting does (isolation, the sandbox, agents, tasks, voice, MCP access): without a topic the list of topics, with one its text and the table of its settings. Read it before you answer about settings.",
    readOnly: true,
  },
  [SETTINGS_GET_TOOL]: {
    title: "The settings of the node or a project, as they are now",
    description:
      "Use it when you answer about the settings: each setting with its value now and where it comes from (`file`, `default`, `flag`). A credential shows only whether it is stored, never its value. Name a setting to the person by its label.",
    readOnly: true,
  },
  [SETTINGS_PROPOSE_TOOL]: {
    title: "Propose a change of settings to the person",
    description:
      "Use it when the person agreed to a change of settings: it keeps your proposal and shows it as a card, where the person changes any value, leaves lines out and accepts or discards it. Nothing changes until they accept; you never apply settings. Name every setting a value requires in the same call (the Docker image with the Docker sandbox).",
    readOnly: false,
  },
};

export const SETTINGS_INSTRUCTIONS = `Settings: when the person asks how the node or a project is set up (do tasks run in isolation, which sandbox, how many agents), read \`${SETTINGS_DOCS_TOOL}\` and \`${SETTINGS_GET_TOOL}\` and answer from them. When they agree to a change, call \`${SETTINGS_PROPOSE_TOOL}\`: it shows a card where they accept, edit or discard it; you never apply settings. Never ask for a credential in the chat: propose its line ({ setting, stored: "set" }) and the card has a field for it. A token for an MCP client is made by the person: propose { setting: "node.mcp.token", plate: true }.`;

/** One call of a settings tool. `projects`: the projects this connection sees; `everyProject`: whether it sees all. */
export async function callSettingsTool(
  settings: ManagerSettings | undefined,
  name: string,
  raw: Record<string, unknown>,
  context: {
    projects: readonly string[];
    everyProject: boolean;
    session?: string;
    conversation?: string;
    access?: string;
    showCard(proposal: string): Promise<boolean>;
  },
): Promise<ToolResult> {
  if (name === SETTINGS_DOCS_TOOL) {
    const parsed = z.object(SETTINGS_SHAPES[SETTINGS_DOCS_TOOL]).strict().safeParse(raw);
    if (!parsed.success)
      return failure("INVALID_ARGUMENTS", parsed.error.issues[0]?.message ?? "bad call");
    if (parsed.data.topic === undefined) return { ok: true, topics: settingsTopicIndex() };
    const text = settingsTopic(parsed.data.topic);
    return text === undefined
      ? failure(
          "UNKNOWN_TOPIC",
          `there is no topic "${parsed.data.topic}"; call ${SETTINGS_DOCS_TOOL} without one`,
        )
      : { ok: true, topic: parsed.data.topic, text };
  }
  if (settings === undefined)
    return failure("HISTORY_UNAVAILABLE", "this node serves no settings here");
  const scopeOf = (given: { scope: "node" | "project"; project?: string | undefined }) => {
    if (given.scope === "node") {
      return context.everyProject
        ? undefined
        : failure(
            "INVALID_ARGUMENTS",
            "NOT_ALLOWED: the node's settings are for a connection that sees every project",
          );
    }
    const named =
      given.project ?? (context.projects.length === 1 ? context.projects[0] : undefined);
    if (named === undefined)
      return failure("INVALID_ARGUMENTS", "PROJECT_REQUIRED: name the project");
    if (!context.projects.includes(named)) {
      return failure("INVALID_ARGUMENTS", `UNKNOWN_PROJECT: the node serves no project "${named}"`);
    }
    return named;
  };
  if (name === SETTINGS_GET_TOOL) {
    const parsed = z.object(SETTINGS_SHAPES[SETTINGS_GET_TOOL]).strict().safeParse(raw);
    if (!parsed.success)
      return failure("INVALID_ARGUMENTS", parsed.error.issues[0]?.message ?? "bad call");
    const named = scopeOf(parsed.data);
    if (typeof named === "object") return named;
    const views = await settings.view({
      scope: parsed.data.scope,
      node: context.everyProject,
      ...(named === undefined ? {} : { project: named }),
      ...(parsed.data.section === undefined ? {} : { section: parsed.data.section }),
      ...(parsed.data.topic === undefined ? {} : { topic: parsed.data.topic }),
      ...(parsed.data.ids === undefined ? {} : { ids: parsed.data.ids }),
    });
    return {
      ok: true,
      settings: views.map(({ control: _c, help: _h, ...rest }) => rest),
    };
  }
  if (name === SETTINGS_PROPOSE_TOOL) {
    const parsed = z.object(SETTINGS_SHAPES[SETTINGS_PROPOSE_TOOL]).strict().safeParse(raw);
    if (!parsed.success) {
      return failure(
        "INVALID_ARGUMENTS",
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    const named = scopeOf(parsed.data);
    if (typeof named === "object") return named;
    const { proposal, replaced } = await settings.propose({
      scope: parsed.data.scope,
      node: context.everyProject,
      ...(named === undefined ? {} : { project: named }),
      title: parsed.data.title,
      summary: parsed.data.summary,
      lines: parsed.data.changes,
      by: {
        ...(context.session === undefined ? {} : { session: context.session }),
        ...(context.conversation === undefined ? {} : { conversation: context.conversation }),
        ...(context.access === undefined ? {} : { access: context.access }),
      },
    });
    const shown = await context.showCard(proposal.id).catch(() => false);
    return {
      ok: true,
      status: "proposed",
      proposal: proposal.id,
      lines: proposal.lines.length,
      ...(replaced.length === 0 ? {} : { replaced }),
      card: shown ? "shown" : "not shown",
      next: shown
        ? "It is shown to the person as a card: they change values, leave lines out and accept or discard it there. Say in a sentence why; do not repeat the card. When they decide, a note that starts with `Kodel: from your card` tells you."
        : "The person sees it in Settings › Proposals of kodel's window and in the inbox, where they accept or discard it. Tell them in a sentence what you proposed and why.",
    };
  }
  return failure("INVALID_ARGUMENTS", `there is no tool "${name}"`);
}
