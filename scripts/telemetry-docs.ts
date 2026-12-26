/**
 * Makes `docs/telemetry.md` from the lists the code sends by, so the published list cannot differ from it:
 * `bun scripts/telemetry-docs.ts` writes it, `--check` fails when the file is not what the code says.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIONS,
  APP_ACTIONS,
  ARCHS,
  BUILTIN_PLUGINS,
  CHANNELS,
  CHOICES,
  CLIENTS,
  CODES,
  CONFIG_URL,
  CONSENT_VERSION,
  CONTROLS,
  CRASHES,
  DELETE_URL,
  DIALOGS,
  EVENTS,
  type EventDef,
  FEATURES,
  MAX_BATCH_EVENTS,
  MAX_EVENT_AGE_MS,
  ONBOARDING_CHOICES,
  ONBOARDING_STEPS,
  type PropDef,
  ROUTE_ACTIONS,
  SCREENS,
  SECTIONS,
  SETTING_IDS,
  SOCKET_ACTIONS,
  SYSTEMS,
} from "../packages/node-client/src/telemetry/index";

export const DOC_PATH = join(import.meta.dirname, "../docs/telemetry.md");

const code = (word: string) => `\`${word}\``;

/** Lists too long for a cell stand below the events, once. */
const LISTS: [string, readonly string[], string][] = [
  [
    "Screens",
    SCREENS,
    "`screen` of an event of a window. `panel_…` opens beside another; `app_…` is the desktop app's.",
  ],
  ["Sections", SECTIONS, "The sections of the settings and the tabs of Plugins."],
  ["Steps of the first run", ONBOARDING_STEPS, "In their order."],
  ["Choices in the first run", ONBOARDING_CHOICES, ""],
  ["Dialogs", DIALOGS, ""],
  ["Controls", CONTROLS, "Controls that change nothing on the node."],
  [
    "Actions",
    ACTIONS,
    "What a person does by a call to the node, a live connection or the desktop app.",
  ],
  ["Choices of an action", CHOICES, ""],
  ["Settings", SETTING_IDS, "By their id in the catalog (`docs/settings.md`); never the value."],
  ["Features", FEATURES, ""],
  ["Plugins", BUILTIN_PLUGINS, "Kodel's own; any other is only counted."],
  ["Crashes", CRASHES, ""],
  ["Error codes", CODES, ""],
];

function typeOf(def: PropDef): string {
  if (def.type === "int") return "number";
  if (def.type === "bool") return "yes or no";
  if (def.type === "day") return "a day";
  const list = LISTS.find(([, words]) => words === def.of);
  const words =
    list !== undefined
      ? `[${list[0]}](#${list[0].toLowerCase().replaceAll(" ", "-")})`
      : def.of.map(code).join(", ");
  return def.type === "counts"
    ? `numbers by: ${words}`
    : def.type === "enums"
      ? `any of: ${words}`
      : words;
}

function eventsOf(source: EventDef["source"]): string {
  return Object.entries(EVENTS as Record<string, EventDef>)
    .filter(([, def]) => def.source === source)
    .map(([name, def]) => {
      const rows = Object.entries(def.props).map(
        ([key, prop]) =>
          `| ${code(key)}${prop.optional === true ? " (if any)" : ""} | ${typeOf(prop)} | ${prop.note} |`,
      );
      const table =
        rows.length === 0
          ? ""
          : `\n\n| Property | Values | What it is |\n| --- | --- | --- |\n${rows.join("\n")}`;
      return `### ${code(name)}\n\n${def.why}${table}`;
    })
    .join("\n\n");
}

function uncounted(): string {
  const by = new Map<string, string[]>();
  for (const [route, rule] of Object.entries({ ...ROUTE_ACTIONS, ...SOCKET_ACTIONS })) {
    if (typeof rule === "string") continue;
    by.set(rule.not_counted, [...(by.get(rule.not_counted) ?? []), route]);
  }
  return [...by].map(([why, routes]) => `- ${why}: ${routes.map(code).join(", ")}`).join("\n");
}

