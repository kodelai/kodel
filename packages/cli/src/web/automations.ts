/** The routes of the node's automations (`docs/automations.md`): a person's, from a paired device or the local socket. */
import { artifactFiles, openArtifact, readArtifactVersions } from "@kodel-ai/local";
import type { AutomationProposalDetail } from "@kodel-ai/node-client";
import { redactText } from "@kodel-ai/pipeline-core";
import {
  AUTOMATION_ARGUMENTS_MAX,
  AUTOMATION_ID,
  AUTOMATION_PROPOSAL_ID,
  automationSpecSchema,
  isTextKind,
  START_ID,
} from "@kodel-ai/pipeline-core/automations";
import { z } from "zod/v3";
import { AutomationsError, type AutomationsService } from "../node/automations";
import type { WebResponse } from "./handler";
import type { RouteKey } from "./scope";

/** The most one answer gives of a file: the window reads a longer one in pieces. */
export const ARTIFACT_PIECE = 8 * 1024 * 1024;

const createBody = z.object({ spec: automationSpecSchema, enabled: z.boolean() }).strict();
const changeBody = z
  .object({ spec: automationSpecSchema, rev: z.number().int().positive() })
  .strict();
const enabledBody = z.object({ enabled: z.boolean() }).strict();
const runBody = z
  .object({
    arguments: z.string().max(AUTOMATION_ARGUMENTS_MAX).optional(),
    rev: z.number().int().positive().optional(),
  })
  .strict();
const emptyBody = z.object({}).strict();
const via = z.string().max(64).optional();
const acceptBody = z
  .object({ spec: automationSpecSchema.optional(), enabled: z.boolean().optional(), via })
  .strict();
const discardBody = z.object({ via }).strict();

export interface AutomationRouteInput {
  service: AutomationsService;
  base: string;
  key: RouteKey;
  params: Record<string, string>;
  query: URLSearchParams;
  who: string;
  /** The body against a schema, strictly; `undefined` when it is not one. */
  body<T>(schema: z.ZodType<T>): T | undefined;
  /** Why the body was refused, in the schema's words. */
  why(schema: z.ZodTypeAny): string;
  audit(line: string): void;
  /** Tell the manager whose card this decision came through (`via`). */
  note(via: string | undefined, proposal: AutomationProposalDetail): void;
  json(status: number, value: unknown): WebResponse;
  fail(status: number, code: string, message: string): WebResponse;
}

const STATUS = { not_found: 404, bad_request: 400, conflict: 409, refused: 409 } as const;

