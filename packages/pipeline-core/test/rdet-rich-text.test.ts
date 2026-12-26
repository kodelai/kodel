/**
 * TASK-RDET, part 1: narrow rich text. The tree a plugin gives is checked by the node, its links by
 * `permissions.links` and the `kodel://` places, its text cleaned of what could hide or fake anything; redaction runs
 * on the plain text (Г4). Corpus: docs/plans/plugin_step_view_plan.md section 12, review 3.
 */
import { describe, expect, test } from "bun:test";
import { checkPermission } from "../src/plugins/patterns";
import {
  checkKodelLink,
  checkRich,
  cleanRichText,
  type LinkPolicy,
  parseLinkArgs,
  RICH_LIMITS,
  readRich,
  redactRich,
} from "../src/rich-text";

const policy: LinkPolicy = {
  plugin: "github",
  links: [
    { host: "github.com", path: "/kodelai/" },
    { host: "docs.example.com", any_path: true },
    { option: "web_host" },
  ],
  options: { web_host: "git.example.com" },
};
const tree = (...nodes: unknown[]) => ({ v: 1, nodes });
const link = (href: string, text = "x") => tree({ k: "link", href, c: [text] });
const linkOf = (href: string) => {
  const r = checkRich(link(href), policy).rich;
  const n = r?.tree?.nodes[0];
  return typeof n === "object" && n.k === "link" ? n.href : undefined;
};

