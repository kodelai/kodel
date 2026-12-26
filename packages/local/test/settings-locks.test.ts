import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectSecrets, updateProjectSettings } from "../src";
import { readProjectSettings } from "../src/project-settings";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-locks-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

test("9w9e_two_writers_of_the_settings_of_a_project_do_not_lose_a_change", async () => {
  const folder = join(base, "projects", "p");
  const home = { root: base, folder, file: join(folder, "settings.yaml") };
  await Promise.all([
    updateProjectSettings(home, (s) => ({ ...s, agents: { ...s.agents, max_open: 3 } })),
    updateProjectSettings(home, (s) => ({ ...s, sync: { ...s.sync, enabled: true } })),
    updateProjectSettings(home, (s) => ({ ...s, agents: { ...s.agents, max_parallel: 5 } })),
  ]);
  const settings = await readProjectSettings(home);
  expect(settings.agents.max_open).toBe(3);
  expect(settings.agents.max_parallel).toBe(5);
  expect(settings.sync.enabled).toBe(true);
});

test("9w9e_two_secrets_set_at_once_are_both_kept", async () => {
  const secrets = new ProjectSecrets(base, "projects/p");
  await Promise.all(
    ["A", "B", "C", "D"].map((name) => secrets.set(name, { value: `v-${name}`, by: "t", at: 1 })),
  );
  expect((await secrets.list()).map((s) => s.name)).toEqual(["A", "B", "C", "D"]);
  expect(ProjectSecrets.valueProblem("A", "two\nlines")).toBeString();
});
