/**
 * The window's Download of what a plugin's sidecar needs (`/v1/node/plugins/installed/{plugin}/sidecar`): the person's
 * install, as `kodel plugin sidecar install <id>` makes it at a terminal, run by the node in the background. The person
 * sees the plan first and sends it back (`confirmed`), so what runs is what was shown; one install of a plugin runs at a
 * time, its last lines are kept for the window, and Cancel stops it with nothing kept. A node that stops stops it
 * (its temporary folder goes as the node exits, or with the next install); a docker pull that is cancelled stops its
 * client, and the daemon may still finish the pull of that pinned image.
 */
import { KodelError, redactText } from "@kodel-ai/pipeline-core";
import { z } from "zod/v3";
import {
  runSidecarSetup,
  type SidecarPlan,
  type SidecarState,
  sidecarState,
} from "../sidecar-setup";

/** The plan as the window shows it and sends it back. */
const planBody = z.union([
  z
    .object({
      kind: z.literal("install"),
      plugin: z.string().min(1).max(100),
      label: z.string().max(500),
      command: z.array(z.string().max(500)).min(1).max(20),
      hosts: z.array(z.string().max(300)).max(50),
      platform: z.string().min(1).max(60),
      files: z.number().int().min(0).max(10_000),
      code: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pull"),
      plugin: z.string().min(1).max(100),
      image: z.string().min(1).max(500),
    })
    .strict(),
]);
export const sidecarStartBody = z.object({ plan: planBody, confirmed: z.literal(true) }).strict();

/** The lines of an install kept for the window. */
const LINES_KEPT = 40;

export interface SidecarJobView {
  state: "running" | "done" | "failed" | "cancelled";
  started_at: string;
  ended_at?: string;
  /** Who started it (`local`, or the device). */
  by: string;
  /** Its last lines, redacted. */
  lines: string[];
  /** Why it failed. */
  message?: string;
}

interface Job extends SidecarJobView {
  stop: AbortController;
}

export interface SidecarJobs {
  view(id: string): Promise<{ sidecar: SidecarState; job?: SidecarJobView }>;
  start(
    id: string,
    plan: SidecarPlan,
    by: string,
  ): Promise<{ ok: true; job: SidecarJobView } | { ok: false; reason: "running" }>;
  cancel(id: string): boolean;
}

export function sidecarJobs(o: {
  base: string;
  env: Record<string, string | undefined>;
  /** The journal of the node: an install's start and end. */
  audit?: (line: string) => void;
  now?: () => Date;
}): SidecarJobs {
  const now = () => (o.now?.() ?? new Date()).toISOString();
  const jobs = new Map<string, Job>();
  // A node that stops stops its installs (each in a process group of its own, which would outlive it).
  process.once("exit", () => {
    for (const job of jobs.values()) if (job.state === "running") job.stop.abort();
  });
  const shown = (job: Job): SidecarJobView => {
    const { stop: _stop, ...view } = job;
    return { ...view, lines: [...view.lines] };
  };
  return {
    async view(id) {
      // The job before the state: a job read as done is always there in the state read after it.
      const job = jobs.get(id);
      const seen = job === undefined ? undefined : shown(job);
      const sidecar = await sidecarState(o.base, id, o.env);
      return { sidecar, ...(seen === undefined ? {} : { job: seen }) };
    },
    async start(id, plan, by) {
      if (jobs.get(id)?.state === "running") return { ok: false, reason: "running" };
      // Held from here, before the plan is read: a second Download that comes meanwhile finds it running.
      const job: Job = {
        state: "running",
        started_at: now(),
        by,
        lines: [],
        stop: new AbortController(),
      };
      const before = jobs.get(id);
      jobs.set(id, job);
      // The plan is checked against what the node would do now before anything runs (a newer version shows anew).
      let state: SidecarState;
      try {
        state = await sidecarState(o.base, id, o.env);
      } catch (e) {
        if (before === undefined) jobs.delete(id);
        else jobs.set(id, before);
        throw e;
      }
      if (JSON.stringify(state.plan) !== JSON.stringify(plan)) {
        if (before === undefined) jobs.delete(id);
        else jobs.set(id, before);
        throw new KodelError(
          "PLUGIN_INVALID",
          `what the install of plugin "${id}" does has changed: look at it again`,
        );
      }
      o.audit?.(
        `${by} started the install of the sidecar of plugin ${id} (${plan.kind === "pull" ? plan.image : plan.hosts.join(", ")})`,
      );
      const keep = (line: string) => {
        job.lines.push(redactText(line).slice(0, 500));
        if (job.lines.length > LINES_KEPT) job.lines.splice(0, job.lines.length - LINES_KEPT);
      };
      void runSidecarSetup({
        base: o.base,
        id,
        plan,
        env: o.env,
        onLine: keep,
        signal: job.stop.signal,
      })
        .then(
          () => {
            job.state = "done";
            o.audit?.(`the install of the sidecar of plugin ${id} is done`);
          },
          (e: unknown) => {
            job.state = job.stop.signal.aborted ? "cancelled" : "failed";
            if (job.state === "failed")
              job.message = redactText(e instanceof Error ? e.message : String(e)).slice(0, 1000);
            o.audit?.(
              `the install of the sidecar of plugin ${id} ${job.state === "cancelled" ? "was cancelled" : `failed: ${job.message}`}`,
            );
          },
        )
        .finally(() => {
          job.ended_at = now();
        });
      return { ok: true, job: shown(job) };
    },
    cancel(id) {
      const job = jobs.get(id);
      if (job?.state !== "running") return false;
      job.stop.abort();
      return true;
    },
  };
}
