/** TASK-DRME: the daemon reads only the task sources it may start a task of. */
import { describe, expect, test } from "bun:test";
import type { TaskAdapterCapabilities } from "@kodel-ai/pipeline-core";
import { readableSources, type ServeTasksPort } from "../src/serve/daemon";

const startable: TaskAdapterCapabilities = {
  subtasks: true,
  runs: "full",
  comment: "append",
  fields: false,
  priority: true,
  types: false,
  provenance: true,
};
const readOnly: TaskAdapterCapabilities = { ...startable, runs: "none", provenance: false };

const port = (
  autostart: Record<string, unknown> | undefined,
  caps: Record<string, TaskAdapterCapabilities>,
): ServeTasksPort =>
  ({
    capabilities: startable,
    capabilitiesOf: (source: string) => caps[source],
    ...(autostart === undefined ? {} : { autostart: () => autostart }),
  }) as unknown as ServeTasksPort;

describe("TASK-DRME: the sources the daemon reads", () => {
  test("drme_daemon_skips_a_source_it_cannot_start_or_whose_autostart_is_off", () => {
    expect(
      readableSources(
        port(
          { local: "all", orion: "off", gh: "all" },
          { local: startable, orion: readOnly, gh: startable },
        ),
      ),
    ).toEqual(["local", "gh"]);
    // A source it cannot start is skipped even with its autostart on.
    expect(
      readableSources(port({ local: "all", orion: "all" }, { local: startable, orion: readOnly })),
    ).toEqual(["local"]);
  });

  test("drme_daemon_reads_in_one_call_when_every_source_qualifies_or_none_is_named", () => {
    expect(
      readableSources(port({ local: "all", gh: "all" }, { local: startable, gh: startable })),
    ).toBeUndefined();
    expect(readableSources(port(undefined, {}))).toBeUndefined();
  });
});
