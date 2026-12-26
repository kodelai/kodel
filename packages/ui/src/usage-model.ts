/**
 * Whom a window asks about usage data, and what each place in it is called there (`docs/telemetry.md`). Pure, so a test
 * reads it without a browser.
 */
import {
  CONSENT_VERSION,
  type Dialog,
  isBlockedZone,
  isUuid,
  type Outcome,
  type Screen,
  SECTIONS,
  type Section,
  type UsageContext,
  type UsageView,
  usageAskable,
  usageOn,
} from "@kodel-ai/node-client/telemetry";
import type { WinRef, WsRoute } from "./workspace-model";

export type { Dialog };

/** The answer kept in a browser: the person's who opened the page, not the node's. */
export interface BrowserChoice {
  v: 1;
  consent?: "on" | "off";
  consent_v?: number;
  install_id?: string;
  decided_at?: number;
  /** Ids to be deleted that no node has taken over yet. */
  deletes: string[];
  /** A result of a run was seen in this browser before. */
  seen_result?: true;
}

export const NO_CHOICE: BrowserChoice = { v: 1, deletes: [] };

/** What the page's storage holds; anything else is as if nothing was answered. */
export function readChoice(text: string | null): BrowserChoice {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return NO_CHOICE;
  }
  if (typeof raw !== "object" || raw === null || (raw as { v?: unknown }).v !== 1) return NO_CHOICE;
  const { consent, consent_v, install_id, decided_at, deletes, seen_result } = raw as Record<
    string,
    unknown
  >;
  return {
    v: 1,
    ...(consent === "on" || consent === "off" ? { consent } : {}),
    ...(typeof consent_v === "number" ? { consent_v } : {}),
    ...(isUuid(install_id) ? { install_id } : {}),
    ...(typeof decided_at === "number" ? { decided_at } : {}),
    deletes: Array.isArray(deletes) ? deletes.filter(isUuid) : [],
    ...(seen_result === true ? { seen_result } : {}),
  };
}

export const browserOn = (choice: BrowserChoice): boolean =>
  choice.consent === "on" &&
  (choice.consent_v ?? 0) >= CONSENT_VERSION &&
  choice.install_id !== undefined;

const browserAsked = (choice: BrowserChoice): boolean =>
  choice.consent === "off" || browserOn(choice);

export interface UsageState {
  /** What the open node said; absent before it did, and for a node that has no usage data. */
  node?: UsageView;
  /** The desktop app's own, kept by `kodel` on its computer. */
  machine?: UsageView;
  /** This page's own; only in a browser. */
  browser?: BrowserChoice;
  /** The open node is this computer's, with one answer for it and the app. */
  single: boolean;
  zone?: string | undefined;
}

export interface Ask {
  node: boolean;
  app: boolean;
}

/** Whom the window asks now, if anyone. */
export function askOf(state: UsageState): Ask | undefined {
  const { node, machine, browser, single } = state;
  if (isBlockedZone(state.zone)) return undefined;
  const askNode = !single && node !== undefined && usageAskable(node);
  // A browser sends through the node, so it is asked only where the node shares, or is asked along with it.
  const askApp =
    machine !== undefined
      ? usageAskable(machine)
      : browser !== undefined &&
        !browserAsked(browser) &&
        node !== undefined &&
        (askNode || usageOn(node));
  return askNode || askApp ? { node: askNode, app: askApp } : undefined;
}

/** Whether what the person does in this window is recorded now. */
export function recording(state: UsageState): boolean {
  if (isBlockedZone(state.zone)) return false;
  if (state.machine !== undefined) return usageOn(state.machine);
  return (
    state.browser !== undefined &&
    browserOn(state.browser) &&
    state.node !== undefined &&
    usageOn(state.node)
  );
}

export function askWords(ask: Ask, node: string, app: string): { title: string; text: string } {
  const never = "Never code, prompts or project names.";
  if (ask.node && ask.app)
    return {
      title: "Help improve Kodel?",
      text: `Share screens, actions, errors and run totals from ${node} and ${app}. ${never}`,
    };
  if (ask.node)
    return { title: `Share from ${node}?`, text: `Run totals and errors, once a day. ${never}` };
  return { title: `Share from ${app}?`, text: `Screens, actions and errors. ${never}` };
}

