import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { chatReduce, EMPTY_CHAT, wordsOf } from "@kodel-ai/ui/chat-model";
import {
  attachAvailable,
  type Chip,
  canSend,
  chipsAdd,
  chipsFromWaiting,
  chipsRemove,
  chipsUpdate,
  chipsUploaded,
  collectFiles,
  fitLimits,
  fitPlan,
  readyIds,
  sendBlocked,
  TEXT_VIEW_MAX_BYTES,
  textOfFile,
} from "../../ui/src/attachments-model";

const png = (name?: string, size = 1000) => ({
  ...(name === undefined ? {} : { name }),
  size,
  mime: "image/png",
});
const ready = (chips: Chip[]) => chips.map((c) => ({ ...c, state: "ready" as const, id: c.key }));

describe("the chips of a message", () => {
  test("attachments_model_limits_and_remove", () => {
    let chips: Chip[] = [];
    for (let i = 0; i < 5; i++)
      chips = chipsAdd(chips, [{ name: `f${i}.txt`, size: 5, mime: "text/plain" }]).chips;
    expect(chips.length).toBe(5);
    const sixth = chipsAdd(chips, [{ name: "six.txt", size: 5, mime: "text/plain" }]);
    expect(sixth.chips.length).toBe(5);
    expect(sixth.refused[0]).toContain("at most 5");
    const big = chipsAdd(
      [],
      [{ name: "big.bin", size: 21 * 1024 * 1024, mime: "application/zip" }],
    );
    expect(big.chips).toEqual([]);
    expect(big.refused[0]).toContain("20 MB");
    // a large picture is shrunk first, so it is not refused for its size
    expect(chipsAdd([], [png("big.png", 30 * 1024 * 1024)]).chips.length).toBe(1);
    expect(chipsAdd([], [png("huge.png", 60 * 1024 * 1024)]).chips.length).toBe(0);
    expect(chipsAdd([], [{ name: "d", size: 0, mime: "", directory: true }]).refused[0]).toContain(
      "folder",
    );
    const removed = chipsRemove(chips, (chips[0] as Chip).key);
    expect(removed.length).toBe(4);
    // ten wait on the node already: no more
    expect(chipsAdd([], [png("a.png")], 10).chips.length).toBe(0);
    // files alone make a message; nothing at all does not
    expect(canSend("", ready(chips))).toBe(true);
    expect(canSend("  ", [])).toBe(false);
  });

  test("pasted_image_names_are_unique", () => {
    let chips: Chip[] = [];
    for (let i = 0; i < 3; i++) chips = chipsAdd(chips, [png()]).chips;
    expect(chips.map((c) => c.name)).toEqual(["image.png", "image-2.png", "image-3.png"]);
    chips = chipsAdd(chips, [{ size: 5, mime: "image/jpeg" }]).chips;
    expect(chips[3]?.name).toBe("image.jpg");
    const photos = chipsAdd([], [png("photo.png"), png("photo.png")]).chips;
    expect(photos.map((c) => c.name)).toEqual(["photo.png", "photo-2.png"]);
    // a number is not reused while its chip stands, and a name freed by the cross is free again
    const key = (chips[1] as Chip).key;
    chips = chipsRemove(chips, key);
    expect(chipsAdd(chips, [png()]).chips.at(-1)?.name).toBe("image-2.png");
  });

  test("chip_states_block_send_until_ready_and_cancel", () => {
    let chips = chipsAdd([], [png("a.png"), { name: "b.txt", size: 3, mime: "text/plain" }]).chips;
    expect(chips.map((c) => c.state)).toEqual(["preparing", "uploading"]);
    expect(sendBlocked(chips)).toContain("Wait");
    expect(canSend("hello", chips)).toBe(false);
    const [a, b] = chips as [Chip, Chip];
    chips = chipsUpdate(chips, a.key, { state: "uploading", progress: 0.4 });
    expect(chips[0]?.progress).toBe(0.4);
    chips = chipsUpdate(chips, a.key, { state: "ready", id: "x".repeat(32) });
    expect(sendBlocked(chips)).toContain("Wait");
    chips = chipsUpdate(chips, b.key, { state: "error", error: "too large" });
    expect(sendBlocked(chips)).toContain("Retry");
    // cancel in each state takes the chip away and unblocks
    chips = chipsRemove(chips, b.key);
    expect(sendBlocked(chips)).toBeUndefined();
    expect(readyIds(chips)).toEqual(["x".repeat(32)]);
    expect(canSend("", chips)).toBe(true);
  });

  test("cancel_race_leaves_no_pending", () => {
    const [chip] = chipsAdd([], [png("a.png")]).chips as [Chip];
    const att = {
      id: "a".repeat(32),
      name: "a.png",
      size: 5,
      mime: "image/png",
      kind: "image" as const,
    };
    // the cross was pressed as the upload ended: the file the node holds is told to go
    const gone = chipsUploaded([], chip.key, att);
    expect(gone.chips).toEqual([]);
    expect(gone.orphan).toBe(att.id);
    const kept = chipsUploaded([chip], chip.key, att);
    expect(kept.orphan).toBeUndefined();
    expect(kept.chips[0]?.state).toBe("ready");
  });

  test("chips_restore_from_pending_list", () => {
    const chips = chipsFromWaiting([
      { id: "b".repeat(32), name: "a.png", size: 5, mime: "image/png", kind: "image" },
    ]);
    expect(chips[0]).toMatchObject({ state: "ready", id: "b".repeat(32), restored: true });
    expect(chips[0]?.preview).toBeUndefined();
    expect(sendBlocked(chips)).toBeUndefined();
  });
});

