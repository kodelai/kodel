/**
 * The scenarios of the run feed (TASK-PSJR). Each is a tiny project ("greeter"), a pipeline whose checks are cheap
 * shell commands that pass or fail on purpose, a task, and what the fake agent does. `docs/scenarios.md` lists them.
 */
import type { FakeClaudePlaybook } from "../../fake-claude-stream";
import { drive, driving, edit, glob, grep, read, reply, say, sh, WAKE, wait, write } from "./tools";
import type { FeedScenario } from "./types";

const README = "# Greeter\n\nA tiny project the scenarios of the run feed work on.\n";
const HELLO = 'export function hello(name) {\n  return "Hello, " + name;\n}\n';
const GREET = 'export function greet(name) {\n  return "Hello, " + name + "!";\n}\n';
const GREET_WRONG = 'export function greeting(name) {\n  return "Hello " + name;\n}\n';
const TEST = "#!/bin/sh\nset -e\ngrep -q 'export function greet(' src/greet.js\necho 'greet: ok'\n";
const PLAN = [
  "# Plan: greet()",
  "",
  "## Goal",
  "Rename hello() to greet() and end the greeting with an exclamation mark.",
  "",
  "## Steps",
  "1. Change src/greet.js.",
  "2. Add test/run.sh.",
  "",
].join("\n");

const FILES: Record<string, string> = {
  "README.md": README,
  "src/greet.js": HELLO,
};

const TASK = {
  title: "Greet with an exclamation mark",
  body: 'Rename hello() in src/greet.js to greet(), end the greeting with "!", and add a test (test/run.sh).',
};

const CHECK_GREET = `      - { kind: command, command: "grep -q 'export function greet(' src/greet.js" }`;

const lines = (...parts: string[]): string => `${parts.join("\n")}\n`;

/** The reply to a person's message, with a pause so it reads as typed. */
const answerTo = (...extra: ReturnType<typeof say>[]) =>
  reply(
    say(
      'You wrote: "$MESSAGE". Thanks: I keep it in mind. The greeting stays one line, and the test only greps for greet().',
    ),
    ...extra,
  );

const planning: FakeClaudePlaybook = {
  steps: [
    say("Let me look at the project first."),
    glob("**/*", ["README.md", "src/greet.js"]),
    read("README.md", README),
    read("src/greet.js", HELLO),
    grep("hello", "src/greet.js:1:export function hello(name) {"),
    write("PLAN.md", PLAN),
    say("The plan is in PLAN.md: rename hello() to greet(), add the exclamation mark, add a test."),
  ],
  summary: "Wrote **PLAN.md**: rename `hello()` to `greet()`, add `!`, add `test/run.sh`.",
};

const implementing: FakeClaudePlaybook = {
  steps: [
    say("Implementing the plan."),
    read("PLAN.md", PLAN),
    write("src/greet.js", GREET),
    write("test/run.sh", TEST),
    sh("sh test/run.sh", "Run the test"),
    say("greet() is in place and the test passes."),
  ],
  summary: "Renamed `hello()` to `greet()`; `test/run.sh` passes.",
};

const finishing: FakeClaudePlaybook = [
  say("All done: greet() says hello with an exclamation mark, and test/run.sh checks it."),
];

const anyStep: FakeClaudePlaybook = [say("Working on $STEP."), sh("ls", "List the project")];

// ── psjr ────────────────────────────────────────────────────────────────────────

