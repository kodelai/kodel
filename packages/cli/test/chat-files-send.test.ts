/**
 * What a send does with attached files, for a session started by hand: the copy for the agent, the live and the
 * sleeping session, and a send that fails (`docs/attachments.md`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatFileOwner, ChatFileStore, copyForAgent } from "@kodel-ai/local";
import { SessionError } from "@kodel-ai/pipeline-core";
import { forgetSessionFiles } from "../src/chat-files-send";
import { workerSessions } from "../src/web/workers";
import type { ContinueSessionInput } from "../src/worker-launcher";
import { fake, sessionId } from "./web-workers-support";

const WID = "w00000001";
const NAME = `kx-${WID}`;
const WORKER = { title: "t", branch: `kodel/${WID}`, shared: false };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let dir: string;
let work: string;
let store: ChatFileStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-chat-send-"));
  work = join(dir, "work");
  mkdirSync(work);
  store = new ChatFileStore({ root: join(dir, "chat-files") });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function* bytes(buffer: Buffer) {
  yield buffer;
}

const upload = async (sessions: ReturnType<typeof workerSessions>, name: string) => {
  const done = await sessions.attach("p1").upload(WID, name, bytes(PNG), {});
  if (!done.ok) throw new Error(done.reason);
  return done.attachment;
};

describe("files with a message to a session by hand", () => {
  const live = (engine = "claude") => {
    const f = fake({ chatFiles: store });
    f.add({
      id: sessionId(1),
      name: NAME,
      cwd: work,
      agent: { engine, session: "11111111-1111-4111-8111-111111111111" },
      worker: WORKER,
    });
    return { f, sessions: workerSessions(f.deps) };
  };

  test("send_attachments_idle_worker: the live session gets the files, the copy is made, the files are sent", async () => {
    const { f, sessions } = live();
    const one = await upload(sessions, "image.png");
    expect(await sessions.send(WID, "", { project: "p1", ids: [one.id] })).toEqual({ ok: true });
    const opts = f.sendOpts[0] as { attachments: { name: string; path: string; source: string }[] };
    expect(opts.attachments).toEqual([
      expect.objectContaining({ name: "image.png", path: `${WID}/${one.id}/image.png` }),
    ]);
    expect(existsSync(join(work, ".kodel", "chat-files", opts.attachments[0]?.path ?? "x"))).toBe(
      true,
    );
    // sent: nothing waits any more
    expect(await sessions.attach("p1").list(WID)).toEqual({ ok: true, attachments: [] });
    // a message with no files is as it was
    await sessions.send(WID, "hi");
    expect(f.sendOpts[1]).toBeUndefined();
  });

  test("failed_send_keeps_pending_and_removes_copies", async () => {
    const { f, sessions } = live();
    f.deps.adapter.send = async () => {
      throw new SessionError("NOT_RUNNING", "the holder is gone");
    };
    const one = await upload(sessions, "image.png");
    const done = await sessions.send(WID, "x", { project: "p1", ids: [one.id] });
    expect(done).toMatchObject({ ok: false });
    // the files wait, the copy is gone, and the person may send again
    const list = await sessions.attach("p1").list(WID);
    expect(list.ok && list.attachments.map((a) => a.id)).toEqual([one.id]);
    const folder = join(work, ".kodel", "chat-files", WID);
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    f.deps.adapter.send = async (id, text) => {
      f.sends.push([id, text]);
      return { bytes: 1 };
    };
    expect(await sessions.send(WID, "x", { project: "p1", ids: [one.id] })).toEqual({ ok: true });
  });

  test("send_attachments_sleeping_worker: the files go with the first turn of the new session, empty text too", async () => {
    const f = fake({ chatFiles: store });
    const continued: ContinueSessionInput[] = [];
    f.add({
      id: sessionId(1),
      name: NAME,
      cwd: work,
      status: { state: "exited", exitCode: 0 },
      agent: { engine: "claude", session: "11111111-1111-4111-8111-111111111111" },
      worker: WORKER,
    });
    f.deps.continueSession = async (input) => {
      continued.push(input);
      return { id: sessionId(2), name: NAME };
    };
    const sessions = workerSessions(f.deps);
    const one = await upload(sessions, "notes.txt");
    expect(await sessions.send(WID, "", { project: "p1", ids: [one.id] })).toEqual({ ok: true });
    // No path in the words: the new session's holder gives the files to the engine as it does with any message.
    expect(continued[0]?.text).toBe("");
    expect(continued[0]?.shown).toBeUndefined();
    expect(continued[0]?.files).toMatchObject([
      { id: one.id, name: "notes.txt", path: `${WID}/${one.id}/notes.txt` },
    ]);
  });

  test("attachments_refused_when_record_or_live_holder_lacks_support", async () => {
    // an engine that takes no files: the upload is refused and the send too
    const { sessions } = live("gemini");
    const refused = await sessions.attach("p1").upload(WID, "a.png", bytes(PNG), {});
    expect(refused).toMatchObject({ ok: false, code: "unsupported" });
    expect(await sessions.send(WID, "x", { project: "p1", ids: ["a".repeat(32)] })).toMatchObject({
      ok: false,
    });
    // no store on this node
    const bare = fake();
    bare.add({
      id: sessionId(1),
      name: NAME,
      cwd: work,
      agent: { engine: "claude" },
      worker: WORKER,
    });
    expect(
      await workerSessions(bare.deps).attach("p1").upload(WID, "a.png", bytes(PNG), {}),
    ).toMatchObject({ ok: false, code: "unsupported" });
    // a session the record says is driven in a terminal reads no attached file, whatever its engine
    const terminal = fake({ chatFiles: store });
    terminal.add({
      id: sessionId(1),
      name: NAME,
      cwd: work,
      mode: "pty",
      agent: { engine: "claude" },
      worker: WORKER,
    });
    expect(
      await workerSessions(terminal.deps).attach("p1").upload(WID, "a.png", bytes(PNG), {}),
    ).toMatchObject({ ok: false });
    expect((await workerSessions(terminal.deps).list())[0]?.attachments).toBeUndefined();
    // and a send that names files to it goes nowhere: nothing is copied, nothing is marked sent
    const refusedSend = await workerSessions(terminal.deps).send(WID, "x", {
      project: "p1",
      ids: ["a".repeat(32)],
    });
    expect(refusedSend.ok).toBe(false);
    expect(terminal.sends.length).toBe(0);
    // the view says what the chat may offer
    const views = await live().sessions.list();
    expect(views[0]?.attachments).toBe(true);
    // claude, codex and opencode take files; any other engine does not
    for (const engine of ["codex", "opencode"]) {
      expect((await live(engine).sessions.list())[0]?.attachments).toBe(true);
    }
    expect((await live("gemini").sessions.list())[0]?.attachments).toBeUndefined();
  });

  test("manager_attachments_per_conversation_folder_naming", async () => {
    // a name no folder can escape by: the owner's folder is its id
    const { sessions } = live();
    const refused = await sessions.attach("p1").upload("w00000009", "a.png", bytes(PNG), {});
    expect(refused).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("the files of a removed session", () => {
  test("forget_session_files_removes_originals_and_copies_of_kx_sessions_only", async () => {
    const base = mkdtempSync(join(tmpdir(), "kodel-forget-"));
    const work = mkdtempSync(join(tmpdir(), "kodel-forget-work-"));
    try {
      const store = new ChatFileStore({ root: join(base, "chat-files") });
      const mine: ChatFileOwner = { kind: "worker", project: "p", wid: "w00000007" };
      const made = await store.upload(
        mine,
        "a.txt",
        (async function* () {
          yield Buffer.from("x");
        })(),
      );
      const [found] = await store.resolve(mine, [made.id]);
      if (found === undefined) throw new Error("no file");
      await copyForAgent(work, mine, found);
      expect(existsSync(join(work, ".kodel", "chat-files", "w00000007"))).toBe(true);
      await forgetSessionFiles(base, { name: "km-w00000007", cwd: work }, []);
      expect(existsSync(join(base, "chat-files", "p", "w00000007"))).toBe(true);
      // another record still carries the name: the conversation goes on, and its files stay
      await forgetSessionFiles(base, { name: "kx-w00000007", cwd: work }, [
        { name: "kx-w00000007" },
      ]);
      expect(existsSync(join(base, "chat-files", "p", "w00000007"))).toBe(true);
      expect(existsSync(join(work, ".kodel", "chat-files", "w00000007"))).toBe(true);
      await forgetSessionFiles(base, { name: "kx-w00000007", cwd: work }, [
        { name: "kx-w00000008" },
      ]);
      expect(existsSync(join(base, "chat-files", "p", "w00000007"))).toBe(false);
      expect(existsSync(join(work, ".kodel", "chat-files", "w00000007"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});