/** Why a switch cannot be used, in the words beside it. */
export function blockedWords(view: UsageView | undefined): string | undefined {
  switch (view?.blocked) {
    case "env":
      return "Turned off by DO_NOT_TRACK";
    case "region":
      return "Not collected in your region";
    case "build":
      return "Not available in this build";
    default:
      return undefined;
  }
}

/** The screen each place is counted as; a new place does not compile without one. */
const SCREEN_OF: Record<WsRoute["kind"], Screen> = {
  home: "home",
  run: "run",
  work: "work",
  step: "step",
  manager: "manager",
  worker: "worker",
  tasks: "tasks",
  settings: "settings",
  readiness: "node_settings",
  "node-add": "node_add",
  "task-new": "task_new",
  onboarding: "onboarding",
  pipelines: "pipelines",
  pipeline: "pipeline",
  "pipeline-new": "pipeline_new",
  proposal: "pipeline_proposal",
  plugins: "plugins",
  plugin: "plugin",
  automations: "automations",
  artifact: "artifact",
  usage: "usage_details",
};

const PANEL_OF: Record<WinRef["kind"], Screen> = {
  task: "panel_task",
  run: "panel_run",
  file: "panel_file",
  step: "panel_step",
  workspace: "panel_workspace",
  files: "panel_files",
  history: "panel_history",
  terminal: "panel_terminal",
  wfile: "panel_file",
  plugin: "panel_plugin",
  "plugin-panel": "panel_plugin",
  "catalog-plugin": "panel_plugin",
  "installed-plugin": "panel_plugin",
  screen: "panel_browser",
  skill: "panel_skill",
  "skill-proposal": "panel_skill_proposal",
  "pipeline-change": "panel_pipeline_change",
  automation: "panel_automation",
  "automation-form": "panel_automation_form",
  "automation-start": "panel_automation_start",
};

const sectionOf = (name: string): Section => SECTIONS.find((s) => s === name) ?? "other";

export function placeOf(route: WsRoute): { screen: Screen; section?: Section } {
  const screen = SCREEN_OF[route.kind];
  switch (route.kind) {
    case "settings":
      return { screen, section: sectionOf(route.section ?? "tasks") };
    case "readiness":
      return { screen, section: sectionOf(route.section ?? "readiness") };
    case "plugins":
      return {
        screen,
        section: route.proposal === undefined ? (route.tab ?? "browse") : "develop",
      };
    default:
      return { screen };
  }
}

export const panelOf = (ref: WinRef): Screen => PANEL_OF[ref.kind];

/** How a run in the lists ended; `undefined` while it goes on. */
export const outcomeOf = (status: string | undefined): Outcome | undefined =>
  status === "done"
    ? "completed"
    : status === "failed" || status === "canceled"
      ? status
      : undefined;

export function systemOf(userAgent: string): UsageContext["os"] {
  if (/iPhone|iPad/.test(userAgent)) return "ios";
  if (/Android/.test(userAgent)) return "android";
  if (/Mac/.test(userAgent)) return "macos";
  if (/Windows/.test(userAgent)) return "windows";
  return /Linux|X11/.test(userAgent) ? "linux" : "other";
}

/** What was sent, in one line of the settings: the action or the screen, then what tells it apart. */
export function eventLine(event: { screen?: string; props: Record<string, unknown> }): string {
  const { props } = event;
  const words = [props.action, props.control, props.dialog, props.step, props.day]
    .concat(props.choice, props.code, props.result, props.outcome, props.section)
    .filter((w): w is string => typeof w === "string");
  // What a screen says is about itself; an action is told by its own name.
  if (event.screen !== undefined && (words.length === 0 || props.section !== undefined))
    words.unshift(event.screen);
  if (typeof props.ms === "number") words.push(`${props.ms} ms`);
  return words.join(" · ");
}