export async function automationRoute(input: AutomationRouteInput): Promise<WebResponse> {
  const { service, params, who, json, fail, audit } = input;
  const id = params.automation ?? "";
  const start = params.start ?? "";
  if (params.automation !== undefined && !AUTOMATION_ID.test(id)) {
    return fail(404, "not_found", "There is no such automation.");
  }
  if (params.start !== undefined && !START_ID.test(start)) {
    return fail(404, "not_found", "There is no such start.");
  }
  const proposal = params.proposal ?? "";
  if (params.proposal !== undefined && !AUTOMATION_PROPOSAL_ID.test(proposal)) {
    return fail(404, "not_found", "There is no such proposal.");
  }
  const bad = (schema: z.ZodTypeAny) => fail(400, "bad_request", input.why(schema));
  try {
    switch (input.key) {
      case "GET /v1/automations":
        return json(200, { ok: true, ...(await service.list()) });
      case "POST /v1/automations": {
        const body = input.body(createBody);
        if (body === undefined) return bad(createBody);
        const automation = await service.create(body.spec, body.enabled, who);
        audit(`${who} created the automation ${automation.id}${body.enabled ? ", on" : ""}`);
        return json(200, { ok: true, automation });
      }
      case "GET /v1/automations/{automation}": {
        const before = input.query.get("before") ?? undefined;
        if (before !== undefined && !START_ID.test(before)) {
          return fail(400, "bad_request", "Before which start?");
        }
        return json(200, { ok: true, ...(await service.detail(id, before)) });
      }
      case "POST /v1/automations/{automation}": {
        const body = input.body(changeBody);
        if (body === undefined) return bad(changeBody);
        const automation = await service.change(id, body.rev, body.spec, who);
        audit(`${who} changed the automation ${id}`);
        return json(200, { ok: true, automation });
      }
      case "DELETE /v1/automations/{automation}":
        await service.remove(id, who);
        audit(`${who} deleted the automation ${id}`);
        return json(200, { ok: true });
      case "POST /v1/automations/{automation}/enabled": {
        const body = input.body(enabledBody);
        if (body === undefined) return bad(enabledBody);
        const automation = await service.enable(id, body.enabled, who);
        audit(`${who} turned the automation ${id} ${body.enabled ? "on" : "off"}`);
        return json(200, { ok: true, automation });
      }
      case "POST /v1/automations/{automation}/run": {
        const body = input.body(runBody);
        if (body === undefined) return bad(runBody);
        const made = await service.run(id, body.arguments, body.rev);
        audit(`${who} started the automation ${id} (${made.id})`);
        return json(200, { ok: true, start: made });
      }
      case "GET /v1/automation-proposals/{proposal}":
        return json(200, { ok: true, proposal: await service.proposal(proposal) });
      case "POST /v1/automation-proposals/{proposal}/accept": {
        const body = input.body(acceptBody);
        if (body === undefined) return bad(acceptBody);
        const done = await service.accept(
          proposal,
          {
            ...(body.spec === undefined ? {} : { spec: body.spec }),
            ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          },
          who,
        );
        const edited = done.decision?.edited ?? [];
        audit(
          `${who} accepted ${proposal}: ${done.kind} of the automation ${done.automation}${done.decision?.enabled === true ? ", on" : ""}${edited.length === 0 ? "" : `, with ${edited.join(", ")} changed`}`,
        );
        input.note(body.via, done);
        return json(200, { ok: true, proposal: done });
      }
      case "POST /v1/automation-proposals/{proposal}/discard": {
        const body = input.body(discardBody);
        if (body === undefined) return bad(discardBody);
        const done = await service.discard(proposal, who);
        audit(`${who} discarded ${proposal} about the automation ${done.automation}`);
        input.note(body.via, done);
        return json(200, { ok: true, proposal: done });
      }
      case "GET /v1/automations/{automation}/starts/{start}":
        return json(200, { ok: true, start: await service.start(id, start) });
      case "POST /v1/automations/{automation}/starts/{start}/stop":
        if (input.body(emptyBody) === undefined) return bad(emptyBody);
        await service.stop(id, start);
        audit(`${who} stopped the start ${start} of the automation ${id}`);
        return json(200, { ok: true });
      case "POST /v1/automations/{automation}/starts/{start}/seen":
        if (input.body(emptyBody) === undefined) return bad(emptyBody);
        await service.seen(id, start);
        return json(200, { ok: true });
      case "GET /v1/automations/{automation}/starts/{start}/artifacts/{artifact}/content":
        return await artifactAnswer(input, id, start);
      default:
        return fail(404, "not_found", "No such route.");
    }
  } catch (error) {
    if (error instanceof AutomationsError) {
      return fail(STATUS[error.code], error.code, redactText(error.message));
    }
    throw error;
  }
}

/** The types a browser is told as they are: pictures and videos it draws itself, never a document it would run. */
const SHOWN = /^(?:image\/(?:png|jpeg|gif|webp)|video\/(?:mp4|webm))$/;

async function artifactAnswer(
  input: AutomationRouteInput,
  automation: string,
  start: string,
): Promise<WebResponse> {
  const { fail, query } = input;
  const number = (name: string, or: number): number => {
    const text = query.get(name);
    return text === null ? or : /^\d{1,15}$/.test(text) ? Number(text) : Number.NaN;
  };
  // The service knows the automation: a deleted one shows nothing.
  await input.service.start(automation, start);
  const file = artifactFiles(await readArtifactVersions(input.base, automation, start)).find(
    (f) => f.latest.id === input.params.artifact,
  );
  const version = number("version", file?.latest.version ?? 0);
  const record = file?.versions.find((v) => v.version === version);
  if (record === undefined) return fail(404, "not_found", "There is no such file.");
  const offset = number("offset", 0);
  const want = Math.min(number("bytes", ARTIFACT_PIECE), ARTIFACT_PIECE);
  if (!Number.isFinite(offset) || !Number.isFinite(want)) {
    return fail(400, "bad_request", "Which part of the file?");
  }
  const { handle, bytes } = await openArtifact(input.base, automation, start, record);
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(want, bytes - offset)));
    let at = 0;
    while (at < buffer.length) {
      const { bytesRead } = await handle.read(buffer, at, buffer.length - at, offset + at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    const type = isTextKind(record.kind)
      ? "text/plain; charset=utf-8"
      : SHOWN.test(record.mime)
        ? record.mime
        : "application/octet-stream";
    return {
      status: 200,
      headers: {
        "content-type": type,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(record.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, max-age=3600",
      },
      body: new Uint8Array(buffer.subarray(0, at)),
    };
  } finally {
    await handle.close();
  }
}
