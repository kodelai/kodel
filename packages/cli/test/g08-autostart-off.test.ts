/** Autostart in a project just added (G-08): off until the person says so, and a start being asked about is held. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProject, readAutostartSettings, setAutostartSettings } from "@kodel-ai/local";
import { offersAutostart } from "../../ui/src/board-model";
import { askedStarts, holdAsked, releaseAsked, START_ASK_MS } from "../src/start-asks";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-g08-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const FOLDER = "projects/shop";

test("g08_a_project_just_added_has_autostart_off_and_the_window_offers_it", async () => {
  const base = join(dir, "base");
  const root = join(dir, "shop");
  await mkdir(root, { recursive: true });
  await Bun.$`git init -q ${root}`.quiet();
  // A project an older kodel added has no file: it keeps the Autostart it works with.
  const older = await readAutostartSettings(base, FOLDER);
  expect(older.enabled).toBe(true);

  const added = await addProject(base, { root, env: { KODEL_STATE_DIR: base } });
  expect(added.id).toBe("shop");
  const fresh = await readAutostartSettings(base, FOLDER);
  expect(fresh).toMatchObject({ enabled: false, size: 10, min: 5 });
  expect(offersAutostart({ autostart: { ...fresh, readable: true } })).toBe(true);

  // Either answer ends the offer.
  const no = await setAutostartSettings(base, FOLDER, { enabled: false }, "person:me");
  expect(offersAutostart({ autostart: { ...no, readable: true } })).toBe(false);
  const yes = await setAutostartSettings(base, FOLDER, { enabled: true }, "person:me");
  expect(yes.enabled).toBe(true);
  expect(offersAutostart({ autostart: { ...yes, readable: true } })).toBe(false);
  // Settings that cannot be read are a problem to repair, not a question.
  expect(
    offersAutostart({ autostart: { enabled: false, size: 10, min: 5, readable: false } }),
  ).toBe(false);
});

test("g08_a_start_asked_about_is_held_until_the_answer_or_two_minutes", () => {
  holdAsked(dir, "TASK-1", 1_000);
  holdAsked(join(dir, "."), "TASK-2", 2_000);
  expect(askedStarts(dir, 3_000)).toEqual(["TASK-1", "TASK-2"]);
  expect(askedStarts(join(dir, "other"), 3_000)).toEqual([]);
  releaseAsked(dir, "TASK-2");
  expect(askedStarts(dir, 3_000)).toEqual(["TASK-1"]);
  expect(askedStarts(dir, 1_000 + START_ASK_MS)).toEqual([]);
});
