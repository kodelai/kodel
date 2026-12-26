/** What a node, and the desktop app for itself, answer about usage data (`GET /v1/telemetry`). */
import type { UsageContext, UsageEvent } from "./schema";

/**
 * Why nothing is collected whatever the person chose: `env`, the machine says so (`DO_NOT_TRACK`, `KODEL_TELEMETRY=0`,
 * CI); `region`, kodel does not collect there; `build`, this is no release (a local build).
 */
export type UsageBlock = "env" | "region" | "build";

export interface UsageView {
  /** The person's answer; `undecided`: not asked yet, or the text they agreed to has changed. */
  consent: "undecided" | "on" | "off";
  consent_v: number;
  blocked?: UsageBlock;
  /** The random id the data is kept under; only while it is on. */
  install_id?: string;
  /** When and from where the answer was given. */
  decided?: { at: number; by: string };
  /** The last summary of the runs, as it was sent. */
  last?: { at: number; event: UsageEvent };
  /** A deletion that is not confirmed yet: it is asked again. */
  deleting?: true;
  /** The program that would send: its release, channel and system. Absent for a local build. */
  context?: Omit<UsageContext, "client">;
}

/** Whether data goes out now. */
export const usageOn = (view: UsageView): boolean =>
  view.consent === "on" && view.blocked === undefined;

/** Whether the person can be asked: not answered yet, and an answer would count for something. */
export const usageAskable = (view: UsageView): boolean =>
  view.consent === "undecided" && view.blocked === undefined;

/** The time zones of Russia: the question is not asked there and nothing is collected (`docs/telemetry.md`). */
const RUSSIAN_ZONES: ReadonlySet<string> = new Set([
  "Asia/Anadyr",
  "Asia/Barnaul",
  "Asia/Chita",
  "Asia/Irkutsk",
  "Asia/Kamchatka",
  "Asia/Khandyga",
  "Asia/Krasnoyarsk",
  "Asia/Magadan",
  "Asia/Novokuznetsk",
  "Asia/Novosibirsk",
  "Asia/Omsk",
  "Asia/Sakhalin",
  "Asia/Srednekolymsk",
  "Asia/Tomsk",
  "Asia/Ust-Nera",
  "Asia/Vladivostok",
  "Asia/Yakutsk",
  "Asia/Yekaterinburg",
  "Europe/Astrakhan",
  "Europe/Kaliningrad",
  "Europe/Kirov",
  "Europe/Moscow",
  "Europe/Samara",
  "Europe/Saratov",
  "Europe/Simferopol",
  "Europe/Ulyanovsk",
  "Europe/Volgograd",
  "W-SU",
]);

export const isBlockedZone = (zone: string | undefined): boolean =>
  zone !== undefined && RUSSIAN_ZONES.has(zone);