describe("rdet rich text", () => {
  test("rdet_a_tree_keeps_the_marks_of_the_set_and_its_plain_text", () => {
    const r = checkRich(
      tree("PR ", { k: "link", href: "https://github.com/kodelai/kodel/pull/1", c: ["#1"] }, " ", {
        k: "badge",
        tone: "ok",
        c: ["CI green"],
      }),
      policy,
    );
    expect(r.rich?.text).toBe("PR #1 CI green");
    expect(r.rich?.tree?.nodes).toHaveLength(4);
    expect(r.dropped).toEqual([]);
    // A plain string is text, never markup.
    expect(checkRich("<b>x</b>", policy).rich).toEqual({ text: "<b>x</b>" });
  });

  test("rdet_unknown_marks_and_tones_are_taken_out_and_their_text_stays", () => {
    const r = checkRich(
      tree(
        { k: "script", c: ["alert(1)"] },
        { k: "badge", tone: "evil", c: ["x"] },
        { k: "img", src: "x" },
      ),
      policy,
    );
    expect(r.rich).toEqual({ text: "alert(1)x" });
    expect(r.dropped.length).toBe(3);
  });

  test("rdet_a_wrong_type_or_version_is_invalid_and_nothing_is_kept", () => {
    expect(checkRich(42, policy).invalid).toContain("not rich text");
    expect(checkRich(null, policy).invalid).toBeDefined();
    expect(checkRich({ v: 2, nodes: ["x"] }, policy).invalid).toContain("version 2");
    expect(checkRich(tree(""), policy).rich).toBeUndefined();
    expect(
      checkRich(tree({ k: "link", href: "javascript:alert(1)", c: [] }), policy).rich,
    ).toBeUndefined();
  });

  test("rdet_control_bidi_and_invisible_signs_never_reach_the_window_or_a_terminal", () => {
    expect(cleanRichText("a‮b⁦c​d﻿e")).toBe("abcde");
    expect(cleanRichText("line\nnext x")).toBe("line next x");
    expect(cleanRichText("\u001b]52;c;Zm9v\u0007\u001b[2J")).toBe("]52;c;Zm9v[2J");
    expect(cleanRichText("tag󠁁")).toBe("tag");
    // ZWJ inside an emoji sequence stays; alone it goes.
    expect(cleanRichText("\u{1F468}‍\u{1F469}")).toBe("\u{1F468}‍\u{1F469}");
    expect(cleanRichText("a‍b")).toBe("ab");
  });

  test("rdet_text_is_cut_at_300_graphemes_and_a_zwj_emoji_is_never_split", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    const r = checkRich(tree("a".repeat(299) + family + "tail"), policy);
    const g = [...new Intl.Segmenter().segment(r.rich?.text ?? "")];
    expect(g.length).toBe(RICH_LIMITS.graphemes);
    expect(r.rich?.text.endsWith("…")).toBe(true);
    expect(r.rich?.text).not.toContain("‍");
  });

  test("rdet_deep_and_huge_trees_stay_bounded", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 10_000; i++) deep = { k: "b", c: [deep] };
    const r = checkRich(tree(deep), policy);
    expect(r.rich?.text ?? "").toBe("");
    const wide = checkRich(
      tree(...Array.from({ length: 200 }, () => ({ k: "b", c: ["ab"], title: "t".repeat(200) }))),
      policy,
    );
    // Over 4 KB of tree: kept as text.
    expect(wide.rich?.tree).toBeUndefined();
    expect(wide.rich?.text.length).toBeLessThanOrEqual(400);
    const title = checkRich(tree({ k: "b", c: ["x"], title: "t".repeat(1_000_000) }), policy);
    expect((title.rich?.tree?.nodes[0] as { title?: string } | undefined)?.title?.length).toBe(
      RICH_LIMITS.title,
    );
  });

  test("rdet_https_links_only_to_the_hosts_and_paths_of_permissions_links", () => {
    expect(linkOf("https://github.com/kodelai/kodel/pull/1")).toBe(
      "https://github.com/kodelai/kodel/pull/1",
    );
    expect(linkOf("HTTPS://GITHUB.COM/kodelai/x")).toBe("https://github.com/kodelai/x");
    expect(linkOf("https://docs.example.com/any")).toBe("https://docs.example.com/any");
    expect(linkOf("https://git.example.com/a")).toBe("https://git.example.com/a");
    for (const bad of [
      "https://github.com/attacker/x",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "&#106;avascript:alert(1)",
      "data:text/html,x",
      "blob:https://github.com/x",
      "file:///etc/passwd",
      "https://github.com@evil.io/kodelai/",
      "https://github.com\\@evil.io/kodelai/",
      "https://github.com./kodelai/",
      "https://github.com:8443/kodelai/",
      "//evil.io/kodelai/",
      "https://xn--gthub-cta.com/kodelai/",
      "http://github.com/kodelai/",
      "https://github.com.evil.io/kodelai/",
      "https://git\thub.com/kodelai/",
      `https://github.com/kodelai/${"a".repeat(2048)}`,
    ])
      expect(linkOf(bad), bad).toBeUndefined();
  });

  test("rdet_a_link_whose_text_names_another_host_shows_where_it_goes", () => {
    const r = checkRich(link("https://github.com/kodelai/x", "paypal.com/login"), policy);
    const n = r.rich?.tree?.nodes[0] as { c: string[] };
    expect(n.c).toEqual(["https://github.com/kodelai/x"]);
    const same = checkRich(link("https://github.com/kodelai/x", "github.com/kodelai/x"), policy);
    expect((same.rich?.tree?.nodes[0] as { c?: string[] } | undefined)?.c).toEqual([
      "github.com/kodelai/x",
    ]);
  });

  test("rdet_at_most_8_links", () => {
    const r = checkRich(
      tree(
        ...Array.from({ length: 10 }, () => ({
          k: "link",
          href: "https://docs.example.com/",
          c: ["d"],
        })),
      ),
      policy,
    );
    expect(r.rich?.tree?.nodes.filter((n) => typeof n === "object").length).toBe(RICH_LIMITS.links);
  });

  test("rdet_kodel_links_only_to_the_places_a_plugin_may_name", () => {
    for (const ok of [
      "kodel://changes",
      "kodel://files/src/a.ts",
      "kodel://checks/c1",
      "kodel://steps/impl",
      "kodel://plugins/github/panels/cilog?check=lint",
    ])
      expect("href" in checkKodelLink(ok, "github"), ok).toBe(true);
    for (const bad of [
      "KODEL://changes",
      "kodel:files/x",
      "kodel://files/../x",
      "kodel://files/%2e%2e/x",
      "kodel://files/%252e%252e/x",
      "kodel://files/a%2fb",
      "kodel://files/a%5cb",
      "kodel://files/a%00",
      "kodel://files/．．/x",
      "kodel://files//etc/passwd",
      "kodel://plugins/browser/panels/screen",
      "kodel://plugins/github/views/x",
      "kodel://settings",
      "kodel://steps/impl?x=1",
    ])
      expect("problem" in checkKodelLink(bad, "github"), bad).toBe(true);
    expect("problem" in parseLinkArgs("a=1&a=2")).toBe(true);
    expect("problem" in parseLinkArgs("__proto__=1")).toBe(true);
    expect("problem" in parseLinkArgs(`a=${"x".repeat(2048)}`)).toBe(true);
    expect(parseLinkArgs("check=lint%20a&since=10")).toEqual({
      args: { check: "lint a", since: "10" },
    });
  });

  test("rdet_a_secret_split_across_marks_is_redacted_and_the_tree_is_not_kept", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const r = checkRich(
      tree({ k: "b", c: [secret.slice(0, 10)] }, { k: "i", c: [secret.slice(10)] }),
      policy,
    );
    const redact = (t: string) => t.replaceAll(secret, "[REDACTED]");
    expect(redactRich(r.rich as never, redact)).toEqual({ text: "[REDACTED]" });
    // A link with a secret in its query is dropped; its text stays.
    const l = checkRich(link("https://docs.example.com/?token=SECRET", "docs"), policy).rich;
    const out = redactRich(l as never, (t) => t.replaceAll("SECRET", "[REDACTED]"));
    expect(out).toEqual({ tree: { v: 1, nodes: ["docs"] }, text: "docs" });
  });

  test("rdet_a_kept_text_reads_back_its_tree_or_its_text", () => {
    const kept = checkRich(
      tree({ k: "b", c: ["x"] }, { k: "link", href: "https://github.com/kodelai/", c: ["y"] }),
      policy,
    ).rich;
    expect(readRich(kept, "github")).toEqual(kept);
    expect(readRich({ tree: { v: 9, nodes: ["?"] }, text: "plain" }, "github")).toEqual({
      text: "plain",
    });
    expect(readRich({ text: 5 }, "github")).toBeUndefined();
  });

  test("rdet_permission_check_answers_for_links", () => {
    const c = checkPermission(
      { links: [{ host: "github.com", any_path: true }] },
      { links: "https://github.com/x" },
    );
    expect(c.allowed).toBe(true);
    expect(
      checkPermission(
        { links: [{ host: "github.com", any_path: true }] },
        { links: "https://evil.io/" },
      ).allowed,
    ).toBe(false);
  });
});
