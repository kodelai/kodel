/**
 * The topics `settings_docs` serves (TASK-9W9E): the prose is in `agent-docs/settings/*.md`, embedded in the build,
 * and the table of a topic's settings is made from the catalog, so the two cannot drift apart.
 */
import agents from "../../agent-docs/settings/agents.md" with { type: "text" };
import history from "../../agent-docs/settings/history.md" with { type: "text" };
import isolation from "../../agent-docs/settings/isolation.md" with { type: "text" };
import manager from "../../agent-docs/settings/manager.md" with { type: "text" };
import mcpAccess from "../../agent-docs/settings/mcp-access.md" with { type: "text" };
import overview from "../../agent-docs/settings/overview.md" with { type: "text" };
import pipelines from "../../agent-docs/settings/pipelines.md" with { type: "text" };
import ports from "../../agent-docs/settings/ports.md" with { type: "text" };
import projects from "../../agent-docs/settings/projects.md" with { type: "text" };
import rights from "../../agent-docs/settings/rights.md" with { type: "text" };
import sandbox from "../../agent-docs/settings/sandbox.md" with { type: "text" };
import secrets from "../../agent-docs/settings/secrets.md" with { type: "text" };
import tasks from "../../agent-docs/settings/tasks.md" with { type: "text" };
import usageData from "../../agent-docs/settings/usage-data.md" with { type: "text" };
import voice from "../../agent-docs/settings/voice.md" with { type: "text" };
import { type SettingDef, settingsOf } from "./catalog";

const MARKER = "<!-- reference -->";

const PROSE: Readonly<Record<string, string>> = {
  overview,
  isolation,
  sandbox,
  agents,
  tasks,
  pipelines,
  rights,
  history,
  secrets,
  projects,
  manager,
  voice,
  "mcp-access": mcpAccess,
  ports,
  "usage-data": usageData,
};

export const SETTINGS_TOPICS: readonly string[] = Object.keys(PROSE);

const EFFECT_WORDS: Readonly<Record<SettingDef["effect"], string>> = {
  now: "now",
  next_run: "from the next run",
  next_agent: "from the next agent",
  node_restart: "after a restart of the node",
};

const valuesOf = (def: SettingDef): string => {
  switch (def.control.kind) {
    case "switch":
      return "on, off";
    case "choice":
      return def.control.options.map((o) => `\`${o.value}\``).join(", ");
    case "number":
      return `${def.control.min ?? "…"} to ${def.control.max ?? "…"}${def.optional ? ", or empty" : ""}`;
    case "text":
      return def.optional ? "text, or empty" : "text";
    case "stored":
      return "typed by the person in the card";
    case "plate":
      return "a button to a screen";
    case "paths":
      return "folders, absolute or under `~/`";
  }
};

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function table(topic: string): string {
  const defs = settingsOf({ topic });
  if (defs.length === 0) return "";
  const rows = defs.map(
    (def) =>
      `| \`${def.id}\` | ${cell(def.label)}: ${cell(def.help)}${def.warning ? ` ${cell(def.warning)}` : ""} | ${cell(valuesOf(def))} | ${def.default === undefined ? "—" : `\`${String(def.default)}\``} | ${EFFECT_WORDS[def.effect]} |`,
  );
  return [
    "| Setting | What it does | Values | Default | Takes effect |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** The index of the topics, each with its first line. */
export function settingsTopicIndex(): { topic: string; title: string }[] {
  return SETTINGS_TOPICS.map((topic) => ({
    topic,
    title: (PROSE[topic] ?? "").split("\n")[0]?.replace(/^#\s*/, "") ?? topic,
  }));
}

/** The text of a topic with its table of settings, or undefined for a topic there is not. */
export function settingsTopic(topic: string): string | undefined {
  const prose = PROSE[topic];
  if (prose === undefined) return undefined;
  const ref = table(topic);
  return prose.includes(MARKER) ? prose.replace(MARKER, ref) : prose;
}
