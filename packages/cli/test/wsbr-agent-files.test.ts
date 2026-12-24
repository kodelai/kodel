/**
 * The files a plugin's tool shows the person in a session with no run (`files.shared`): kept by the node's store under
 * the session, served by the chat of that session as the person's are, and gone with the session.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatFileStore } from "@kodel-ai/local";
import { chatReduce, EMPTY_CHAT } from "../../ui/src/chat-model";
import { chatAttach } from "../src/chat-files-send";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let dir: string;
let store: ChatFileStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-agent-files-"));
  store = new ChatFileStore({ root: join(dir, "chat-files") });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const chat = (wid: string) =>
  chatAttach(
    () => store,
    async (id) =>
      id === wid
        ? { ok: true, owner: { kind: "worker", project: "p1", wid } }
        : { ok: false, code: "not_found", reason: "there is no such session" },
  );

describe("files an agent's tools show the person", () => {
  test("wsbr_a_shown_file_is_served_by_its_sessions_chat_only", async () => {
    const shot = await store.keep({ kind: "agent", wid: "w1" }, "page.png", PNG);
    const log = await store.keep(
      { kind: "agent", wid: "w1" },
      "console.txt",
      Buffer.from("[LOG] hi"),
    );
    expect(shot).toMatchObject({ kind: "image", mime: "image/png" });
    expect(shot.sent_at).toBeDefined();
    // Kept as sent: never one of the files that wait for the person's next message.
    expect(await store.list({ kind: "agent", wid: "w1" })).toEqual([]);
    const picture = await chat("w1").content("w1", shot.id);
    expect(picture).toMatchObject({ ok: true, mime: "image/png" });
    // Anything but a picture is served as bytes to save, never as a page.
    expect(await chat("w1").content("w1", log.id)).toMatchObject({
      ok: true,
      mime: "application/octet-stream",
      name: "console.txt",
    });
    // Another session's chat does not serve it.
    expect((await chat("w2").content("w2", shot.id)).ok).toBe(false);
    // The session goes, and its files with it.
    await store.removeSession("w1");
    expect(existsSync(join(dir, "chat-files", ".agents", "w1"))).toBe(false);
  });

  test("wsbr_a_sweep_keeps_the_shown_files_of_a_live_session_only", async () => {
    await store.keep({ kind: "agent", wid: "w1" }, "a.png", PNG);
    await store.keep({ kind: "agent", wid: "w2" }, "b.png", PNG);
    await store.sweep((owner) => owner.kind === "agent" && owner.wid === "w1");
    expect(existsSync(join(dir, "chat-files", ".agents", "w1"))).toBe(true);
    expect(existsSync(join(dir, "chat-files", ".agents", "w2"))).toBe(false);
  });

  test("wsbr_the_chat_shows_a_shown_file_on_the_agents_side", () => {
    const file = {
      id: "0123456789abcdef0123456789abcdef",
      name: "page.png",
      mime: "image/png",
      kind: "image" as const,
    };
    const state = chatReduce(EMPTY_CHAT, {
      v: 2,
      id: "00000000-0000-7000-8000-000000000000",
      seq: 1,
      ts: 1,
      type: "files.shared",
      turn: 1,
      from: "browser",
      files: [file],
    });
    expect(state.lines.at(-1)).toMatchObject({
      kind: "shared",
      text: "From browser",
      files: [file],
    });
  });
});