const psjr: FeedScenario = {
  name: "psjr",
  title: "The person writes in the middle of a long step; the answer lands under the question",
  covers: ["A1", "A2", "A3", "A4", "A6", "B3", "F1"],
  pipeline: {
    name: "psjr",
    yaml: lines(
      "version: 1",
      "name: psjr",
      "description: A plan, a long implementation the person writes into, a review gate.",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      '    prompt: "Plan the change for: {{task}}. Write PLAN.md."',
      "    checks:",
      '      - { kind: command, command: "test -s PLAN.md" }',
      "  - slug: impl",
      "    kind: agent",
      "    expected_duration: 60",
      '    prompt: "Implement PLAN.md."',
      "    checks:",
      CHECK_GREET,
      "  - slug: review",
      "    kind: human",
      '    prompt: "Review the greeting. Approve, or reject with what is wrong."',
      "  - slug: finish",
      "    kind: agent",
      '    prompt: "Say what was done."',
      "edges:",
      "  - { from: plan, to: impl }",
      "  - { from: impl, to: review }",
      "  - { from: review, to: finish, when: approved }",
      "  - { from: review, to: impl, when: rejected }",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      plan: planning,
      impl: {
        steps: [
          say("Implementing the plan. It takes a while: write to me any time."),
          read("PLAN.md", PLAN),
          wait(5000),
          grep("hello", "src/greet.js:1:export function hello(name) {"),
          wait(5000),
          edit("src/greet.js", "export function hello(name)", "export function greet(name)"),
          edit("src/greet.js", 'return "Hello, " + name;', 'return "Hello, " + name + "!";'),
          wait(5000),
          write("test/run.sh", TEST),
          sh("sh test/run.sh", "Run the test"),
          wait(5000),
          say("greet() is in place and the test passes."),
        ],
        summary: "Renamed `hello()` to `greet()`; `test/run.sh` passes.",
      },
      finish: finishing,
      "*": anyStep,
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "While the step impl runs (about 20 seconds), write a message to the agent.",
    "The agent answers after its turn: the answer must stand under your message.",
    "At the gate review: approve; the run finishes.",
  ],
};

// ── question ────────────────────────────────────────────────────────────────────

const question: FeedScenario = {
  name: "question",
  title: "The agent asks the person two questions in the middle of a step",
  covers: ["B1", "A2"],
  pipeline: {
    name: "question",
    yaml: lines(
      "version: 1",
      "name: question",
      "description: A design the person settles by answering two questions, then the code.",
      "nodes:",
      "  - slug: design",
      "    kind: agent",
      '    prompt: "Design the change for: {{task}}. Write DESIGN.md. Ask the person what the code cannot tell."',
      "    checks:",
      '      - { kind: command, command: "test -s DESIGN.md" }',
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "Implement DESIGN.md."',
      "    checks:",
      CHECK_GREET,
      "edges:",
      "  - { from: design, to: impl }",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      design: [
        say("Reading the code before I decide anything."),
        read("src/greet.js", HELLO),
        grep("hello\\(", "README.md:3:A tiny project the scenarios of the run feed work on."),
        {
          askPerson: {
            message:
              "hello() is used nowhere else in the project, so the rename is safe. Two things the task does not settle.",
            questions: [
              {
                id: "Q-1",
                question: "Keep hello() as an alias of greet()?",
                context:
                  "src/greet.js exports hello() today; callers outside this repository may use it.",
                options: [
                  {
                    id: "A",
                    label: "Keep the alias",
                    leads_to: "hello() calls greet(); nothing breaks.",
                  },
                  {
                    id: "B",
                    label: "Remove hello()",
                    leads_to: "A clean rename; outside callers break.",
                  },
                ],
                recommendation: "A",
              },
              {
                id: "Q-2",
                question: "Which punctuation ends the greeting?",
                options: [
                  { id: "A", label: '"!"' },
                  { id: "B", label: '"."' },
                  { id: "C", label: "Nothing" },
                ],
                recommendation: "A",
              },
            ],
          },
        },
      ],
      "design:answered": {
        steps: [
          say("Thanks for the answers: writing the design with them."),
          write(
            "DESIGN.md",
            '# Design\n\n- greet(name) returns "Hello, <name>!".\n- hello() stays as an alias.\n',
          ),
          say("DESIGN.md is written."),
        ],
        summary: "**DESIGN.md**: `greet()` with `!`, `hello()` kept as an alias.",
      },
      impl: implementing,
      "*": anyStep,
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "The step design asks two questions: answer them (or keep the recommendations) and press Send.",
    "The agent goes on with your answers; the run finishes.",
  ],
};

// ── gate ────────────────────────────────────────────────────────────────────────

const gate: FeedScenario = {
  name: "gate",
  title: "A gate, a question of the person at the gate, and an edit that outdates the checks",
  covers: ["B3", "B4", "A6"],
  pipeline: {
    name: "gate",
    yaml: lines(
      "version: 1",
      "name: gate",
      "description: A plan the person approves before the code.",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      '    prompt: "Plan the change for: {{task}}. Write PLAN.md."',
      "    checks:",
      '      - { kind: command, command: "test -s PLAN.md" }',
      "      - { kind: command, command: \"grep -q '## Steps' PLAN.md\" }",
      "  - slug: approve",
      "    kind: human",
      '    prompt: "Read PLAN.md. Approve to start the code, or reject with a reason."',
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "Implement PLAN.md."',
      "    checks:",
      CHECK_GREET,
      "edges:",
      "  - { from: plan, to: approve }",
      "  - { from: approve, to: impl, when: approved }",
      "  - { from: approve, to: plan, when: rejected }",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [
      reply(
        say(
          'Good question ("$MESSAGE"). hello() may have callers outside this repository: I add a step to keep it.',
        ),
        edit("PLAN.md", "## Steps\n", "## Steps\n0. Keep hello() as an alias of greet().\n"),
        say(
          "PLAN.md is updated. The checks of the step ran on the old text, so they are outdated now.",
        ),
      ),
    ],
    rest: driving({ plan: planning, impl: implementing, "*": anyStep }),
  },
  guide: [
    "Board: open the task and press Start.",
    "At the gate approve: ask the agent something about the plan in the input.",
    "The agent answers and edits PLAN.md: the checks of plan show as outdated.",
    "Re-run the checks or approve; the run goes on to impl and finishes.",
  ],
};

// ── retry ───────────────────────────────────────────────────────────────────────

const retry: FeedScenario = {
  name: "retry",
  title: "A check fails; the second attempt passes; then a command step",
  covers: ["A6", "A7", "A5"],
  pipeline: {
    name: "retry",
    yaml: lines(
      "version: 1",
      "name: retry",
      "description: The code, the project's test as a command, then the docs.",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      '      - { kind: command, command: "sh test/run.sh" }',
      "  - slug: test",
      "    kind: command",
      '    command: "sh test/run.sh"',
      "  - slug: docs",
      "    kind: agent",
      '    prompt: "Mention greet() in README.md."',
      "    checks:",
      '      - { kind: command, command: "grep -q greet README.md" }',
      "edges:",
      "  - { from: impl, to: test }",
      "  - { from: test, to: docs }",
      "  - { from: test, to: impl, when: failed }",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      "impl#1": {
        steps: [
          say("A quick change first."),
          read("src/greet.js", HELLO),
          write("src/greet.js", GREET_WRONG),
          write("test/run.sh", TEST),
          say("Done, I think."),
        ],
        summary: "Renamed the function.",
      },
      impl: {
        steps: [
          say("The check says greet( is not there: I named it greeting(). Fixing that."),
          read("src/greet.js", GREET_WRONG),
          write("src/greet.js", GREET),
          sh("sh test/run.sh", "Run the test"),
        ],
        summary: "Fixed the name: `greet()`; the test passes.",
      },
      docs: [
        read("README.md", README),
        write("README.md", `${README}\nUse \`greet(name)\` to greet someone.\n`),
      ],
      "*": anyStep,
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "impl fails its check once (the function is named greeting) and passes on the second attempt.",
    "The command step test runs; docs finishes the run.",
  ],
};

// ── pause ───────────────────────────────────────────────────────────────────────

const pause: FeedScenario = {
  name: "pause",
  title: "Three failed checks in a row pause the run",
  covers: ["A7", "B5"],
  pipeline: {
    name: "pause",
    yaml: lines(
      "version: 1",
      "name: pause",
      "description: A step whose check keeps failing until the person steps in.",
      "defaults:",
      "  max_consecutive_failures: 3",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      "edges: []",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      "impl#1": [say("First try."), write("src/greet.js", GREET_WRONG)],
      "impl#2": [say("The check still fails; trying again."), write("src/greet.js", GREET_WRONG)],
      "impl#3": [say("Once more, the same way."), write("src/greet.js", GREET_WRONG)],
      impl: [say("After the pause: now with the right name."), write("src/greet.js", GREET)],
      "*": anyStep,
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "impl fails its check three times: the run pauses.",
    "Resume it from the window: the fourth attempt passes.",
  ],
};

// ── fork ────────────────────────────────────────────────────────────────────────

const fork: FeedScenario = {
  name: "fork",
  title: "A parallel fork of three steps worked by subagents; one asks the person",
  covers: ["D1", "D3", "D4", "D5"],
  pipeline: {
    name: "fork",
    yaml: lines(
      "version: 1",
      "name: fork",
      "description: A plan, three branches at once, and a merge.",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      '    prompt: "Plan the change for: {{task}}. Write PLAN.md."',
      "    checks:",
      '      - { kind: command, command: "test -s PLAN.md" }',
      "  - slug: api",
      "    kind: agent",
      '    prompt: "Write the code: src/greet.js."',
      "    checks:",
      CHECK_GREET,
      "  - slug: ui",
      "    kind: agent",
      '    prompt: "Write ui.md: how the greeting is shown."',
      "    checks:",
      '      - { kind: command, command: "test -s ui.md" }',
      "  - slug: docs",
      "    kind: agent",
      '    prompt: "Write docs.md."',
      "    checks:",
      '      - { kind: command, command: "test -s docs.md" }',
      "  - slug: merge",
      "    kind: agent",
      "    join: all",
      '    prompt: "Check the three branches fit together."',
      "edges:",
      "  - { from: plan, to: api }",
      "  - { from: plan, to: ui }",
      "  - { from: plan, to: docs }",
      "  - { from: api, to: merge }",
      "  - { from: ui, to: merge }",
      "  - { from: docs, to: merge }",
    ),
  },
  files: FILES,
  config: ["agents:", "  subagents: yes"],
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving(
      {
        plan: planning,
        api: {
          steps: [
            say("Writing greet()."),
            read("src/greet.js", HELLO),
            wait(2000),
            write("src/greet.js", GREET),
            sh("grep -n greet src/greet.js", "Check the rename"),
          ],
          summary: "`greet()` written.",
        },
        ui: [
          say("Looking at how the greeting is shown."),
          wait(1000),
          {
            askPerson: {
              message: "The task does not say where the greeting is shown.",
              questions: [
                {
                  id: "Q-1",
                  question: "Where is the greeting shown?",
                  options: [
                    { id: "A", label: "In the terminal" },
                    { id: "B", label: "On a web page" },
                  ],
                  recommendation: "A",
                },
              ],
            },
          },
        ],
        "ui:answered": {
          steps: [
            say("Thanks: writing ui.md for that."),
            write("ui.md", "# UI\n\nThe greeting is printed.\n"),
          ],
          summary: "**ui.md** written with the person's answer.",
        },
        docs: {
          steps: [
            say("Writing the docs."),
            wait(3000),
            write("docs.md", "# greet\n\n`greet(name)` greets.\n"),
          ],
          summary: "**docs.md** written.",
        },
        merge: [say("The three branches fit together."), sh("ls", "List the project")],
        "*": anyStep,
      },
      { subagents: true },
    ),
  },
  guide: [
    "Board: open the task and press Start.",
    "After plan, three subagents work api, ui and docs at once; ui asks you a question.",
    "Answer it: ui goes on, then merge, and the run finishes.",
  ],
};

// ── subagent ────────────────────────────────────────────────────────────────────

const subagent: FeedScenario = {
  name: "subagent",
  title: "Task subagents inside one step",
  covers: ["D5", "A2"],
  pipeline: {
    name: "subagent",
    yaml: lines(
      "version: 1",
      "name: subagent",
      "description: One step whose agent sends subagents to explore and to write the test.",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      '      - { kind: command, command: "sh test/run.sh" }',
      "edges: []",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      impl: {
        steps: [
          say("I send a subagent to explore the project first."),
          {
            subagent: {
              title: "Explore the project",
              type: "Explore",
              prompt: "Find every use of hello() and say where the tests live.",
              steps: [
                say("Looking for hello()."),
                glob("**/*.js", ["src/greet.js"]),
                grep("hello", "src/greet.js:1:export function hello(name) {"),
                read("src/greet.js", HELLO),
                say(
                  "hello() is defined in src/greet.js and used nowhere else. There are no tests yet.",
                ),
              ],
              result: "hello() is only in src/greet.js; no tests exist.",
            },
          },
          write("src/greet.js", GREET),
          {
            subagent: {
              title: "Write the test",
              prompt: "Write test/run.sh that checks greet() exists, and run it.",
              steps: [write("test/run.sh", TEST), sh("sh test/run.sh", "Run the test")],
              result: "test/run.sh written; it passes.",
            },
          },
          say("Both subagents are done: greet() is in place and tested."),
        ],
        summary: "`greet()` written; a subagent explored, another wrote the test.",
      },
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "The step impl shows two subagents, each with its own tool calls, folded under its Task.",
  ],
};

// ── gone ────────────────────────────────────────────────────────────────────────

const gone: FeedScenario = {
  name: "gone",
  title: "The agent's process exits in the middle of a step",
  covers: ["C1"],
  pipeline: {
    name: "gone",
    yaml: lines(
      "version: 1",
      "name: gone",
      "description: One step; the agent dies in the middle of it.",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      "edges: []",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      impl: [
        say("Starting on the rename."),
        read("src/greet.js", HELLO),
        sh("sleep 2; echo compiled", "Build"),
        say("Now the edit..."),
        { exit: 1, once: true },
        write("src/greet.js", GREET),
        say("Back again: the edit is done."),
      ],
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "The agent's process exits in the middle of impl: the feed says the agent is gone.",
    "Restart the agent from the window: the new one finishes the step.",
  ],
};

// ── denied ──────────────────────────────────────────────────────────────────────

const denied: FeedScenario = {
  name: "denied",
  title: "A tool the agent's permissions refuse",
  covers: ["C4"],
  pipeline: {
    name: "denied",
    yaml: lines(
      "version: 1",
      "name: denied",
      "description: One step; the agent tries a tool it may not use.",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      "edges: []",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      impl: {
        steps: [
          say("Renaming, then I push the branch."),
          write("src/greet.js", GREET),
          {
            deny: "Bash",
            input: { command: "git push origin HEAD", description: "Push the branch" },
          },
          say("I may not push: that is yours. The change is in the workdir."),
          {
            deny: "WebFetch",
            input: { url: "https://example.com/style-guide", prompt: "the greeting style" },
          },
          say("No web access either; the task says enough."),
        ],
        summary: "`greet()` written. Pushing was refused: push it yourself.",
      },
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "The feed shows two refused tools in impl; the step still passes.",
  ],
};

// ── stopped ─────────────────────────────────────────────────────────────────────

const stopped: FeedScenario = {
  name: "stopped",
  title: "The agent ends its turn without handing the step in",
  covers: ["B9"],
  pipeline: {
    name: "stopped",
    yaml: lines(
      "version: 1",
      "name: stopped",
      "description: One step; the agent stops before handing it in.",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "{{task}}"',
      "    checks:",
      CHECK_GREET,
      "edges: []",
    ),
  },
  files: FILES,
  task: TASK,
  script: {
    turns: [
      {
        match: WAKE,
        steps: [
          drive({
            impl: {
              steps: [
                say("Renaming hello() to greet()."),
                write("src/greet.js", GREET),
                say(
                  "The rename is done. Should I also keep hello() as an alias? I stop here until you say.",
                ),
              ],
              complete: false,
            },
          }),
        ],
      },
    ],
    repeat: [
      // Kodel wakes it on the step it left open (its turn, then a reminder): it still waits for the person.
      {
        match: WAKE,
        steps: [say("The step is still open: I wait for your answer about hello() first.")],
      },
      reply(
        say('You said: "$MESSAGE". Going on and handing the step in.'),
        drive({ impl: implementing }),
      ),
    ],
    rest: driving({ impl: implementing }),
  },
  guide: [
    "Board: open the task and press Start.",
    "The agent ends its turn with impl still open; kodel reminds it once (a mark in impl's log), and it stops again.",
    "The feed shows a step left without a hand-in, waiting for you.",
    'Write to the agent ("go on"): it hands the step in and the run finishes.',
  ],
};

// ── change ──────────────────────────────────────────────────────────────────────

const CHANGE_BASE = [
  "version: 1",
  "name: change",
  "description: One step; the agent proposes a docs step during the run.",
  "nodes:",
  "  - slug: impl",
  "    kind: agent",
  '    prompt: "{{task}}"',
  "    checks:",
  CHECK_GREET,
];

const change: FeedScenario = {
  name: "change",
  title: "The agent proposes a change of the pipeline during the run",
  covers: ["B10"],
  pipeline: { name: "change", yaml: lines(...CHANGE_BASE, "edges: []") },
  files: FILES,
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving({
      impl: {
        steps: [
          say("Renaming hello() to greet()."),
          write("src/greet.js", GREET),
          say(
            "README.md still says hello(): the pipeline has no step for the docs. I propose one.",
          ),
          {
            proposeChange: {
              pipeline: lines(
                ...CHANGE_BASE,
                "  - slug: docs",
                "    kind: agent",
                '    prompt: "Mention greet() in README.md."',
                "    checks:",
                '      - { kind: command, command: "grep -q greet README.md" }',
                "edges:",
                "  - { from: impl, to: docs }",
              ),
              summary: "Add a docs step after impl, so README.md follows the rename.",
            },
          },
        ],
        summary: "`greet()` written; proposed a docs step.",
      },
      docs: [read("README.md", README), write("README.md", `${README}\nUse \`greet(name)\`.\n`)],
      "*": anyStep,
    }),
  },
  guide: [
    "Board: open the task and press Start.",
    "impl proposes a docs step: the run stops after impl until you decide.",
    "Accept the change: the run goes on to docs and finishes.",
  ],
};

// ── all ─────────────────────────────────────────────────────────────────────────

const all: FeedScenario = {
  name: "all",
  title:
    "A long demo: subagent, gate, failed check, refused tool, question, findings, fork, final gate",
  covers: ["A1", "A2", "A3", "A5", "A6", "A7", "B1", "B3", "B4", "C4", "D1", "D3", "D5", "F1"],
  pipeline: {
    name: "all",
    yaml: lines(
      "version: 1",
      "name: all",
      "description: The whole tour of the run feed.",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      '    prompt: "Plan the change for: {{task}}. Write PLAN.md."',
      "    checks:",
      '      - { kind: command, command: "test -s PLAN.md" }',
      "  - slug: approve-plan",
      "    kind: human",
      '    prompt: "Read PLAN.md. Approve to start the code."',
      "  - slug: impl",
      "    kind: agent",
      '    prompt: "Implement PLAN.md."',
      "    checks:",
      CHECK_GREET,
      "  - slug: test",
      "    kind: command",
      '    command: "sh test/run.sh"',
      "  - slug: review",
      "    kind: agent",
      '    prompt: "Review the change. Report every problem as a finding."',
      "    checks:",
      "      - kind: result",
      "        columns:",
      "          severity: { enum: [major, minor] }",
      "          location: location",
      "          description: text",
      "        fail_when: { severity: [major] }",
      "        on_fail: blocking_findings",
      "  - slug: docs",
      "    kind: agent",
      '    prompt: "Write docs.md."',
      "    checks:",
      '      - { kind: command, command: "test -s docs.md" }',
      "  - slug: changelog",
      "    kind: agent",
      '    prompt: "Write CHANGELOG.md."',
      "    checks:",
      '      - { kind: command, command: "test -s CHANGELOG.md" }',
      "  - slug: wrap",
      "    kind: agent",
      "    join: all",
      '    prompt: "Check that everything fits."',
      "  - slug: ship",
      "    kind: human",
      '    prompt: "Ship it?"',
      "edges:",
      "  - { from: plan, to: approve-plan }",
      "  - { from: approve-plan, to: impl, when: approved }",
      "  - { from: approve-plan, to: plan, when: rejected }",
      "  - { from: impl, to: test }",
      "  - { from: test, to: review }",
      "  - { from: test, to: impl, when: failed }",
      "  - { from: review, to: docs }",
      "  - { from: review, to: changelog }",
      "  - { from: review, to: impl, when: blocking_findings }",
      "  - { from: docs, to: wrap }",
      "  - { from: changelog, to: wrap }",
      "  - { from: wrap, to: ship }",
      "  - { from: ship, to: impl, when: rejected }",
    ),
  },
  files: FILES,
  config: ["agents:", "  subagents: yes"],
  task: TASK,
  script: {
    repeat: [answerTo()],
    rest: driving(
      {
        plan: {
          steps: [
            say("Let me get a picture of the project first."),
            {
              subagent: {
                title: "Explore the project",
                type: "Explore",
                steps: [
                  glob("**/*", ["README.md", "src/greet.js"]),
                  read("src/greet.js", HELLO),
                  grep("hello", "src/greet.js:1:export function hello(name) {"),
                ],
                result: "hello() is only in src/greet.js; no tests.",
              },
            },
            write("PLAN.md", PLAN),
            say("The plan is in PLAN.md."),
          ],
          summary: "Wrote **PLAN.md**.",
        },
        "impl#1": {
          steps: [
            say("Implementing."),
            write("src/greet.js", GREET_WRONG),
            write("test/run.sh", TEST),
            sh("sh test/run.sh", "Run the test"),
          ],
          summary: "First version.",
        },
        "impl#2": [
          say(
            "The check failed: the function is greeting(), not greet(). Before I fix it: push the fix?",
          ),
          {
            deny: "Bash",
            input: { command: "git push origin HEAD", description: "Push the branch" },
          },
          {
            askPerson: {
              message: "Fixing the name. One thing the plan does not say.",
              questions: [
                {
                  id: "Q-1",
                  question: "Keep hello() as an alias of greet()?",
                  options: [
                    { id: "A", label: "Keep it" },
                    { id: "B", label: "Remove it" },
                  ],
                  recommendation: "A",
                },
              ],
            },
          },
        ],
        "impl#2:answered": {
          steps: [
            say("Thanks: fixing it your way."),
            write("src/greet.js", GREET),
            sh("sh test/run.sh", "Run the test"),
          ],
          summary: "`greet()` fixed; the test passes.",
        },
        impl: implementing,
        review: [
          say("Reviewing the change."),
          read("src/greet.js", GREET),
          {
            report: {
              rows: [
                {
                  id: "F1",
                  severity: "minor",
                  location: "src/greet.js:2",
                  description: "No check for an empty name.",
                },
              ],
              metrics: { files_checked: 2 },
            },
          },
          say("One minor finding; nothing blocks."),
        ],
        docs: {
          steps: [
            say("Writing docs.md."),
            wait(2000),
            write("docs.md", "# greet\n\n`greet(name)`.\n"),
          ],
        },
        changelog: {
          steps: [
            say("Writing the changelog."),
            wait(1000),
            write("CHANGELOG.md", "# Changelog\n\n- greet()\n"),
          ],
        },
        wrap: [say("Docs and changelog fit the change."), sh("ls", "List the project")],
        "*": anyStep,
      },
      { subagents: true },
    ),
  },
  guide: [
    "Board: open the task and press Start.",
    "plan sends a subagent, then the gate approve-plan waits: write a question, then approve.",
    "impl fails its check, then a push is refused and the agent asks you: answer.",
    "test runs as a command, review reports a minor finding, docs and changelog run at once.",
    "At ship: approve; the run finishes.",
  ],
};

export const FEED_SCENARIOS: readonly FeedScenario[] = [
  psjr,
  question,
  gate,
  retry,
  pause,
  fork,
  subagent,
  gone,
  denied,
  stopped,
  change,
  all,
];

export function feedScenario(name: string): FeedScenario | undefined {
  return FEED_SCENARIOS.find((scenario) => scenario.name === name);
}
