import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_FILE_PENDING_TTL_MS, CHAT_FILE_SENT_TTL_MS } from "@kodel-ai/pipeline-core";
import {
  ChatFileError,
  type ChatFileOwner,
  ChatFileStore,
  copyForAgent,
  removeCopies,
  removeOwnerCopies,
  sweepCopies,
} from "../src/chat-files";
import { GitSnapshotter } from "../src/git";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const owner: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-1" };

async function* chunks(...parts: Buffer[]) {
  for (const part of parts) yield part;
}

let dir: string;
let clock = 1_000_000;
let store: ChatFileStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-chat-files-"));
  clock = 1_000_000;
  store = new ChatFileStore({ root: join(dir, "state"), now: () => clock });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const code = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return error instanceof ChatFileError ? error.code : "other";
  }
  return "none";
};

describe("upload", () => {
  test("upload_confines_name_and_sniffs_type", async () => {
    const png = await store.upload(owner, "notes.txt", chunks(PNG));
    expect(png.kind).toBe("image");
    expect(png.mime).toBe("image/png");
    const html = await store.upload(owner, "a.png", chunks(Buffer.from("<html></html>")));
    expect(html.kind).toBe("file");
    for (const bad of ["../../etc/passwd", "a/b\\c.txt", "%2e%2e%2fx.txt", "x\0y.txt"]) {
      const made = await store.upload(owner, bad, chunks(Buffer.from("x")));
      expect(made.name.includes("/")).toBe(false);
      expect(made.name.includes("..")).toBe(false);
      expect(made.name.includes("\\")).toBe(false);
    }
    expect(await code(store.upload(owner, "..", chunks(Buffer.from("x"))))).toBe("bad_name");
    expect((await store.upload(owner, ".git", chunks(Buffer.from("x")))).name).toBe("_git");
  });

  test("upload_over_limit_and_abort_leave_nothing", async () => {
    const big = Buffer.alloc(1024 * 1024);
    const body = async function* () {
      for (let i = 0; i < 21; i++) yield big;
    };
    expect(await code(store.upload(owner, "big.bin", body()))).toBe("too_large");
    expect(await code(store.upload(owner, "big.bin", chunks(big), { declared: 25_000_000 }))).toBe(
      "too_large",
    );
    const ctl = new AbortController();
    const slow = async function* () {
      yield big;
      ctl.abort();
      yield big;
    };
    expect(await code(store.upload(owner, "x.bin", slow(), { signal: ctl.signal }))).toBe(
      "aborted",
    );
    const broken = async function* () {
      yield big;
      throw new Error("connection reset");
    };
    expect(await code(store.upload(owner, "y.bin", broken()))).toBe("other");
    const folder = join(dir, "state", "p1", "kw-1");
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("pending", () => {
  test("pending_uploads_quota_expiry_persist_and_ownership", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      ids.push((await store.upload(owner, `f${i}.txt`, chunks(Buffer.from("x")))).id);
    }
    expect(await code(store.upload(owner, "more.txt", chunks(Buffer.from("x"))))).toBe("too_many");
    expect(await code(store.resolve(owner, ids.slice(0, 6)))).toBe("too_many");
    expect(await code(store.resolve(owner, [ids[0] as string, ids[0] as string]))).toBe(
      "not_found",
    );
    const other: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-2" };
    expect(await code(store.resolve(other, [ids[0] as string]))).toBe("not_found");
    expect(await code(store.resolve(owner, ["../../x"]))).toBe("not_found");
    // a new store over the same folder: the files survive a restart of the node
    const again = new ChatFileStore({ root: join(dir, "state"), now: () => clock });
    expect((await again.list(owner)).length).toBe(10);
    expect(await store.remove(owner, ids[0] as string)).toBe(true);
    expect(await store.remove(owner, ids[0] as string)).toBe(false);
    expect((await again.list(owner)).length).toBe(9);
    clock += CHAT_FILE_PENDING_TTL_MS + 1;
    expect((await again.list(owner)).length).toBe(0);
  });

  test("pending_files_of_all_senders_are_bounded_together", async () => {
    const half = Buffer.alloc(20 * 1024 * 1024);
    await store.upload(owner, "a.bin", chunks(half));
    await store.upload(owner, "b.bin", chunks(half));
    expect(await code(store.upload(owner, "c.bin", chunks(half), { declared: half.length }))).toBe(
      "too_large",
    );
  });

  test("sent_originals_go_after_a_week_and_orphans_at_sweep", async () => {
    const made = await store.upload(owner, "a.txt", chunks(Buffer.from("x")));
    await store.markSent(owner, [made.id]);
    expect((await store.list(owner)).length).toBe(0);
    const folder = join(dir, "state", "p1", "kw-1");
    expect(existsSync(join(folder, `${made.id}.bin`))).toBe(true);
    clock += CHAT_FILE_SENT_TTL_MS + 1;
    await store.sweep();
    expect(existsSync(join(folder, `${made.id}.bin`))).toBe(false);
    await store.upload(owner, "b.txt", chunks(Buffer.from("x")));
    await store.sweep(() => false);
    expect(existsSync(folder)).toBe(false);
  });
});

describe("the files of a chat, shown or saved", () => {
  test("sent_picture_is_shown_while_kept: an image of its owner, waiting or sent, until its time", async () => {
    const made = await store.upload(owner, "shot.png", chunks(PNG));
    const picture = { mime: "image/png", name: "shot.png", bytes: PNG };
    expect(await store.content(owner, made.id)).toEqual(picture);
    await store.markSent(owner, [made.id]);
    expect(await store.content(owner, made.id)).toEqual(picture);
    // another owner, an id that is no id: none
    const other: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-2" };
    expect(await store.content(other, made.id)).toBeUndefined();
    expect(await store.content(owner, "../../x")).toBeUndefined();
    // a picture swapped for something else under its record is not served
    writeFileSync(join(dir, "state", "p1", "kw-1", `${made.id}.bin`), "<html></html>");
    expect(await store.content(owner, made.id)).toBeUndefined();
    writeFileSync(join(dir, "state", "p1", "kw-1", `${made.id}.bin`), PNG);
    // past its week: none, before the sweep takes it
    clock += CHAT_FILE_SENT_TTL_MS + 1;
    expect(await store.content(owner, made.id)).toBeUndefined();
  });

  test("emjt_sent_file_is_saved_as_bytes: any other file only as octet-stream, never as its own type", async () => {
    const page = Buffer.from("<html><script>alert(1)</script></html>");
    const made = await store.upload(owner, "page.html", chunks(page));
    expect(await store.content(owner, made.id)).toEqual({
      mime: "application/octet-stream",
      name: "page.html",
      bytes: page,
    });
    // a file named as a picture whose bytes are not one is a file, served as bytes too
    const text = await store.upload(owner, "a.png", chunks(Buffer.from("hello")));
    expect((await store.content(owner, text.id))?.mime).toBe("application/octet-stream");
  });
});

describe("the first message of a session not started yet", () => {
  const draft: ChatFileOwner = { kind: "draft", draft: "d".repeat(32) };
  test("emjt_draft_files_are_shared_with_the_session_they_start", async () => {
    const made = await store.upload(draft, "shot.png", chunks(PNG));
    expect((await store.list(draft)).map((f) => f.id)).toEqual([made.id]);
    // the holder reads the draft's original; the session's own is the same file under its name
    const pending = await store.resolve(draft, [made.id]);
    expect(pending[0]?.source).toBe(
      join(dir, "state", ".drafts", "d".repeat(32), `${made.id}.bin`),
    );
    await store.markSent(draft, [made.id]);
    const session: ChatFileOwner = { kind: "manager", conversation: "a_0000000001_0000" };
    await store.share(draft, session, [made.id]);
    expect((await store.content(session, made.id))?.bytes).toEqual(PNG);
    expect(existsSync(pending[0]?.source ?? "")).toBe(true);
    // an id the draft does not hold is refused before anything is made
    expect(await code(store.share(draft, session, ["e".repeat(32)]))).toBe("not_found");
  });

  test("emjt_draft_is_a_hex_id_and_goes_with_the_sweep", async () => {
    expect(await code(store.upload({ kind: "draft", draft: "../x" }, "a.txt", chunks(PNG)))).toBe(
      "not_found",
    );
    const waiting = await store.upload(draft, "a.txt", chunks(Buffer.from("hi")));
    // a folder of drafts is never taken for a project's: a sweep that knows no session keeps it
    await store.sweep(() => false);
    expect((await store.list(draft)).map((f) => f.id)).toEqual([waiting.id]);
    clock += CHAT_FILE_PENDING_TTL_MS + 1;
    await store.sweep(() => false);
    expect(existsSync(join(dir, "state", ".drafts", "d".repeat(32)))).toBe(false);
    // a sent one goes an hour after it was sent, not a week: the session keeps its own link
    const sent = await store.upload(draft, "b.png", chunks(PNG));
    await store.markSent(draft, [sent.id]);
    const session: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-9" };
    await store.share(draft, session, [sent.id]);
    clock += CHAT_FILE_PENDING_TTL_MS + 1;
    await store.sweep();
    expect(existsSync(join(dir, "state", ".drafts", "d".repeat(32)))).toBe(false);
    expect((await store.content(session, sent.id))?.bytes).toEqual(PNG);
  });
});

describe("what goes with a session or a project", () => {
  test("session_removal_deletes_attachments", async () => {
    const other: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-2" };
    await store.upload(owner, "a.txt", chunks(Buffer.from("x")));
    await store.upload(other, "b.txt", chunks(Buffer.from("y")));
    await store.removeOwner(owner);
    expect(existsSync(join(dir, "state", "p1", "kw-1"))).toBe(false);
    expect((await store.list(other)).length).toBe(1);
    await store.removeProject("p1");
    expect(existsSync(join(dir, "state", "p1"))).toBe(false);
  });

  test("session_removal_without_its_project_takes_every_folder_of_that_session", async () => {
    const elsewhere: ChatFileOwner = { kind: "worker", project: "p2", wid: "kw-1" };
    const keep: ChatFileOwner = { kind: "worker", project: "p1", wid: "kw-9" };
    await store.upload(owner, "a.txt", chunks(Buffer.from("x")));
    await store.upload(elsewhere, "a.txt", chunks(Buffer.from("x")));
    await store.upload(keep, "k.txt", chunks(Buffer.from("x")));
    await store.removeSession("kw-1");
    expect(existsSync(join(dir, "state", "p1", "kw-1"))).toBe(false);
    expect(existsSync(join(dir, "state", "p2", "kw-1"))).toBe(false);
    expect((await store.list(keep)).length).toBe(1);
  });

  test("a_list_during_an_upload_never_drops_the_file", async () => {
    const wait: { release?: () => void } = {};
    const gate = new Promise<void>((resolve) => {
      wait.release = resolve;
    });
    async function* slow() {
      yield Buffer.from("abc");
      await gate;
    }
    const uploading = store.upload(owner, "a.txt", slow());
    // Listing while the body is still coming sees nothing and breaks nothing.
    expect(await store.list(owner)).toEqual([]);
    wait.release?.();
    const made = await uploading;
    await store.list(owner);
    expect((await store.resolve(owner, [made.id])).length).toBe(1);
  });

  test("a_file_with_no_record_is_removed_after_a_minute", async () => {
    const folder = join(dir, "state", "p1", "kw-1");
    mkdirSync(folder, { recursive: true });
    const orphan = join(folder, `${"b".repeat(32)}.bin`);
    writeFileSync(orphan, "x");
    await store.list(owner);
    expect(existsSync(orphan)).toBe(true);
    // The store's clock is a fake one: the file's own time is set against it.
    const old = new Date(clock - 10 * 60 * 1000);
    utimesSync(orphan, old, old);
    await store.list(owner);
    expect(existsSync(orphan)).toBe(false);
  });
});

describe("the copy and git", () => {
  test("agent_copy_is_not_a_change_of_the_project", async () => {
    const work = join(dir, "repo");
    mkdirSync(work);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(work, "a.txt"), "a\n");
    const snapshotter = new GitSnapshotter(work);
    const before = await snapshotter.snapshot();
    const made = await store.upload(owner, "photo.png", chunks(PNG));
    const [found] = await store.resolve(owner, [made.id]);
    if (found === undefined) throw new Error("no file");
    await copyForAgent(work, owner, found);
    expect(git("status", "--porcelain")).toBe("?? a.txt\n");
    expect(await snapshotter.snapshot()).toBe(before);
    expect(await snapshotter.changesSince(before)).toEqual({});
  });
});

describe("the copy in the agent's folder", () => {
  const prepare = async () => {
    const workdir = join(dir, "work");
    mkdirSync(workdir);
    const made = await store.upload(owner, "image.png", chunks(PNG));
    const [file] = await store.resolve(owner, [made.id]);
    return { workdir, file: file as NonNullable<typeof file>, made };
  };

  test("agent_copy_is_made_below_its_own_ignore_file", async () => {
    const { workdir, file, made } = await prepare();
    const relative = await copyForAgent(workdir, owner, file);
    expect(relative).toBe(`kw-1/${made.id}/image.png`);
    const copy = join(workdir, ".kodel", "chat-files", relative);
    expect(readFileSync(copy).equals(PNG)).toBe(true);
    expect(readFileSync(join(workdir, ".kodel", "chat-files", ".gitignore"), "utf8")).toBe("*\n");
    // the same name in another message does not collide: its own folder
    const second = await store.upload(owner, "image.png", chunks(PNG));
    const [again] = await store.resolve(owner, [second.id]);
    const next = await copyForAgent(workdir, owner, again as NonNullable<typeof again>);
    expect(next).not.toBe(relative);
    await removeCopies(workdir, owner, [{ id: made.id, name: "image.png" }]);
    expect(existsSync(copy)).toBe(false);
  });

  test("agent_area_links_and_swaps_never_followed", async () => {
    const { workdir, file } = await prepare();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    // a link where the folder of copies goes
    mkdirSync(join(workdir, ".kodel"));
    symlinkSync(outside, join(workdir, ".kodel", "chat-files"));
    expect(await code(copyForAgent(workdir, owner, file))).toBe("unsupported");
    expect(readdirSync(outside)).toEqual([]);
    rmSync(join(workdir, ".kodel"), { recursive: true });
    // the folder of the file swapped for a link after the folders were made
    const swapped = await code(
      copyForAgent(workdir, owner, file, {
        afterFolders: (folder) => {
          rmSync(folder, { recursive: true });
          symlinkSync(outside, folder);
        },
      }),
    );
    expect(swapped).toBe("unsupported");
    expect(readdirSync(outside)).toEqual([]);
    // a name that is a link already: not followed, not overwritten
    rmSync(join(workdir, ".kodel"), { recursive: true });
    const secret = join(outside, "secret");
    writeFileSync(secret, "keep");
    const hostile = await code(
      copyForAgent(workdir, owner, file, {
        afterFolders: (folder) => symlinkSync(secret, join(folder, "image.png")),
      }),
    );
    expect(hostile).not.toBe("none");
    expect(readFileSync(secret, "utf8")).toBe("keep");
    // a hard link to the original: refused
    rmSync(join(workdir, ".kodel"), { recursive: true });
    const hard = await code(
      copyForAgent(workdir, owner, file, {
        afterFolders: (folder) => linkSync(secret, join(folder, "image.png")),
      }),
    );
    expect(hard).not.toBe("none");
    expect(readFileSync(secret, "utf8")).toBe("keep");
  });

  test("removal_of_copies_never_leaves_the_agents_folder", async () => {
    const { workdir, file, made } = await prepare();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "image.png"), "keep");
    mkdirSync(join(outside, "tree"));
    writeFileSync(join(outside, "tree", "f"), "keep");
    await copyForAgent(workdir, owner, file);
    const folder = join(workdir, ".kodel", "chat-files", "kw-1", made.id);
    // the folder of the copy swapped for a link to a folder that holds a file of the same name
    rmSync(folder, { recursive: true });
    symlinkSync(outside, folder);
    await removeCopies(workdir, owner, [{ id: made.id, name: "image.png" }]);
    expect(readFileSync(join(outside, "image.png"), "utf8")).toBe("keep");
    // the folder of the whole owner swapped for a link
    const ownerFolder = join(workdir, ".kodel", "chat-files", "kw-1");
    rmSync(ownerFolder, { recursive: true });
    symlinkSync(outside, ownerFolder);
    await removeOwnerCopies(workdir, owner);
    expect(readFileSync(join(outside, "tree", "f"), "utf8")).toBe("keep");
  });

  test("old_copies_are_swept_and_links_are_not_followed", async () => {
    const { workdir, file, made } = await prepare();
    await copyForAgent(workdir, owner, file);
    const folder = join(workdir, ".kodel", "chat-files", "kw-1", made.id);
    await sweepCopies(workdir, Date.now());
    expect(existsSync(folder)).toBe(true);
    await sweepCopies(workdir, Date.now() + CHAT_FILE_SENT_TTL_MS + 60_000);
    expect(existsSync(folder)).toBe(false);
    // a link in the place of a folder of copies is not followed
    const outside = join(dir, "outside2");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    const id = "c".repeat(32);
    symlinkSync(outside, join(workdir, ".kodel", "chat-files", "kw-1", id));
    await sweepCopies(workdir, Date.now() + CHAT_FILE_SENT_TTL_MS + 60_000);
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("x");
  });

  test("removal_leaves_links_and_other_files_alone", async () => {
    const { workdir, file, made } = await prepare();
    await copyForAgent(workdir, owner, file);
    const folder = join(workdir, ".kodel", "chat-files", "kw-1", made.id);
    rmSync(join(folder, "image.png"));
    const outside = join(dir, "victim");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(folder, "image.png"));
    await removeCopies(workdir, owner, [{ id: made.id, name: "image.png" }]);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    // an owner's folder replaced by a link: nothing below the link is touched
    const target = join(dir, "target");
    mkdirSync(join(target, made.id), { recursive: true });
    writeFileSync(join(target, made.id, "image.png"), "keep");
    rmSync(join(workdir, ".kodel", "chat-files", "kw-1"), { recursive: true });
    symlinkSync(target, join(workdir, ".kodel", "chat-files", "kw-1"));
    await removeCopies(workdir, owner, [{ id: made.id, name: "image.png" }]);
    expect(readFileSync(join(target, made.id, "image.png"), "utf8")).toBe("keep");
  });
});
