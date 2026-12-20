/** The plugin catalog's index (TASK-Y5R7, task 1.1): format v1, what an older kodel passes over, the shown key. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { KodelError } from "../src/errors";
import {
  catalogAssets,
  catalogIndexText,
  parseCatalogEntry,
  parseCatalogIndex,
  sha256Hex,
  shownKey,
} from "../src/plugin-registry";

const FIXTURE = fileURLToPath(
  new URL("../../../fixtures/registry-formats/v1/index.json", import.meta.url),
);
const text = () => readFileSync(FIXTURE, "utf8");

const failure = (work: () => unknown): KodelError => {
  try {
    work();
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
};

describe("y5r7 catalog format", () => {
  test("y5r7_index_v1_round_trip_fixture", () => {
    const index = parseCatalogIndex(text());
    expect(index.plugins.map((p) => p.id)).toEqual(["jira", "semgrep", "sentry"]);
    const jira = index.plugins[0];
    expect(jira?.official).toBe(true);
    expect(jira?.versions[0]?.options?.[0]).toMatchObject({ name: "url", network: true });
    const semgrep = index.plugins[1];
    expect(semgrep?.official).toBe(false);
    expect(semgrep?.path).toBe("plugins/semgrep");
    expect(semgrep?.versions[0]?.permissions.some((l) => l.risk === "high")).toBe(true);
    // The text a build writes reads back to the same index, byte for byte.
    expect(catalogIndexText(parseCatalogIndex(catalogIndexText(index)))).toBe(
      catalogIndexText(index),
    );
    expect(JSON.parse(catalogIndexText(index))).toEqual(JSON.parse(text()));
    // Every file the index names is beside it, under the sha256 of its bytes.
    for (const name of catalogAssets(index)) {
      const bytes = readFileSync(fileURLToPath(new URL(name, new URL(".", `file://${FIXTURE}`))));
      expect(name).toContain(createHash("sha256").update(bytes).digest("hex"));
    }
  });

  test("y5r7_newer_index_version_says_upgrade", () => {
    const raw = JSON.parse(text());
    const e = failure(() => parseCatalogIndex(JSON.stringify({ ...raw, v: 2, shape: "new" })));
    expect(e.code).toBe("UNSUPPORTED_FORMAT");
    expect(e.message).toBe("the plugin catalog needs a newer kodel");
    const broken = failure(() => parseCatalogIndex(JSON.stringify({ ...raw, v: 0 })));
    expect(broken.code).toBe("CONFIG_INVALID");
    expect(failure(() => parseCatalogIndex("{")).code).toBe("CONFIG_INVALID");
  });

  test("y5r7_unknown_fields_and_categories_are_skipped", () => {
    const raw = JSON.parse(text());
    raw.mirrors = ["https://elsewhere.example.com"];
    raw.plugins[0].categories = ["tasks", "dashboards"];
    raw.plugins[0].badge = "verified";
    raw.plugins[0].versions[0].yanked = false;
    raw.plugins[0].versions[0].permissions.push({
      key: "teleport:mars",
      kind: "teleport",
      text: "Teleports to Mars",
      risk: "cosmic",
    });
    const index = parseCatalogIndex(JSON.stringify(raw));
    const jira = index.plugins[0];
    expect(jira?.categories).toEqual(["tasks"]);
    expect(jira && "badge" in jira).toBe(false);
    expect(index && "mirrors" in index).toBe(false);
    // A kind this kodel does not know is shown by its text, and a risk it does not know reads as high.
    expect(jira?.versions[0]?.permissions.at(-1)).toEqual({
      key: "teleport:mars",
      kind: "teleport",
      text: "Teleports to Mars",
      risk: "high",
    });
  });

  test("y5r7_shown_key_ignores_text", () => {
    const lines = [
      { key: "network:option:url", text: "Talks to the host the option url names" },
      { key: "secret:token", text: "Gets the secret token" },
    ];
    const reworded = [
      { key: "secret:token", text: "Receives your token" },
      { key: "network:option:url", text: "Connects to the address you give" },
    ];
    expect(shownKey(reworded)).toBe(shownKey(lines));
    expect(shownKey(lines)).toBe(
      createHash("sha256").update("network:option:url\nsecret:token").digest("hex"),
    );
    expect(shownKey([...lines, { key: "exec:make", text: "" }])).not.toBe(shownKey(lines));
  });

  test("y5r7_sha256_matches_node_crypto", () => {
    for (const input of ["", "abc", "x".repeat(55), "y".repeat(56), "z".repeat(1000), "проверка"]) {
      expect(sha256Hex(input)).toBe(createHash("sha256").update(input).digest("hex"));
    }
  });

  test("y5r7_catalog_entry_is_strict", () => {
    const ok = parseCatalogEntry(
      `id: jira\nrepository: https://github.com/kodelai/kodel-jira\npath: ""\nversions:\n  - tag: v1.2.0\n    commit: ${"a".repeat(40)}\n`,
      "plugins/jira.yaml",
    );
    expect(ok.versions[0]?.tag).toBe("v1.2.0");
    const typo = failure(() =>
      parseCatalogEntry(
        `id: jira\nrepository: https://github.com/kodelai/kodel-jira\nversion:\n  - tag: v1\n`,
        "plugins/jira.yaml",
      ),
    );
    expect(typo.code).toBe("CONFIG_INVALID");
    const gitlab = failure(() =>
      parseCatalogEntry(
        `id: jira\nrepository: https://gitlab.com/a/b\nversions:\n  - tag: v1\n    commit: ${"a".repeat(40)}\n`,
        "plugins/jira.yaml",
      ),
    );
    expect(gitlab.message).toContain("https://github.com/");
    const outside = failure(() =>
      parseCatalogEntry(
        `id: jira\nrepository: https://github.com/a/b\npath: ../x\nversions:\n  - tag: v1\n    commit: ${"a".repeat(40)}\n`,
        "plugins/jira.yaml",
      ),
    );
    expect(outside.message).toContain("path");
  });
});
