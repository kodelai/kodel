import { describe, expect, test } from "bun:test";
import {
  decodeSettingsHistoryLine,
  decodeSettingsProposal,
  encodeSettingsHistoryLine,
  encodeSettingsProposal,
  resolveSetting,
  SETTINGS,
  type SettingsProposal,
  settingId,
  settingValueProblem,
} from "../src/settings";
import { SETTINGS_TOPICS, settingsTopic, settingsTopicIndex } from "../src/settings/topics";

describe("the settings catalog (TASK-9W9E)", () => {
  test("9w9e_every_setting_has_one_id_and_a_default_its_schema_takes", () => {
    const ids = SETTINGS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const def of SETTINGS) {
      if (def.default !== undefined && def.store !== "device") {
        expect(def.schema.safeParse(def.default).success, def.id).toBe(true);
      }
      if (def.control.kind === "choice") {
        for (const option of def.control.options) {
          expect(def.schema.safeParse(option.value).success, `${def.id} ${option.value}`).toBe(
            true,
          );
        }
      }
    }
  });

  test("9w9e_a_setting_that_widens_what_an_agent_may_do_says_so", () => {
    const widening = SETTINGS.filter((d) => d.widens);
    expect(widening.length).toBeGreaterThan(5);
    for (const def of widening) expect(def.warning, def.id).toBeString();
    for (const def of SETTINGS.filter((d) => d.id.startsWith("project.decisions.agent."))) {
      expect(def.widens, def.id).toBe(true);
    }
    expect(resolveSetting("node.sandbox.mode")?.def.widens).toBe(true);
    expect(resolveSetting("node.mcp.enabled")?.def.widens).toBe(true);
  });

  test("9w9e_a_requirement_names_settings_of_the_catalog", () => {
    for (const def of SETTINGS) {
      for (const need of def.requires?.settings ?? []) {
        expect(resolveSetting(need), `${def.id} needs ${need}`).toBeDefined();
      }
    }
    expect(resolveSetting("node.sandbox.mode")?.def.requires?.settings).toEqual([
      "node.sandbox.docker.image",
    ]);
  });

  test("9w9e_every_template_id_resolves_and_no_two_templates_overlap", () => {
    for (const def of SETTINGS) {
      const params = Object.fromEntries((def.params ?? []).map((p) => [p, "x1"]));
      const id = settingId(def, params);
      const found = resolveSetting(id);
      expect(found?.def.id, id).toBe(def.id);
      expect(found?.params).toEqual(params);
    }
    expect(resolveSetting("node.voice.providers.openai.key")?.def.kind).toBe("stored");
    expect(resolveSetting("node.voice.providers.openai.model")?.def.kind).toBe("value");
    expect(resolveSetting("project.secrets.GITHUB_TOKEN")?.params).toEqual({
      secret: "GITHUB_TOKEN",
    });
    expect(resolveSetting("no.such.setting")).toBeUndefined();
  });

  test("9w9e_a_value_is_checked_by_its_schema_and_null_empties_only_an_optional_one", () => {
    const mode = resolveSetting("node.sandbox.mode")?.def;
    const image = resolveSetting("node.sandbox.docker.image")?.def;
    if (mode === undefined || image === undefined) throw new Error("missing");
    expect(settingValueProblem(mode, "docker")).toBeUndefined();
    expect(settingValueProblem(mode, "chroot")).toBeString();
    expect(settingValueProblem(mode, null)).toBe("it cannot be empty");
    expect(settingValueProblem(image, null)).toBeUndefined();
    const key = resolveSetting("node.voice.providers.openai.key")?.def;
    if (key === undefined) throw new Error("missing");
    expect(settingValueProblem(key, "sk-1")).toBe("this setting has no value to set");
  });

  test("9w9e_every_topic_of_a_setting_has_its_text_and_every_text_is_short", () => {
    const used = new Set(SETTINGS.flatMap((d) => d.topics));
    for (const topic of used) expect(SETTINGS_TOPICS, topic).toContain(topic);
    for (const topic of SETTINGS_TOPICS) {
      const text = settingsTopic(topic) ?? "";
      expect(text.length, topic).toBeGreaterThan(20);
      expect(text.length, topic).toBeLessThan(12_000);
      expect(text).not.toContain("<!-- reference -->");
    }
    expect(settingsTopic("isolation")).toContain("`node.sandbox.mode`");
    expect(settingsTopicIndex().map((t) => t.topic)).toEqual([...SETTINGS_TOPICS]);
    expect(settingsTopic("nope")).toBeUndefined();
  });
});

describe("the records of the settings (TASK-9W9E)", () => {
  const proposal: SettingsProposal = {
    v: 1,
    id: "sp_0123456789ab",
    scope: "project",
    project: "etude",
    title: "Isolate the runs",
    summary: "",
    lines: [
      { kind: "value", setting: "project.worktree.mode", from: "off", to: "auto" },
      { kind: "stored", setting: "project.secrets.API", was_stored: false, action: "set" },
      { kind: "plate", setting: "node.mcp.token" },
      { kind: "device", setting: "app.voice.button", to: true },
    ],
    by: { role: "manager", session: "km-1" },
    proposed_at: 1,
  };

  test("9w9e_a_proposal_and_a_history_line_round_trip", () => {
    expect(decodeSettingsProposal(JSON.parse(encodeSettingsProposal(proposal)))).toEqual(proposal);
    const line = {
      v: 1 as const,
      at: 2,
      by: "laptop",
      via: "card:0198f0a2-0000-7000-8000-000000000000",
      proposal: proposal.id,
      scope: "project" as const,
      project: "etude",
      outcome: "applied" as const,
      changes: [
        { setting: "project.worktree.mode", from: "off", to: "auto" },
        { setting: "project.secrets.API", stored: "set" as const },
      ],
    };
    expect(decodeSettingsHistoryLine(JSON.parse(encodeSettingsHistoryLine(line)))).toEqual(line);
  });

  test("9w9e_a_record_refuses_a_value_shaped_like_a_credential_and_a_newer_v", () => {
    const leaked: SettingsProposal = {
      ...proposal,
      lines: [
        {
          kind: "value",
          setting: "project.worktree.dir",
          from: null,
          to: "ghp_0123456789abcdefghijABCDEFGHIJ012345",
        },
      ],
    };
    expect(() => encodeSettingsProposal(leaked)).toThrow(/cannot be stored/);
    expect(() => decodeSettingsProposal({ ...proposal, v: 2 })).toThrow(/upgrade kodel/);
    expect(() => encodeSettingsProposal({ ...proposal, extra: 1 } as SettingsProposal)).toThrow();
  });
});
