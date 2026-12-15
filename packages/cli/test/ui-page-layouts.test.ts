/** The panels belong to the page of the centre they were opened on (D-1): a session, a task, a project's settings. */
import { describe, expect, test } from "bun:test";
import {
  adoptPage,
  decodeLayouts,
  EMPTY,
  encodeLayouts,
  openFromMain,
  PAGES_KEPT,
  pageKeyOf,
  switchPage,
} from "@kodel-ai/ui/panels-model";

const shown = (id: string) => openFromMain(EMPTY, { kind: "task", id, project: "p" }, {}, 1000);

describe("d1 the panels of a page", () => {
  test("d1_page_key_of_route", () => {
    const keys = [
      pageKeyOf({ kind: "manager", id: "m1" }),
      pageKeyOf({ kind: "worker", project: "p", wid: "m1" }),
      pageKeyOf({ kind: "home" }),
      pageKeyOf({ kind: "settings", project: "p" }),
    ];
    expect(new Set(keys).size).toBe(4);
    expect(pageKeyOf({ kind: "settings", project: "p", section: "serve" })).toBe(
      pageKeyOf({ kind: "settings", project: "p" }),
    );
    expect(pageKeyOf({ kind: "step", id: "r", index: 1 })).toBe(
      pageKeyOf({ kind: "step", id: "r", index: "journal" }),
    );
  });

  test("d1_page_layouts_swap", () => {
    const a = shown("A");
    const toB = switchPage({}, "manager:a", a, "manager:b");
    expect(toB.layout).toEqual(EMPTY);
    const back = switchPage(toB.pages, "manager:b", shown("B"), "manager:a");
    expect(back.layout).toEqual(a);
    expect(switchPage(back.pages, "manager:a", back.layout, "manager:b").layout).toEqual(
      shown("B"),
    );
  });

  test("d1_page_layouts_new_is_empty", () => {
    expect(switchPage({}, "manager:a", shown("A"), "manager:new").layout).toEqual(EMPTY);
  });

  test("d1_page_layouts_mixed_pages", () => {
    let s = switchPage({}, "manager:a", shown("A"), "worker:p/w");
    s = switchPage(s.pages, "worker:p/w", shown("W"), "settings:p");
    expect(s.layout).toEqual(EMPTY);
    s = switchPage(s.pages, "settings:p", shown("S"), "worker:p/w");
    expect(s.layout).toEqual(shown("W"));
    expect(switchPage(s.pages, "worker:p/w", s.layout, "manager:a").layout).toEqual(shown("A"));
  });

  test("d1_page_layouts_started_manager_adopts_board", () => {
    const pages = adoptPage({}, "home", shown("X"), "manager:new");
    expect(pages["manager:new"]).toEqual(shown("X"));
    expect(switchPage(pages, "manager:new", shown("X"), "home").layout).toEqual(EMPTY);
  });

  test("d1_page_layouts_home_to_existing_keeps_own", () => {
    const own = switchPage({}, "manager:a", shown("A"), "home");
    const entered = switchPage(own.pages, "home", shown("board"), "manager:a");
    expect(entered.layout).toEqual(shown("A"));
  });

  test("d1_page_layouts_codec", () => {
    const pages = { "manager:a": shown("A") };
    expect(decodeLayouts(encodeLayouts(pages))).toEqual(pages);
    expect(decodeLayouts(null)).toEqual({});
    expect(decodeLayouts("{")).toEqual({});
    expect(decodeLayouts(JSON.stringify(shown("A")))).toEqual({});
    expect(decodeLayouts(JSON.stringify({ v: 2, by: { x: { cols: 1 } } }))).toEqual({});
    let many = {};
    for (let i = 0; i < PAGES_KEPT + 5; i++)
      many = switchPage(many, `m:${i}`, shown("t"), "z").pages;
    expect(Object.keys(many).length).toBe(PAGES_KEPT);
  });
});
