/** Usage data in the window: whom it asks, and that every screen, dialog and control has a name (`docs/telemetry.md`). */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  APP_ACTIONS,
  CONTROLS,
  DIALOGS,
  ONBOARDING_CHOICES,
  ONBOARDING_STEPS,
  SCREENS,
  SECTIONS,
  type UsageView,
} from "@kodel-ai/node-client/telemetry";
import { DOC_PATH, telemetryDoc } from "../../../scripts/telemetry-docs";
import { NODE_SECTIONS, PROJECT_SECTIONS } from "../../ui/src/settings-menu";
import {
  askOf,
  askWords,
  type BrowserChoice,
  NO_CHOICE,
  outcomeOf,
  placeOf,
  readChoice,
  recording,
} from "../../ui/src/usage-model";
import { hashOf, targetOf } from "../../ui/src/workspace-model";

const ROOT = join(import.meta.dir, "../../..");
const view = (consent: UsageView["consent"], over: Partial<UsageView> = {}): UsageView => ({
  consent,
  consent_v: 1,
  ...over,
});
const on: BrowserChoice = {
  v: 1,
  consent: "on",
  consent_v: 1,
  install_id: "5b0c1d9e-7a44-4c1b-9d3e-0a6f2b8c4d10",
  deletes: [],
};
const web = (node: UsageView | undefined, browser: BrowserChoice, zone = "Europe/Madrid") => ({
  single: false,
  zone,
  browser,
  ...(node === undefined ? {} : { node }),
});

const sources = ["packages/ui/src", "apps/desktop/src", "apps/desktop/src/node"].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => ({ name: `${dir}/${f}`, text: readFileSync(join(ROOT, dir, f), "utf8") })),
);
const all = sources.map((s) => s.text).join("\n");
const uses = (pattern: RegExp) => [...new Set([...all.matchAll(pattern)].map((m) => m[1] ?? ""))];

describe("usage data: whom the window asks", () => {
  test("telemetry_one_answer_is_asked_for_the_node_and_the_browser", () => {
    expect(askOf(web(view("undecided"), NO_CHOICE))).toEqual({ node: true, app: true });
    expect(askOf(web(view("on"), NO_CHOICE))).toEqual({ node: false, app: true });
    expect(askOf(web(view("undecided"), on))).toEqual({ node: true, app: false });
    expect(askWords({ node: true, app: true }, "kodel-box", "this browser").text).toContain(
      "from kodel-box and this browser",
    );
  });

  test("telemetry_nobody_is_asked_where_an_answer_would_count_for_nothing", () => {
    for (const node of [
      undefined,
      view("off"),
      view("undecided", { blocked: "env" }),
      view("undecided", { blocked: "build" }),
      view("on", { blocked: "region" }),
    ])
      expect(askOf(web(node, NO_CHOICE))).toBeUndefined();
    expect(askOf(web(view("undecided"), NO_CHOICE, "Europe/Moscow"))).toBeUndefined();
    expect(askOf(web(view("on"), { ...NO_CHOICE, consent: "off" }))).toBeUndefined();
  });

  test("telemetry_the_desktop_with_its_own_node_is_one_question", () => {
    const machine = view("undecided");
    expect(askOf({ single: true, machine, node: machine })).toEqual({ node: false, app: true });
    expect(askOf({ single: false, machine: view("on"), node: view("undecided") })).toEqual({
      node: true,
      app: false,
    });
    expect(askOf({ single: false, machine })).toEqual({ node: false, app: true });
  });

  test("telemetry_a_browser_records_only_while_both_agreed", () => {
    expect(recording(web(view("on"), on))).toBe(true);
    expect(recording(web(view("off"), on))).toBe(false);
    expect(recording(web(undefined, on))).toBe(false);
    expect(recording(web(view("on"), NO_CHOICE))).toBe(false);
    expect(recording(web(view("on"), { ...on, consent_v: 0 }))).toBe(false);
    expect(recording(web(view("on"), on, "Europe/Moscow"))).toBe(false);
    expect(recording({ single: false, machine: view("on"), node: view("off") })).toBe(true);
  });

  test("telemetry_what_a_browser_keeps_is_read_only_as_it_should_be", () => {
    expect(readChoice(JSON.stringify(on))).toEqual(on);
    for (const bad of [null, "", "x", "[]", '{"v":2,"consent":"on"}'])
      expect(readChoice(bad)).toEqual(NO_CHOICE);
    expect(readChoice('{"v":1,"consent":"yes","install_id":"me","deletes":["me"]}')).toEqual(
      NO_CHOICE,
    );
  });
});

describe("usage data: every place and control has a name", () => {
  test("telemetry_every_settings_section_is_in_the_list", () => {
    for (const { id } of [...PROJECT_SECTIONS, ...NODE_SECTIONS])
      expect(SECTIONS as readonly string[], id).toContain(id);
    expect(placeOf({ kind: "readiness", section: "no-such" })).toEqual({
      screen: "node_settings",
      section: "other",
    });
  });

  test("telemetry_every_dialog_is_named_and_every_name_is_used", () => {
    const named = uses(/<Modal[^>]*?usage="([a-z_]+)"/g);
    const wizards = uses(/useDialog\((.*)\)/g).flatMap((arg) =>
      [...arg.matchAll(/[?:] "([a-z_]+)"/g)].map((m) => m[1] ?? ""),
    );
    expect([...new Set([...named, ...wizards])].sort()).toEqual([...DIALOGS].sort());
    for (const { name, text } of sources)
      for (const dialog of text.matchAll(/ role="dialog"/g))
        expect(
          name === "packages/ui/src/ui.tsx" || KNOWN_DIALOGS.has(name),
          `${name}:${dialog.index}: a dialog of its own needs useDialog`,
        ).toBe(true);
  });

  test("telemetry_every_marked_control_is_in_the_list_and_every_name_is_used", () => {
    const marked = uses(/data-track="([a-z_]+)"/g);
    // Counted for every link that leaves the app, with no mark of its own.
    expect([...marked, "external_link"].sort()).toEqual([...CONTROLS].sort());
  });

  test("telemetry_every_screen_of_the_list_is_shown_somewhere", () => {
    for (const screen of SCREENS)
      expect(all.includes(`"${screen}"`) || all.includes(`: "${screen}"`), screen).toBe(true);
  });

  test("telemetry_the_published_list_is_what_the_code_sends", () => {
    expect(readFileSync(DOC_PATH, "utf8")).toBe(telemetryDoc());
  });

  test("telemetry_every_step_of_the_first_run_is_reported", () => {
    for (const word of [...ONBOARDING_STEPS, ...ONBOARDING_CHOICES])
      expect(new RegExp(`[sS]tep\\([^)]*"${word}"`).test(all), word).toBe(true);
    for (const action of APP_ACTIONS) expect(all, action).toContain(`"${action}"`);
  });

  test("telemetry_what_is_sent_has_an_address", () => {
    expect(targetOf("#/usage")).toEqual({ route: { kind: "usage" } });
    expect(hashOf({ kind: "usage" })).toBe("#/usage");
    expect(outcomeOf("done")).toBe("completed");
    expect(outcomeOf("running")).toBeUndefined();
  });
});

/** Popovers with the role of a dialog that hold a field, not a task a person begins and leaves. */
const KNOWN_DIALOGS = new Set(
  ["ask", "dictation", "attachments", "usage-ring", "voice", "live-screen"].map(
    (name) => `packages/ui/src/${name}.tsx`,
  ),
);