describe("what a paste or a drop holds", () => {
  const file = (name: string) => new File(["x"], name, { type: "text/plain" });
  test("attachments_collect_from_paste_drop_input", () => {
    const a = file("a.txt");
    const b = file("b.txt");
    const items = [
      { kind: "file", type: "text/plain", getAsFile: () => a },
      { kind: "string", type: "text/plain", getAsFile: () => null },
      {
        kind: "file",
        type: "",
        getAsFile: () => b,
        webkitGetAsEntry: () => ({ isDirectory: true }),
      },
    ];
    const found = collectFiles({ items });
    expect(found.files.map((f) => f.file.name)).toEqual(["a.txt"]);
    expect(found.folders).toBe(1);
    // a transfer with no items (an input, a plain drop) is read by its files
    expect(collectFiles({ files: [a, b] }).files.length).toBe(2);
    expect(collectFiles(null).files).toEqual([]);
  });

  test("attach_button_only_for_worker_and_manager", () => {
    const yes = { attachments: true };
    expect(attachAvailable({ session: yes, wired: true, transport: true })).toBe(true);
    expect(attachAvailable({ session: yes, wired: false, transport: true })).toBe(false);
    expect(attachAvailable({ session: yes, wired: true, transport: false })).toBe(false);
    expect(attachAvailable({ session: {}, wired: true, transport: true })).toBe(false);
    expect(attachAvailable({ session: undefined, wired: true, transport: true })).toBe(false);
  });
});

describe("shrinking an image", () => {
  test("image_fit_plan_and_data_url_preview", () => {
    const within = { width: 1000, height: 800, bytes: 1_000_000, mime: "image/png" };
    expect(fitPlan(within)).toEqual({ keep: true });
    // too wide: scaled to 2048 on the longer side, the type kept (a PNG keeps its transparency)
    expect(fitPlan({ ...within, width: 4096, height: 2048 })).toEqual({
      keep: false,
      width: 2048,
      height: 1024,
      type: "image/png",
    });
    // small in pixels, large in bytes: encoded again at the same size
    const heavy = fitPlan({ ...within, bytes: 9_000_000, mime: "image/jpeg" });
    expect(heavy).toMatchObject({ keep: false, width: 1000, height: 800, type: "image/jpeg" });
    // an engine that takes less: the smaller of the two
    expect(
      fitPlan({ ...within, width: 3000, height: 1000 }, fitLimits({ maxSide: 1500 })),
    ).toMatchObject({
      keep: false,
      width: 1500,
    });
    expect(fitLimits({ maxSide: 4000, maxBytes: 99_000_000 })).toEqual({
      maxSide: 2048,
      maxBytes: 4 * 1024 * 1024,
    });
    // a GIF (maybe animated) is never touched
    expect(fitPlan({ width: 9000, height: 9000, bytes: 9_000_000, mime: "image/gif" })).toEqual({
      keep: true,
    });
  });
});

describe("the files of a message that was sent", () => {
  test("sent_files_shown_under_the_words: the line of names gives way to the files", () => {
    const files = [
      { id: "a".repeat(32), name: "shot.png", mime: "image/png", kind: "image" as const },
      { id: "b".repeat(32), name: "notes.txt", mime: "text/plain", kind: "file" as const },
    ];
    const said = (text: string, with_?: typeof files) =>
      chatReduce(EMPTY_CHAT, {
        v: 2,
        id: "11111111-1111-4111-8111-111111111111",
        seq: 1,
        ts: 1,
        type: "message.person",
        turn: 1,
        text,
        ...(with_ === undefined ? {} : { files: with_ }),
      } as SessionEvent).lines[0];
    expect(said("what is it?\nAttached: shot.png, notes.txt", files)).toMatchObject({
      kind: "person",
      text: "what is it?",
      files,
    });
    // files alone: no words left
    expect(said("Attached: shot.png, notes.txt", files)?.text).toBe("");
    // a feed from before the files were named keeps its line, as it was
    const old = said("what is it?\nAttached: shot.png");
    expect(old?.text).toBe("what is it?\nAttached: shot.png");
    expect(old && "files" in old ? old.files : undefined).toBeUndefined();
    expect(wordsOf("a person's own Attached: words", files)).toBe("a person's own Attached: words");
  });
});

describe("opening a file that was sent", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  test("emjt_sent_text_opens_as_text: UTF-8 with no NUL, up to the limit; anything else is saved", () => {
    expect(textOfFile(bytes("The secret word is PELICAN-7.\n"), "notes.txt")).toBe(
      "The secret word is PELICAN-7.\n",
    );
    expect(textOfFile(bytes("\uFEFFпривет"), "a.md")).toBe("привет");
    expect(textOfFile(bytes("%PDF-1.4\n\u0000binary"), "a.pdf")).toBeUndefined();
    expect(textOfFile(new Uint8Array([0xff, 0xfe, 0x41]), "a.txt")).toBeUndefined();
    expect(textOfFile(new Uint8Array(TEXT_VIEW_MAX_BYTES).fill(0x61), "a.log")).toBeDefined();
    expect(textOfFile(new Uint8Array(TEXT_VIEW_MAX_BYTES + 1).fill(0x61), "a.log")).toBeUndefined();
    // a PDF that is ASCII from end to end is saved, by its first bytes or by its name
    expect(textOfFile(bytes("%PDF-1.4\n1 0 obj\n%%EOF\n"), "code")).toBeUndefined();
    expect(textOfFile(bytes("plain words"), "Report.PDF")).toBeUndefined();
    expect(textOfFile(bytes("<svg/>"), "logo.svg")).toBeUndefined();
  });
});
