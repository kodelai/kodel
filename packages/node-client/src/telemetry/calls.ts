/**
 * What the calls of the client tell the tracker besides their route: the choice in their body, where the choice itself
 * answers a question, and the ids of the settings they change. The body itself goes no further than here.
 */
import { resolveSetting } from "@kodel-ai/pipeline-core/settings";
import type { CallObserver } from "../client";
import { type Choice, known } from "./lists";
import type { UsageTracker } from "./tracker";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const engineOf = (value: unknown): Choice | undefined =>
  typeof value === "string" ? known(["claude", "codex", "opencode"] as const, value) : undefined;

const VERDICTS: Readonly<Record<string, Choice>> = {
  approve: "approved",
  reject: "rejected",
  resume: "resumed",
};

const QUEUE_OPS: Readonly<Record<string, Choice>> = {
  add: "queue_add",
  remove: "queue_remove",
  pin: "queue_pin",
  pin_next: "queue_pin",
  unpin: "queue_unpin",
  hold: "queue_hold",
  release: "queue_release",
};

const settingIds = (ids: readonly unknown[]): string[] => [
  ...new Set(
    ids.map((id) => (typeof id === "string" ? (resolveSetting(id)?.def.id ?? "other") : "other")),
  ),
];

/** The choice of a call, from its body, by the end of its path. */
export function choiceOf(path: string, body: unknown): Choice | undefined {
  const signIn = /\/engines\/([^/]+)\/login$/.exec(path);
  if (signIn !== null) return engineOf(signIn[1]);
  if (!isObject(body)) return undefined;
  if (path.endsWith("/queue")) {
    if (typeof body.op === "string") return QUEUE_OPS[body.op] ?? "other";
    if (body.autostart !== undefined || body.hold_new !== undefined) return "queue_autostart";
    return body.dispatcher === undefined ? "other" : "queue_dispatcher";
  }
  if (path.endsWith("/enabled") && typeof body.enabled === "boolean")
    return body.enabled ? "on" : "off";
  if (path.endsWith("/autostart")) {
    return typeof body.paused === "boolean" ? (body.paused ? "off" : "on") : undefined;
  }
  if (/\/(workers|managers|start|restart)$/.test(path)) return engineOf(body.engine);
  return undefined;
}

export function settingsOf(path: string, body: unknown): string[] | undefined {
  if (path !== "/v1/settings" || !isObject(body)) return undefined;
  const lines = [body.values, body.credentials].flatMap((l) => (Array.isArray(l) ? l : []));
  return settingIds(lines.map((line) => (isObject(line) ? line.setting : undefined)));
}

/**
 * A refusal the node gives inside an answer of 200, with the engine it is about, and an answer that only asks to
 * confirm.
 */
export function endOf(answer: unknown): { asks: boolean; refused?: string; engine?: Choice } {
  if (!isObject(answer)) return { asks: false };
  if (answer.step === "confirm") return { asks: true };
  for (const part of [answer.result, answer.outcome]) {
    if (!isObject(part)) continue;
    if (part.status !== "refused" && part.ok !== false) continue;
    const code = [part.code, part.why].find((c): c is string => typeof c === "string");
    const engine = engineOf(part.engine);
    return {
      asks: false,
      refused: code ?? "refused",
      ...(engine === undefined ? {} : { engine }),
    };
  }
  return { asks: false };
}

/** Tells the tracker of every call of a client. A verdict is in the check before it, so it is kept by its flow. */
export function observeCalls(tracker: UsageTracker): CallObserver {
  const verdicts = new Map<number, Choice>();
  return {
    started: (method) => tracker.callStarted(method),
    ended(call) {
      const { body, answer, ...rest } = call;
      if (call.path.endsWith("/decisions/check") && isObject(body) && isObject(answer)) {
        if (typeof answer.flow === "number" && typeof body.decision === "string") {
          verdicts.set(answer.flow, VERDICTS[body.decision] ?? "other");
          if (verdicts.size > 50) verdicts.delete([...verdicts.keys()][0] as number);
        }
      }
      const decided =
        call.path.endsWith("/decisions") && isObject(body) && typeof body.flow === "number"
          ? verdicts.get(body.flow)
          : undefined;
      const settings = settingsOf(call.path, body);
      const { asks, refused, engine } = endOf(call.method === "GET" ? undefined : answer);
      const choice = decided ?? choiceOf(call.path, body) ?? engine;
      if (asks) {
        tracker.callAsked();
        return;
      }
      tracker.callEnded({
        ...rest,
        ...(refused === undefined ? {} : { ok: false, code: refused }),
        ...(choice === undefined ? {} : { choice }),
        ...(settings === undefined ? {} : { settings }),
      });
    },
  };
}
