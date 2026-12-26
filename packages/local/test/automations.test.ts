import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AutomationStart,
  plannedStartId,
  START_VERSION,
} from "@kodel-ai/pipeline-core/automations";
import {
  artifactFiles,
  claimEnd,
  createStart,
  openArtifact,
  readArtifactVersions,
  readAutomations,
  readEnd,
  readStarts,
  startDir,
  writeArtifact,
} from "../src/automations";

const ID = "a-abcdefgh";
let base: string;
let root: string;
const NOW = Date.UTC(2026, 11, 28, 9);

const start = (id = plannedStartId("t-main", NOW)): AutomationStart => ({
  v: START_VERSION,
  id,
  automation: ID,
  by: { kind: "person" },
  asked_at: NOW,
  state: "starting",
  run: { as: "worker", project: { id: "shop" }, prompt: "look" },
  message: "look",
  time_minutes: 60,
});

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "auto-base-"));
  root = mkdtempSync(join(tmpdir(), "auto-root-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const keep = (name: string, from: Parameters<typeof writeArtifact>[0]["from"], more = {}) =>
  writeArtifact({
    base,
    automation: ID,
    start: start().id,
    name,
    from,
    redact: (t) => t.replaceAll("s3cret", "***"),
    now: NOW,
    ...more,
  });
const textOf = async (version?: number) => {
  const [file] = artifactFiles(await readArtifactVersions(base, ID, start().id));
  const record =
    version === undefined ? file?.latest : file?.versions.find((v) => v.version === version);
  if (record === undefined) throw new Error("no file");
  const { handle } = await openArtifact(base, ID, start().id, record);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
};

describe("the starts of an automation", () => {
  test("auto1_one_id_is_kept_once_whoever_asks", async () => {
    const made = await Promise.all(Array.from({ length: 8 }, () => createStart(base, start())));
    expect(made.filter(Boolean)).toHaveLength(1);
    expect((await readStarts(base, ID)).map((s) => s.id)).toEqual([start().id]);
    expect(readdirSync(join(base, "automations", ID, "starts"))).toEqual([start().id]);
  });

  test("auto1_a_start_has_one_end_the_first", async () => {
    await createStart(base, start());
    const end = (summary: string) => ({
      v: START_VERSION,
      at: NOW,
      by: "agent" as const,
      outcome: "done" as const,
      summary,
    });
    const won = await Promise.all(
      ["a", "b", "c"].map((s) => claimEnd(base, ID, start().id, end(s))),
    );
    expect(won.filter(Boolean)).toHaveLength(1);
    const summary = ["a", "b", "c"][won.indexOf(true)] ?? "";
    expect(await readEnd(base, ID, start().id)).toMatchObject({ summary });
  });

  test("auto1_a_definition_that_cannot_be_read_is_named_not_dropped", async () => {
    mkdirSync(join(base, "automations", ID), { recursive: true });
    writeFileSync(join(base, "automations", ID, "automation.json"), '{"v":99}');
    const read = await readAutomations(base);
    expect(read.automations).toEqual([]);
    expect(read.problems.map((p) => p.id)).toEqual([ID]);
  });
});

describe("the files of a start", () => {
  beforeEach(async () => {
    await createStart(base, start());
  });

  test("auto1_a_text_is_redacted_and_keeps_its_versions", async () => {
    await keep("audit.md", { content: "one s3cret" });
    const second = await keep("audit.md", { content: "two" });
    expect(second).toMatchObject({ version: 2, kind: "markdown" });
    expect(await textOf()).toBe("two");
    expect(await textOf(1)).toBe("one ***");
  });

  test("auto1_a_long_text_is_redacted_across_its_pieces", async () => {
    const long = `${"x".repeat(99)}\n`.repeat(30_000) + "s3cret\n" + "y\n".repeat(500_000);
    writeFileSync(join(root, "run.log"), long);
    await keep("run.log", { path: "run.log", root });
    expect(await textOf()).toBe(long.replace("s3cret", "***"));
  });

  test("auto1_a_binary_is_kept_as_it_is_and_only_its_newest_version", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);
    writeFileSync(join(root, "a.png"), bytes);
    await keep("a.png", { path: "a.png", root });
    writeFileSync(join(root, "a.png"), Buffer.concat([bytes, bytes]));
    const last = await keep("a.png", { path: "a.png", root });
    expect(last).toMatchObject({ kind: "image", mime: "image/png", version: 2, bytes: 24 });
    const [file] = artifactFiles(await readArtifactVersions(base, ID, start().id));
    expect(file?.versions.map((v) => v.version)).toEqual([2]);
    const dir = join(startDir(base, ID, start().id), "artifacts");
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readFileSync(join(dir, readdirSync(dir)[0] ?? "")).length).toBe(24);
  });

  test("auto1_only_a_plain_file_of_the_working_folder_is_kept", async () => {
    const outside = join(base, "node-secret.txt");
    writeFileSync(outside, "the node's own");
    symlinkSync(outside, join(root, "link.txt"));
    symlinkSync(base, join(root, "dir"));
    linkSync(outside, join(root, "hard.txt"));
    mkdirSync(join(root, "folder"));
    writeFileSync(join(root, ".env"), "A=1");
    for (const path of [
      outside,
      "../x",
      "link.txt",
      "dir/node-secret.txt",
      "hard.txt",
      "folder",
      ".env",
      "none",
      ".",
    ]) {
      await expect(keep("x.txt", { path, root }), path).rejects.toThrow();
    }
    expect(await readArtifactVersions(base, ID, start().id)).toEqual([]);
  });

  test("auto1_a_name_is_a_name_and_a_full_disk_refuses", async () => {
    for (const name of ["../a.md", "a/b.md", "", ".", "a\nb.md"]) {
      await expect(keep(name, { content: "x" }), name).rejects.toThrow();
    }
    await expect(keep("a.md", { content: "x" }, { freeBytes: async () => 10 })).rejects.toThrow(
      /space|disk/i,
    );
  });
});
