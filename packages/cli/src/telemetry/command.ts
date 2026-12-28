/**
 * `kodel telemetry` (`docs/telemetry.md`): `status` only reads; `on` and `off` are the person's answer and refuse
 * without a terminal and inside an agent's session. `relay` is the desktop app's way to the same service: it reads one
 * request from its standard input and answers one line of JSON.
 */
import { resolveBase } from "@kodel-ai/local";
import { type UsageView, usageOn } from "@kodel-ai/node-client/telemetry";
import type { Command } from "commander";
import { z } from "zod/v3";
import type { TelemetryService } from "./service";

export const TELEMETRY_HUMAN_COMMANDS = ["telemetry on", "telemetry off"] as const;

export interface TelemetryCommandContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  requireHuman(): void;
  /** Refuses a call from a command the engine runs or an agent's session; a program may make it. */
  refuseAgent(): void;
  mustConfirm(question: string): Promise<void>;
  fail(message: string): never;
  readInput(): Promise<string>;
  /** A test gives its own. */
  service?: TelemetryService;
}

const relayRequest = z.discriminatedUnion("do", [
  z.object({ do: z.literal("status") }).strict(),
  z.object({ do: z.literal("decide"), on: z.boolean() }).strict(),
  z
    .object({
      do: z.literal("send"),
      batch_id: z.string().max(64),
      events: z.array(z.unknown()).max(100),
    })
    .strict(),
]);

const DELETE_WAIT_MS = 3_000;
const delay = (ms: number) =>
  new Promise<void>((done) => {
    setTimeout(done, ms).unref();
  });

const WHY = {
  env: "off: DO_NOT_TRACK, KODEL_TELEMETRY or CI is set",
  region: "off: not collected in your region",
  build: "off: this kodel is a local build, not a release",
} as const;

export function statusText(view: UsageView): string {
  const lines = [
    `Usage data: ${view.blocked !== undefined ? WHY[view.blocked] : usageOn(view) ? "on" : view.consent === "off" ? "off" : "off (not asked yet)"}`,
  ];
  if (view.decided !== undefined)
    lines.push(
      `Answered:   ${new Date(view.decided.at).toISOString()} (${[...view.decided.by].map((c) => (c < " " ? "?" : c)).join("")})`,
    );
  if (view.install_id !== undefined) lines.push(`ID:         ${view.install_id}`);
  if (view.deleting === true)
    lines.push("Deleting:   what was sent before; asked again until done");
  if (view.last !== undefined)
    lines.push(
      `Last sent:  ${new Date(view.last.at).toISOString()}`,
      JSON.stringify(view.last.event, null, 2),
    );
  return `${lines.join("\n")}\n`;
}

export function registerTelemetryCommands(program: Command, ctx: TelemetryCommandContext): void {
  const service = async (): Promise<TelemetryService> => {
    if (ctx.service !== undefined) return ctx.service;
    const base = resolveBase(ctx.environment);
    const { createTelemetry } = await import("./index");
    const { nodeCollector } = await import("./collect");
    return createTelemetry({
      base,
      env: ctx.environment,
      collect: nodeCollector({ base, env: ctx.environment }),
    });
  };
  const telemetry = program
    .command("telemetry")
    .description("Anonymous usage data: off until you turn it on");

  telemetry
    .command("status", { isDefault: true })
    .description("Show whether usage data is shared, and what was sent last")
    .action(async () => {
      ctx.out(statusText(await (await service()).status()));
    });

  telemetry
    .command("on")
    .description(
      "Share run totals of this machine: counts and outcomes, never code, prompts or names",
    )
    .action(async () => {
      ctx.requireHuman();
      await ctx.mustConfirm(
        "Kodel will send run totals of this machine once a day: counts, outcomes, error codes and the features in use. Never code, prompts, project names or paths. Share",
      );
      await (await service()).decide(true, "terminal");
      ctx.out("Usage data is on. `kodel telemetry status` shows what was sent.\n");
    });

  telemetry
    .command("off")
    .description("Stop sharing and delete what was sent under the ID of this machine")
    .action(async () => {
      ctx.requireHuman();
      const telemetry = await service();
      await telemetry.decide(false, "terminal");
      await telemetry.deletePending();
      const { deleting } = await telemetry.status();
      ctx.out(
        deleting === true
          ? "Usage data is off. The receiver did not answer: the deletion is asked again while the node runs.\n"
          : "Usage data is off, and what was sent is deleted.\n",
      );
    });

  telemetry
    .command("relay", { hidden: true })
    .description("Used by the desktop app")
    .action(async () => {
      ctx.refuseAgent();
      const parsed = relayRequest.safeParse(JSON.parse(await ctx.readInput()));
      if (!parsed.success) ctx.fail("the request is not one this kodel reads");
      const request = parsed.data;
      const telemetry = await service();
      if (request.do === "send") {
        const result = await telemetry.sendOwn(request.batch_id, request.events);
        ctx.out(`${JSON.stringify({ ok: true, result })}\n`);
        return;
      }
      const view =
        request.do === "status"
          ? await telemetry.status()
          : await telemetry.decide(request.on, "desktop app");
      // The app waits for this process: a deletion that takes longer is asked again at the next start, or by the node.
      if (view.deleting === true || (request.do === "decide" && !request.on))
        await Promise.race([telemetry.deletePending(), delay(DELETE_WAIT_MS)]);
      ctx.out(`${JSON.stringify({ ok: true, usage: view })}\n`);
    });
}