export function telemetryDoc(): string {
  const days = MAX_EVENT_AGE_MS / 86_400_000;
  return `<!-- Made by scripts/telemetry-docs.ts from packages/node-client/src/telemetry. Do not edit it by hand. -->

# Usage data

Kodel can send its makers what people use, leave unused and stumble on. It is **off until you turn it on**: before that
nothing is recorded, stored or requested, and no ID exists. It is linked to a random ID, not to you.

**Never sent:** code, prompts, the text of tasks, messages or errors, paths, addresses, names of projects, repositories,
branches, pipelines or other people's plugins, your email, keys and secrets, or anything you typed. An event has no
free text: a value is a word of a list on this page, a number, a yes or no, or a day. A value in no list is sent as
\`other\` or not at all.

## Turning it on and off

- Kodel asks once, in the window. **Settings › Usage data** changes the answer and shows your ID and what went last.
- \`kodel telemetry status\` says what is on and why; \`kodel telemetry on\` and \`off\` change the answer of the node's
  machine (a person's commands, at a terminal). A manager may propose it as a setting; it takes effect only when you accept.
- \`DO_NOT_TRACK=1\` or \`KODEL_TELEMETRY=0\` in the environment of kodel keeps it off, whatever was answered, and nobody
  is asked. So does \`CI\`.
- A build that is not a release sends nothing. Nothing is collected in Russia, by the time zone of the system.
- **Turning it off deletes what was sent under the ID.** The ID is dropped at once; the request is repeated until the
  receiver confirms it. Turning it on again makes a new ID.
- A new kind of data, purpose or recipient is a new version of the consent (now ${CONSENT_VERSION}), and everybody is asked again.

Who answers for what:

| Where | What it covers | Whose answer |
| --- | --- | --- |
| The node | the totals of its runs, once a day | one for the node, with who gave it |
| A browser | what is done in it, sent through the node | one per browser; paused while the node's is off |
| The desktop app | what is done in it, and its own node | one for both |

## Where it goes

A client asks \`${CONFIG_URL}\` for the address of the receiver, only after consent, and sends there. It takes no
address but \`https://telemetry.kodel.ai\` or \`https://telemetry-<region>.kodel.ai\` and follows no redirect. A deletion
always goes to \`${DELETE_URL}\`. A browser talks only to its node, which passes the events on.

The receiver is a Cloudflare Worker over a D1 database in the EU (\`services/telemetry\`). It keeps the events for 12
months, then deletes them. It stores no IP address and no browser string, and shares the events with nobody.

## The receiver

It checks a batch with the code the clients use and drops what is not on this page. Its code, its database and the
reports made from it are in \`services/telemetry\`. \`KODEL_TELEMETRY_URL\` sends to a receiver on your own machine
instead (an address of this machine and no other), which is how it is tested.

## Format

\`POST <receiver>/v1/events\`, at most ${MAX_BATCH_EVENTS} events, none older than ${days} days:

\`\`\`json
{
  "v": 1,
  "batch_id": "<uuid>",
  "sent_at": "2026-12-26T11:32:10.000Z",
  "install_id": "<the random ID>",
  "consent_v": ${CONSENT_VERSION},
  "events": [
    {
      "id": "<uuid>",
      "seq": 42,
      "time": "2026-12-26T11:32:04.120Z",
      "name": "action_done",
      "source": "ui",
      "session_id": "<uuid, new after 30 minutes without use>",
      "screen": "work",
      "context": { "client": "web", "app_version": "0.5.0", "channel": "stable", "os": "macos", "locale": "en" },
      "props": { "action": "gate_decide", "choice": "approved", "ms": 180 }
    }
  ]
}
\`\`\`

\`context\` is the client (${CLIENTS.map(code).join(", ")}), its version and channel (${CHANNELS.map(code).join(", ")}), the
system (${SYSTEMS.map(code).join(", ")}), its version and processor (${ARCHS.map(code).join(", ")}) where the client knows them,
and the language alone, without a region. A window sends every 30 seconds and when it is left; what could not be sent is
kept in memory for the next try and never written to a disk.

The files of the machine: \`<state base>/telemetry/state.json\` holds the answer, the ID and the deletions not yet
confirmed. A browser keeps its answer in its own storage.

## Events of the window

${eventsOf("ui")}

## Events of the node

${eventsOf("node")}

## Lists

${LISTS.map(([title, words, note]) => `### ${title}\n\n${note === "" ? "" : `${note}\n\n`}${words.map(code).join(", ")}`).join("\n\n")}

The actions of the desktop app are ${APP_ACTIONS.map(code).join(", ")}.

## Calls that are not counted

${uncounted()}

## Adding an event

The rules are in \`AGENTS.md\`, "Usage data". The lists are in \`packages/node-client/src/telemetry\`; tests fail when a
route, a screen, a section, a dialog or a control has no name there. After a change run \`bun scripts/telemetry-docs.ts\`.
`;
}

if (import.meta.main) {
  const text = telemetryDoc();
  if (process.argv.includes("--check")) {
    if (readFileSync(DOC_PATH, "utf8") !== text) {
      console.error(
        "docs/telemetry.md is not what the code says: run bun scripts/telemetry-docs.ts",
      );
      process.exit(1);
    }
  } else writeFileSync(DOC_PATH, text);
}
