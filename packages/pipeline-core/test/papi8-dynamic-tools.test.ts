/** Plugin api 2, part 8: a plugin's dynamic list as the node reads it (untrusted data, fail closed). */
import { describe, expect, test } from "bun:test";
import {
  DYNAMIC_TOOLS_LIMITS,
  normalizeDynamicToolName,
  readDynamicTools,
  sameDynamicTools,
} from "../src/plugins";

const input = { type: "object", properties: {} };
const tool = (name: unknown, extra: Record<string, unknown> = {}) => ({
  name,
  description: "A tool.",
  input,
  call: true,
  ...extra,
});

describe("papi8: the dynamic list", () => {
  test("papi8_names_are_brought_to_the_rules", () => {
    expect(normalizeDynamicToolName("getUserById")).toBe("get_user_by_id");
    expect(normalizeDynamicToolName("users.list")).toBe("users_list");
    expect(normalizeDynamicToolName("__9Weird--Name__")).toBe("weird_name");
    expect(normalizeDynamicToolName("a__b")).toBe("a_b");
    const { tools } = readDynamicTools([tool("getUserById"), tool("users.list")], {
      plugin: "acme",
    });
    expect(tools.map((t) => [t.name, t.given])).toEqual([
      ["get_user_by_id", "getUserById"],
      ["users_list", "users.list"],
    ]);
  });

  test("papi8_a_tool_that_does_not_fit_is_refused_with_its_reason", () => {
    const { tools, refused } = readDynamicTools(
      [
        tool("ok"),
        tool("twin"),
        tool("Twin"),
        tool("fixed"),
        tool("!!!"),
        tool("a".repeat(60)),
        tool("nodesc", { description: "" }),
        tool("longdesc", { description: "x".repeat(1001) }),
        tool("bidi", { description: "safe ‮ evil" }),
        tool("nocall", { call: undefined }),
        tool("badinput", { input: { type: "string" } }),
        tool("ro", { read_only: "yes" }),
        tool("slow", { timeout_s: 601 }),
        tool("zw", { description: "looks\u200bplain" }),
        tool("schemabidi", {
          input: {
            type: "object",
            properties: { q: { type: "string", description: "x \u202e y" } },
          },
        }),
        tool("big", {
          input: {
            type: "object",
            properties: { q: { type: "string", description: "x".repeat(17_000) } },
          },
        }),
        "not an object",
        { description: "no name", input, call: true },
      ],
      { plugin: "acme", fixed: ["fixed"] },
    );
    expect(tools.map((t) => t.name)).toEqual(["ok"]);
    const why = Object.fromEntries(refused.map((r) => [r.name, r.reason]));
    expect(why.twin).toBe("twin is given twice");
    expect(why.Twin).toBe("twin is given twice");
    expect(why.fixed).toBe("fixed is a tool of the manifest");
    expect(why["!!!"]).toContain("no name");
    expect(why["a".repeat(60)]).toContain("characters over 48");
    expect(why.nodesc).toContain("no description");
    expect(why.longdesc).toContain("no description");
    expect(why.bidi).toContain("direction");
    expect(why.nocall).toBe("has no call");
    expect(why.badinput).toContain("object schema");
    expect(why.ro).toContain("read_only");
    expect(why.slow).toContain("timeout_s");
    expect(why.zw).toContain("direction");
    expect(why.schemabidi).toContain("its input has control or direction characters");
    expect(why.big).toMatch(/over 16000 characters|at most/);
    expect(why["#16"]).toBe("is not an object");
    expect(why["#17"]).toContain("no name");
  });

  test("papi8_a_refused_name_is_kept_on_one_line_without_marks", () => {
    const { refused } = readDynamicTools([tool("evil\u001b[31m\nname", { call: false })], {
      plugin: "acme",
    });
    expect(refused[0]?.name).toBe("evil?[31m?name");
  });

  test("papi8_a_list_takes_at_most_128_tools", () => {
    const many = Array.from({ length: DYNAMIC_TOOLS_LIMITS.tools + 2 }, (_, i) => tool(`t${i}`));
    const { tools, refused } = readDynamicTools(many, { plugin: "acme" });
    expect(tools).toHaveLength(128);
    expect(refused.map((r) => r.reason)).toEqual([
      "past 128 tools in one list",
      "past 128 tools in one list",
    ]);
  });

  test("papi8_an_answer_that_is_not_a_list_is_refused_whole", () => {
    expect(() => readDynamicTools({ tools: [] }, { plugin: "acme" })).toThrow("no list");
    expect(() => readDynamicTools(undefined, { plugin: "acme" })).toThrow("no list");
  });

  test("papi8_only_what_the_node_needs_is_kept", () => {
    const { tools } = readDynamicTools(
      [tool("go", { read_only: true, timeout_s: 30, secret: "kept nowhere", call: true })],
      { plugin: "acme" },
    );
    expect(tools).toEqual([
      { name: "go", description: "A tool.", input: input as never, read_only: true, timeout_s: 30 },
    ]);
  });

  test("papi8_a_change_is_a_tool_added_removed_or_described_otherwise", () => {
    const a = readDynamicTools([tool("a"), tool("b")], { plugin: "p" }).tools;
    const same = readDynamicTools([tool("b"), tool("a")], { plugin: "p" }).tools;
    const fewer = readDynamicTools([tool("a")], { plugin: "p" }).tools;
    const other = readDynamicTools([tool("a"), tool("b", { description: "B now." })], {
      plugin: "p",
    }).tools;
    expect(sameDynamicTools(a, same)).toBe(true);
    expect(sameDynamicTools(a, fewer)).toBe(false);
    expect(sameDynamicTools(a, other)).toBe(false);
  });
});
