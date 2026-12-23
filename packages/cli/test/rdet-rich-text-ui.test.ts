/** TASK-RDET, part 1: narrow rich text in the window — parts, links, `kodel://` places; never HTML. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { confirmLinkText, kodelPlace, richParts } from "../../ui/src/rich-text-model";

describe("rdet rich text in the window", () => {
  test("rdet_a_kept_text_becomes_parts_of_the_window", () => {
    const kept = {
      tree: {
        v: 1,
        nodes: [
          { k: "link", href: "https://github.com/kodelai/kodel/pull/1", c: ["#1"] },
          " ",
          { k: "badge", tone: "ok", c: ["CI green"] },
          { k: "link", href: "kodel://plugins/github/panels/cilog?check=lint", c: ["log"] },
        ],
      },
      text: "#1 CI greenlog",
    };
    expect(richParts(kept, "github")).toEqual([
      {
        kind: "link",
        target: { kind: "https", href: "https://github.com/kodelai/kodel/pull/1" },
        parts: [{ kind: "text", text: "#1" }],
      },
      { kind: "text", text: " " },
      { kind: "badge", tone: "ok", parts: [{ kind: "text", text: "CI green" }] },
      {
        kind: "link",
        target: { kind: "kodel", href: "kodel://plugins/github/panels/cilog?check=lint" },
        parts: [{ kind: "text", text: "log" }],
      },
    ]);
    // A tree of another version, or a link the node would not keep: the text alone.
    expect(richParts({ tree: { v: 2, nodes: [] }, text: "plain" }, "github")).toEqual([
      { kind: "text", text: "plain" },
    ]);
    const forged = {
      tree: { v: 1, nodes: [{ k: "link", href: "javascript:alert(1)", c: ["x"] }] },
      text: "x",
    };
    expect(richParts(forged, "github")).toEqual([{ kind: "text", text: "x" }]);
    // Another plugin's panel is no place of this one's text.
    const other = {
      tree: {
        v: 1,
        nodes: [{ k: "link", href: "kodel://plugins/browser/panels/screen", c: ["s"] }],
      },
      text: "s",
    };
    expect(richParts(other, "github")).toEqual([{ kind: "text", text: "s" }]);
  });

  test("rdet_kodel_links_name_places_of_the_window", () => {
    expect(kodelPlace("kodel://files/src/a.ts", "github")).toEqual({
      kind: "file",
      path: "src/a.ts",
    });
    expect(kodelPlace("kodel://plugins/github/panels/cilog?check=lint", "github")).toEqual({
      kind: "panel",
      plugin: "github",
      name: "cilog",
      args: { check: "lint" },
    });
    expect(kodelPlace("kodel://files/../x", "github")).toBeUndefined();
  });

  test("rdet_the_person_confirms_the_whole_address", () => {
    expect(confirmLinkText("https://github.com/x?y=1")).toContain("https://github.com/x?y=1");
  });

  test("rdet_rich_text_is_never_html_in_the_window", () => {
    for (const f of ["rich-text.tsx", "rich-text-model.ts"]) {
      const src = readFileSync(new URL(`../../ui/src/${f}`, import.meta.url), "utf8");
      expect(src).not.toMatch(/innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|outerHTML/);
    }
  });
});
