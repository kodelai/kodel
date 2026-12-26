/**
 * TASK-S8RK, found in the e2e run of 2026-12-18: the window names a check for a person by what it runs ("Command: node
 * --test"), not by its id in the run (`implement/command#2`), in the outdated pin, the override and the approval.
 */
import { describe, expect, test } from "bun:test";
import type { RunStep } from "@kodel-ai/run-feed";
import { checkTitlesOf, withCheckTitles } from "../../ui/src/check-titles";

const step = (checks: RunStep["checks"]): RunStep =>
  ({
    slug: "implement",
    name: "implement",
    status: "passed",
    attempt: 1,
    holder: null,
    checks,
  }) as RunStep;

describe("s8rk e2e: checks named for a person", () => {
  test("s8rk_e2e_check_titles_name_what_a_check_runs", () => {
    const titles = checkTitlesOf([
      step([
        {
          id: "implement/command#1",
          index: 0,
          kind: "command",
          label: "Command",
          what: "node scripts/fmt.mjs",
          status: "passed",
        },
        {
          id: "implement/command#2",
          index: 1,
          kind: "command",
          label: "Command",
          what: `if [ -f /a/very/long/path/to/a/toggle/file ]; then echo 'policy: blocked'; exit 1; fi\necho ok`,
          status: "failed",
        },
        { id: "implement/agent#1", index: 2, kind: "agent", label: "Review", status: "passed" },
      ]),
    ]);
    expect(titles.get("implement/command#1")).toBe("Command: node scripts/fmt.mjs");
    // A long command is cut to its first line and a length a pin can show.
    expect(titles.get("implement/command#2")?.length).toBeLessThanOrEqual("Command: ".length + 60);
    expect(titles.get("implement/command#2")?.endsWith("…")).toBe(true);
    expect(titles.get("implement/agent#1")).toBe("Review");
    // The names the node gives in a refusal read the same way; an id the feed does not know stays.
    expect(withCheckTitles("implement: implement/command#1, notes: notes/command#1", titles)).toBe(
      "implement: Command: node scripts/fmt.mjs, notes: notes/command#1",
    );
  });
});
