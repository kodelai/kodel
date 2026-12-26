/** TASK-RDET, part 1: the `html` template builds the tree; whatever it builds, the node's check keeps it narrow. */
import { describe, expect, test } from "bun:test";
import { checkRich } from "@kodel-ai/pipeline-core/plugins/author";
import { escape as escapeHtml, html } from "../src";

const policy = { plugin: "github", links: [{ host: "github.com", any_path: true as const }] };
const shown = (r: unknown) => checkRich(r, policy).rich;

describe("rdet html template", () => {
  test("rdet_the_template_builds_the_marks_of_the_set", () => {
    const pr = { url: "https://github.com/kodelai/kodel/pull/7", number: 7, base: "alpha" };
    const r = html`Opened <a href="${pr.url}">#${pr.number}</a> into <code>${pr.base}</code> <span class="k-badge k-badge--${"ok"}">CI</span> <span class="k-muted">2m</span>`;
    expect(r).toEqual({
      v: 1,
      nodes: [
        "Opened ",
        { k: "link", href: pr.url, c: ["#7"] },
        " into ",
        { k: "code", c: ["alpha"] },
        " ",
        { k: "badge", tone: "ok", c: ["CI"] },
        " ",
        { k: "muted", c: ["2m"] },
      ],
    });
    expect(shown(r)?.text).toBe("Opened #7 into alpha CI 2m");
  });

  test("rdet_a_value_in_text_is_text_and_a_tree_or_list_of_trees_is_spliced", () => {
    const evil = "<script>alert(1)</script><b>x</b>";
    expect(html`a ${evil}`.nodes).toEqual([`a ${evil}`]);
    const failed = ["lint", "test"];
    const r = html`${failed.length} failed: ${failed.map((n) => html`<code>${n}</code> `)}`;
    expect(r.nodes).toEqual([
      "2 failed: ",
      { k: "code", c: ["lint"] },
      " ",
      { k: "code", c: ["test"] },
      " ",
    ]);
    const many = html`${Array.from({ length: 10_000 }, () => html`<b>x</b>`)}`;
    expect(many.nodes.length).toBe(10_000);
    expect((shown(many)?.text.length ?? 0) <= 300).toBe(true);
  });

  test("rdet_tags_and_attributes_out_of_the_set_are_taken_out", () => {
    const cases: [ReturnType<typeof html>, string][] = [
      [html`<script>alert(1)</script>ok`, "ok"],
      [html`<img src=x onerror=alert(1)>ok`, "ok"],
      [html`<svg><script>alert(1)</script></svg>ok`, "ok"],
      [html`<style>*{}</style>ok`, "ok"],
      [html`<!-- hidden -->ok`, "ok"],
      [html`<b>un<i>closed`, "unclosed"],
      [html`<b>cro<i>ss</b>ed</i>`, "crossed"],
      [html`<span class="k-badge" onclick="x()">plain</span>`, "plain"],
      [html`<div onmouseover="x">in</div>`, "in"],
    ];
    for (const [r, text] of cases) {
      const s = shown(r);
      expect(s?.text, JSON.stringify(r)).toBe(text);
      expect(JSON.stringify(r)).not.toContain("alert");
    }
    expect(JSON.stringify(html`<span class="k-badge" onclick="x()">p</span>`)).not.toContain(
      "onclick",
    );
  });

  test("rdet_entities_are_decoded_once_and_bad_numbers_are_replaced", () => {
    expect(html`&lt;b&gt;`.nodes).toEqual(["<b>"]);
    expect(html`&ltscript&gt`.nodes).toEqual(["&ltscript&gt"]);
    expect(html`&amp;lt;`.nodes).toEqual(["&lt;"]);
    expect(html`a&#0;b&#xD800;c`.nodes).toEqual(["a�b�c"]);
    // A bidi sign written as an entity is decoded here and taken out by the node.
    expect(shown(html`a&#x202e;b`)?.text).toBe("ab");
  });

  test("rdet_where_a_value_stands_decides_what_it_may_be", () => {
    expect(() => html`<${"b"}>x</b>`).toThrow("tag's name");
    // A class is one of the set or nothing: what a value adds beside it is taken out.
    const tone = "ok onclick";
    const badge = html`<span class="k-badge k-badge--${tone}">x</span>`;
    expect(badge.nodes).toEqual([{ k: "badge", tone: "ok", c: ["x"] }]);
    expect(html`<span class="k-badge k-badge--${"evil"}">x</span>`.nodes).toEqual(["x"]);
    // href is a whole value: an address put together from pieces is no link.
    const half = html`<a href="https://github.com/${"x"}">x</a>`;
    expect(half.nodes).toEqual(["x"]);
    expect(shown(html`<a href="${"javascript:alert(1)"}">x</a>`)?.tree).toBeUndefined();
    expect(shown(html`<a href="${"https://git\nhub.com/"}">x</a>`)?.tree).toBeUndefined();
    expect(html`<b title="a&quot;onmouseover=&quot;x">t</b>`.nodes).toEqual([
      { k: "b", c: ["t"], title: 'a"onmouseover="x' },
    ]);
  });

  test("rdet_a_text_of_only_what_is_taken_out_shows_nothing", () => {
    expect(shown(html`<script>x</script>`)).toBeUndefined();
    expect(shown(html`Approve`)?.text).toBe("Approve");
  });

  test("rdet_escape_escapes_html", () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });
});
