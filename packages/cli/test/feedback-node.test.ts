/**
 * Feedback to the kodel developers on the node (`docs/feedback.md`): an agent drafts, the person sends, the dialog and
 * its files. The inbox is a fake one: these tests send nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listFeedbackDrafts,
  listFeedbackRequests,
  MAX_FEEDBACK_DRAFTS,
  proposeFeedback,
  readFeedbackDraft,
} from "@kodel-ai/local";
import {
  type CardShow,
  checkCardShow,
  FEEDBACK_PROPOSE_TOOL,
  isOwnTool,
  LOCAL_ONLY_TOOLS,
  MCP_TOOL_RIGHTS,
  NO_MANAGER_RIGHTS,
  type PipelineHost,
  PipelineService,
  ROLE_TOOLS,
  withheldTools,
} from "@kodel-ai/pipeline-core";
import { systemName } from "../src/feedback";
import { callManagerNodeTool, type ManagerNodeDeps } from "../src/manager-node-server";
import type { AdminResult } from "../src/web/admin";
import { cleanFile, createNodeFeedback } from "../src/web/feedback";

const REMOTE = "fb_0123456789abcdef";
const SECRET = `AKIA${"C".repeat(16)}`;
let base: string;
let clock: Date;
let calls: { method: string; path: string; body: unknown }[];
let inbox: Record<string, unknown> | number;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-fb-"));
  clock = new Date("2026-12-26T10:00:00Z");
  calls = [];
  inbox = {
    type: "bug",
    message: "gate hangs",
    status: "new",
    createdAt: "2026-12-26T10:00:00Z",
    files: [],
    messages: [],
  };
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
  expect(url.startsWith("https://kodel.ai/api/feedback")).toBe(true);
  expect(init?.redirect).toBe("error");
  const method = init?.method ?? "GET";
  const path = url.slice("https://kodel.ai/api/feedback".length);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
  calls.push({ method, path, body });
  if (typeof inbox === "number") {
    if (inbox === 0) throw new TypeError("fetch failed");
    return Response.json({ error: inbox === 404 ? "not_found" : "no" }, { status: inbox });
  }
  if (method === "GET") return Response.json(inbox);
  if (method === "DELETE") return Response.json({ deleted: true });
  if (path.endsWith("/messages")) return Response.json({ id: "fm_1" }, { status: 201 });
  if (path.includes("/files")) return Response.json({ id: "ff_1" }, { status: 201 });
  return Response.json({ id: REMOTE }, { status: 201 });
};
const node = () => createNodeFeedback({ base, version: "0.1.0", fetch: fetcher, now: () => clock });
const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};
const later = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * 60_000);
};
const developer = (text: string) => ({
  id: "fm_d",
  author: "developer",
  text,
  createdAt: "2026-12-26T11:00:00Z",
});
async function* chunks(...parts: Uint8Array[]) {
  yield* parts;
}

describe("feedback drafts of agents", () => {
  test("fdbk_a_draft_is_kept_redacted_and_nothing_is_sent", async () => {
    const draft = await proposeFeedback(base, {
      type: "bug",
      message: ` gate hangs with ${SECRET} `,
      by: { role: "worker", run: "r_1" },
    });
    expect(draft.id).toMatch(/^fd_[0-9a-f]{12}$/);
    const file = await readFile(join(base, "feedback", "drafts", `${draft.id}.json`), "utf8");
    expect(file).not.toContain(SECRET);
    expect(ok(await node().list(true)).drafts.map((d) => d.id)).toEqual([draft.id]);
    expect(calls).toEqual([]);
    expect(await readFeedbackDraft(base, "../../etc")).toBeUndefined();
  });

  test("fdbk_drafts_are_limited", async () => {
    const one = () => proposeFeedback(base, { type: "bug", message: "x", by: { role: "manager" } });
    for (let i = 0; i < MAX_FEEDBACK_DRAFTS; i++) await one();
    await expect(one()).rejects.toThrow("wait for the person");
  });

  test("fdbk_the_agent_of_a_run_drafts_through_its_host", async () => {
    const asked: unknown[] = [];
    const host = {
      proposeFeedback: async (input: unknown) => {
        asked.push(input);
        return { id: "fd_0123456789ab" };
      },
      open: async () => undefined,
    } as unknown as PipelineHost;
    const service = new PipelineService(host);
    const answer = await service.proposeFeedback({ type: "bug", message: "x" });
    expect(answer).toMatchObject({ ok: true, status: "drafted", draft: "fd_0123456789ab" });
    expect(String((answer as { note?: unknown }).note)).toContain("Nothing was sent");
    expect(
      await service.proposeFeedback({ type: "bug", message: "x", run_id: "r_none" }),
    ).toMatchObject({ ok: false, code: "UNKNOWN_RUN" });
    expect(asked).toHaveLength(1);
    expect(
      await new PipelineService({} as unknown as PipelineHost).proposeFeedback({
        type: "bug",
        message: "x",
      }),
    ).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
  });

  test("fdbk_the_tool_is_served_to_both_roles_and_a_token_needs_the_right_to_propose", () => {
    expect(ROLE_TOOLS.worker).toContain(FEEDBACK_PROPOSE_TOOL);
    expect(ROLE_TOOLS.manager).toContain(FEEDBACK_PROPOSE_TOOL);
    expect(MCP_TOOL_RIGHTS[FEEDBACK_PROPOSE_TOOL]).toBe("propose");
    expect(LOCAL_ONLY_TOOLS).toContain("show_feedback_draft");
    expect(isOwnTool(`mcp__kodel__${FEEDBACK_PROPOSE_TOOL}`)).toBe(true);
    expect(withheldTools({ proposals: false })).toContain(FEEDBACK_PROPOSE_TOOL);
  });

  test("fdbk_the_managers_draft_is_a_card_and_the_agent_is_not_told_what_became_of_it", async () => {
    const shown: CardShow[] = [];
    const deps: ManagerNodeDeps = {
      version: "0.0.0",
      projects: async () => [{ id: "etude", path: "/p/etude" }],
      hostFor: async () => ({}),
      rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
      refusal: () => undefined,
      session: () => "m-1",
      proposeFeedback: (input) => proposeFeedback(base, { ...input, by: { role: "manager" } }),
      feedbackDraft: async (id) => {
        const d = await readFeedbackDraft(base, id);
        return (
          d && {
            id: d.id,
            type: d.type,
            message: d.message,
            by: d.by.role,
            created_at: d.created_at,
          }
        );
      },
      showCard: async (card) => {
        shown.push(card);
      },
    };
    const answer = await callManagerNodeTool(deps, FEEDBACK_PROPOSE_TOOL, {
      type: "bug",
      message: "Approve stays grey",
    });
    expect(answer).toMatchObject({ ok: true, status: "drafted", card: "shown" });
    expect(checkCardShow(shown[0]).ok).toBe(true);
    expect(shown[0]).toMatchObject({
      uri: "ui://kodel/feedback-draft",
      snapshot: { message: "Approve stays grey", by: "manager" },
    });
    for (const bad of [
      { type: "praise", message: "x" },
      { type: "bug", message: "  " },
    ]) {
      expect(await callManagerNodeTool(deps, FEEDBACK_PROPOSE_TOOL, bad)).toMatchObject({
        ok: false,
        code: "INVALID_ARGUMENTS",
      });
    }
    const draft = String((answer as { draft?: unknown }).draft);
    ok(await node().send({ type: "bug", message: "Approve stays grey", draft }));
    const after = await callManagerNodeTool(deps, "show_feedback_draft", { draft });
    expect(after).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(JSON.stringify(after)).not.toMatch(/fb_|sent/);
  });
});

describe("feedback requests of the person", () => {
  test("fdbk_what_is_sent_is_the_text_and_the_system_and_the_inbox_id_stays_on_the_node", async () => {
    const draft = await proposeFeedback(base, {
      type: "bug",
      message: "x",
      by: { role: "worker", run: "r_1" },
    });
    const sent = ok(
      await node().send({ type: "bug", message: `gate hangs ${SECRET}\nsteps`, draft: draft.id }),
    );
    const body = calls[0]?.body as { context: Record<string, string>; message: string };
    expect(Object.keys(body).sort()).toEqual(["context", "message", "type"]);
    expect(Object.keys(body.context).sort()).toEqual([
      "app",
      "arch",
      "kodelVersion",
      "os",
      "runtime",
    ]);
    expect(body.context.runtime).toMatch(/^(Bun|Node) \d+$/);
    expect(body.message).not.toContain(SECRET);
    expect(sent.request).toMatchObject({ status: "new", unread: 0 });
    expect(JSON.stringify(sent)).not.toContain(REMOTE);
    expect(JSON.stringify(ok(await node().list(false)))).not.toContain(REMOTE);
    expect(await listFeedbackDrafts(base)).toEqual([]);
  });

  test("fdbk_a_failed_send_keeps_the_draft_and_makes_no_request", async () => {
    const draft = await proposeFeedback(base, {
      type: "bug",
      message: "x",
      by: { role: "manager" },
    });
    inbox = 0;
    expect(await node().send({ type: "bug", message: "x", draft: draft.id })).toMatchObject({
      ok: false,
      code: "inbox_unreachable",
    });
    expect(await listFeedbackDrafts(base)).toHaveLength(1);
    expect(await listFeedbackRequests(base)).toEqual([]);
  });

  test("fdbk_a_draft_is_sent_once_whatever_window_sends_it", async () => {
    const { id } = await proposeFeedback(base, {
      type: "bug",
      message: "x",
      by: { role: "manager" },
    });
    const port = node();
    const send = () => port.send({ type: "bug", message: "x", draft: id });
    const both = await Promise.all([send(), send()]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await send()).toMatchObject({ ok: false, status: 409, code: "draft_decided" });
    expect(calls).toHaveLength(1);
    expect(await listFeedbackRequests(base)).toHaveLength(1);
  });

  test("fdbk_one_request_the_inbox_cannot_answer_for_does_not_hide_news_of_the_others", async () => {
    let bad = "";
    const port = createNodeFeedback({
      base,
      version: "0.1.0",
      now: () => clock,
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          bad = `fb_${String(calls.length).padStart(16, "0")}`;
          calls.push({ method: "POST", path: "", body: undefined });
          return Response.json({ id: bad }, { status: 201 });
        }
        if (url.endsWith(bad)) return Response.json({ error: "no" }, { status: 500 });
        return Response.json({ ...(inbox as object), status: "triaged" });
      },
    });
    ok(await port.send({ type: "bug", message: "older" }));
    later(1);
    ok(await port.send({ type: "bug", message: "newer, and it fails" }));
    const list = ok(await port.list(true));
    expect(list.reached).toBe(true);
    expect(list.requests.map((r) => r.status)).toEqual(["new", "triaged"]);
  });

  test("fdbk_an_id_of_no_known_form_is_an_answer_not_a_crash", async () => {
    const port = createNodeFeedback({
      base,
      version: "0.1.0",
      fetch: async () => Response.json({ id: "../x" }, { status: 201 }),
    });
    expect(await port.send({ type: "bug", message: "x" })).toMatchObject({
      ok: false,
      code: "inbox_refused",
    });
  });

  test("fdbk_a_reply_of_the_developers_is_new_until_the_request_is_opened", async () => {
    const port = node();
    const { request } = ok(await port.send({ type: "bug", message: "gate hangs" }));
    inbox = {
      ...(inbox as object),
      status: "in_progress",
      messages: [developer("Which version?")],
    };
    const listed = ok(await port.list(true));
    expect(listed.requests[0]).toMatchObject({ status: "in_progress", unread: 1 });
    const { dialog } = ok(await port.open(request.id));
    expect(dialog.messages.map((m) => [m.author, m.text])).toEqual([
      ["user", "gate hangs"],
      ["developer", "Which version?"],
    ]);
    later(5);
    expect(ok(await port.list(true)).requests[0]?.unread).toBe(0);
  });

  test("fdbk_the_inbox_is_asked_seldom_and_only_about_what_may_have_news", async () => {
    const port = node();
    ok(await port.send({ type: "bug", message: "gate hangs" }));
    const reads = () => calls.filter((c) => c.method === "GET").length;
    await port.list(true);
    await port.list(true);
    await port.list(false);
    expect(reads()).toBe(1);
    // Closed, with the developers' word last: no news is expected.
    inbox = { ...(inbox as object), status: "done", messages: [developer("Fixed")] };
    later(5);
    await port.list(true);
    expect(reads()).toBe(2);
    later(600);
    await port.list(true);
    expect(reads()).toBe(2);
    // The person writes to it again, so an answer may come.
    const [kept] = await listFeedbackRequests(base);
    ok(await port.reply(kept?.id ?? "", "Still there"));
    await port.list(true);
    expect(reads()).toBe(3);
  });

  test("fdbk_offline_shows_what_was_heard_last", async () => {
    const port = node();
    ok(await port.send({ type: "bug", message: "gate hangs" }));
    inbox = 0;
    expect(ok(await port.list(true))).toMatchObject({
      reached: false,
      requests: [{ status: "new" }],
    });
  });

  test("fdbk_a_request_the_inbox_no_longer_has_says_so_and_can_be_removed", async () => {
    const port = node();
    const { request } = ok(await port.send({ type: "bug", message: "gate hangs" }));
    inbox = 500;
    await port.list(true);
    expect((await listFeedbackRequests(base))[0]?.status).toBe("new");
    inbox = 404;
    expect(await port.open(request.id)).toMatchObject({ ok: false, code: "feedback_gone" });
    expect(ok(await port.remove(request.id)).removed).toBe(true);
    expect(await readdir(join(base, "feedback", "requests"))).toEqual([]);
  });

  test("fdbk_delete_removes_it_in_the_inbox_first", async () => {
    const port = node();
    const { request } = ok(await port.send({ type: "bug", message: "gate hangs" }));
    inbox = 0;
    expect((await port.remove(request.id)).ok).toBe(false);
    expect(await listFeedbackRequests(base)).toHaveLength(1);
    inbox = {};
    ok(await port.remove(request.id));
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/${REMOTE}` });
    expect(await listFeedbackRequests(base)).toEqual([]);
  });

  test("fdbk_a_file_goes_out_clean_and_within_the_limit", async () => {
    const port = node();
    const { request } = ok(await port.send({ type: "bug", message: "gate hangs" }));
    const log = Buffer.from(`key ${SECRET}\n`);
    const sent = ok(
      await port.attach(request.id, encodeURIComponent("/home/me/error.log"), chunks(log), {
        message: "fm_1",
      }),
    );
    expect(sent.attachment).toMatchObject({ name: "error.log", mime: "text/plain" });
    const call = calls.at(-1);
    expect(call?.path).toBe(`/${REMOTE}/files?name=error.log&message=fm_1`);
    expect(Buffer.from(call?.body as Uint8Array).toString()).not.toContain(SECRET);
    const before = calls.length;
    const big = Buffer.alloc(6 * 1024 * 1024, 65);
    expect(await port.attach(request.id, "a.log", chunks(big, big), {})).toMatchObject({
      status: 413,
    });
    expect(await port.attach(request.id, "a.svg", chunks(Buffer.from("<svg/>")), {})).toMatchObject(
      { status: 415 },
    );
    expect(calls).toHaveLength(before);
  });
});

describe("what leaves the machine", () => {
  test("fdbk_the_system_is_named_without_its_build", () => {
    expect(systemName("darwin", "24.5.0")).toBe("macOS 15");
    expect(systemName("darwin", "25.1.0")).toBe("macOS 26");
    expect(systemName("win32", "10.0.22631")).toBe("Windows 11");
    expect(systemName("win32", "10.0.19045")).toBe("Windows 10");
    expect(systemName("linux", "6.8.0-45-generic")).toBe("Linux 6");
  });

  const chunk = (kind: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, Buffer.from(kind), data, Buffer.alloc(4)]);
  };
  const riff = (kind: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.from(kind), size, data, Buffer.alloc(data.length % 2)]);
  };
  const segment = (marker: number, data: Buffer) => {
    const head = Buffer.from([0xff, marker, 0, 0]);
    head.writeUInt16BE(data.length + 2, 2);
    return Buffer.concat([head, data]);
  };
  const clean = (name: string, bytes: Buffer) => {
    const done = cleanFile(name, bytes);
    return done && Buffer.from(done.bytes);
  };

  test("fdbk_png_and_webp_and_gif_lose_their_metadata_and_keep_the_picture", () => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = chunk("IHDR", Buffer.alloc(13, 1));
    const idat = chunk("IDAT", Buffer.from("picture"));
    const iend = chunk("IEND", Buffer.alloc(0));
    const png = [
      ihdr,
      chunk("tEXt", Buffer.from("GPS here")),
      idat,
      chunk("eXIf", Buffer.from("GPS")),
      iend,
    ];
    expect(clean("a.png", Buffer.concat([sig, ...png, Buffer.from("GPS tail")]))).toEqual(
      Buffer.concat([sig, ihdr, idat, iend]),
    );
    expect(clean("a.png", Buffer.concat([sig, ihdr, idat]))).toBeUndefined();

    const vp8 = riff("VP8 ", Buffer.from("picture"));
    const webp = (...parts: Buffer[]) => {
      const body = Buffer.concat([Buffer.from("WEBP"), ...parts]);
      return riff("RIFF", body);
    };
    const flags = (n: number) => riff("VP8X", Buffer.from([n, 0, 0, 0, 1, 0, 0, 1, 0, 0]));
    expect(
      clean(
        "a.webp",
        webp(flags(0x1c), vp8, riff("EXIF", Buffer.from("GPS")), riff("XMP ", Buffer.from("GPS!"))),
      ),
    ).toEqual(webp(flags(0x10), vp8));

    const frame = (...parts: Buffer[]) =>
      riff("ANMF", Buffer.concat([Buffer.alloc(16, 1), ...parts]));
    expect(
      clean("a.webp", webp(flags(0x02), frame(vp8, riff("EXIF", Buffer.from("GPS"))))),
    ).toEqual(webp(flags(0x02), frame(vp8)));

    const head = Buffer.concat([
      Buffer.from("GIF89a"),
      Buffer.from([1, 0, 1, 0, 0x80, 0, 0]),
      Buffer.alloc(6),
    ]);
    const image = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]);
    const comment = Buffer.concat([
      Buffer.from([0x21, 0xfe, 3]),
      Buffer.from("GPS"),
      Buffer.from([0]),
    ]);
    const end = Buffer.from([0x3b]);
    expect(clean("a.gif", Buffer.concat([head, comment, image, end]))).toEqual(
      Buffer.concat([head, image, end]),
    );
  });

  test("fdbk_a_photo_loses_its_place_and_camera_but_not_which_way_is_up", () => {
    const tiff = Buffer.alloc(8 + 2 + 24 + 4);
    tiff.write("II*\0", 0, "latin1");
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(2, 8);
    tiff.writeUInt16LE(0x010f, 10);
    tiff.writeUInt16LE(0x0112, 22);
    tiff.writeUInt16LE(3, 24);
    tiff.writeUInt32LE(1, 26);
    tiff.writeUInt16LE(6, 30);
    const exif = segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0"), tiff, Buffer.from("GPS")]));
    const jfif = segment(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 0, 0, 1, 0, 1, 0, 0]));
    const scan = Buffer.concat([
      segment(0xda, Buffer.from([1, 2])),
      Buffer.from([5, 0xff, 0, 6, 0xff, 0xd0, 7]),
    ]);
    const soi = Buffer.from([0xff, 0xd8]);
    const eoi = Buffer.from([0xff, 0xd9]);
    const photo = Buffer.concat([
      soi,
      jfif,
      exif,
      segment(0xfe, Buffer.from("GPS")),
      scan,
      eoi,
      Buffer.from("GPS"),
    ]);
    const out = clean("a.jpg", photo) ?? Buffer.alloc(0);
    expect(out.includes("GPS")).toBe(false);
    expect(out.subarray(out.indexOf(jfif))).toEqual(Buffer.concat([jfif, scan, eoi]));
    // The small picture in the JFIF header and an Adobe segment that is none go too.
    const thumb = segment(
      0xe0,
      Buffer.concat([jfif.subarray(4, 16), Buffer.from([1, 1]), Buffer.from("GPS")]),
    );
    const notAdobe = segment(0xee, Buffer.from("AdobeGPS"));
    const adobe = segment(0xee, Buffer.concat([Buffer.from("Adobe"), Buffer.alloc(7, 1)]));
    expect(clean("a.jpg", Buffer.concat([soi, thumb, notAdobe, adobe, scan, eoi]))).toEqual(
      Buffer.concat([soi, jfif, adobe, scan, eoi]),
    );
    // Its own output reads the same way: the orientation 6 is still there.
    expect(clean("a.jpg", out)).toEqual(out);
    expect(out.includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6]))).toBe(true);
    expect(clean("a.jpg", photo.subarray(0, 40))).toBeUndefined();
  });

  test("fdbk_other_files_are_refused_whatever_their_name", () => {
    expect(clean("a.png", Buffer.from("<html>"))).toBeUndefined();
    expect(clean("run.sh", Buffer.from("echo"))).toBeUndefined();
    expect(clean("a.txt", Buffer.from([65, 0, 66]))).toBeUndefined();
    expect(cleanFile("a.pdf", Buffer.from("%PDF-1.7"))?.mime).toBe("application/pdf");
  });
});
