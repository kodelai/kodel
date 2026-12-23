import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexInput } from "../src/codex-worker";
import { readEngineFile } from "../src/engine-files";
import { opencodeFiles } from "../src/opencode-worker";

/** A PNG header of the given sides (what the node reads of a picture; the rest is not needed). */
const pngOf = (width: number, height: number) => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-engine-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (name: string, bytes: Buffer | string): string => {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
};
const file = (name: string, source: string, kind: "image" | "file" = "file") => ({
  name,
  kind,
  mime: kind === "image" ? "image/png" : "application/octet-stream",
  source,
  copy: `/w/.kodel/chat-files/x/${name}`,
});

describe("what an engine is given of a person's files", () => {
  test("send_attachments_engine_files_read_the_original_by_its_bytes", async () => {
    const png = pngOf(64, 48);
    expect(await readEngineFile(file("a.png", put("a.bin", png), "image"))).toEqual({
      kind: "image",
      mime: "image/png",
      bytes: png,
    });
    // what a file is comes from its bytes: a PNG under another name is no text, text named .png is no image
    expect((await readEngineFile(file("notes.txt", put("b.bin", png)))).kind).toBe("path");
    expect((await readEngineFile(file("x.png", put("c.bin", "hello"), "image"))).kind).toBe("path");
    expect(await readEngineFile(file("notes.txt", put("d.bin", "hello\n")))).toEqual({
      kind: "text",
      text: "hello\n",
    });
    expect((await readEngineFile(file("s.pdf", put("e.bin", "%PDF-1.4\n")))).kind).toBe("pdf");
    // blank text, NUL, invalid UTF-8, a missing original and a link are paths
    expect((await readEngineFile(file("blank.txt", put("f.bin", " \n")))).kind).toBe("path");
    expect(await readEngineFile(file("z.bin", put("g.bin", Buffer.from([0x61, 0, 0x62]))))).toEqual(
      {
        kind: "path",
      },
    );
    expect(
      (await readEngineFile(file("u.txt", put("h.bin", Buffer.from([0xff, 0xfe]))))).kind,
    ).toBe("path");
    expect((await readEngineFile(file("gone.txt", join(dir, "none.bin")))).kind).toBe("path");
    const link = join(dir, "link.bin");
    symlinkSync(put("i.bin", "secret"), link);
    expect((await readEngineFile(file("l.txt", link))).kind).toBe("path");
  });

  test("send_attachments_codex_input: an image as an image item, text in the words, a PDF as a path", async () => {
    const png = pngOf(64, 48);
    const input = await codexInput("look", [
      file("a.png", put("a.bin", png), "image"),
      file("notes.txt", put("b.bin", "word ``` HERON\n")),
      file("s.pdf", put("c.bin", "%PDF-1.4\n")),
    ]);
    expect(input).toEqual([
      {
        type: "text",
        text:
          "look\n\nAttached: a.png\n\nAttached: notes.txt\n\n````\nword ``` HERON\n````" +
          "\n\nAttached: s.pdf (file: /w/.kodel/chat-files/x/s.pdf)",
        text_elements: [],
      },
      { type: "image", url: `data:image/png;base64,${png.toString("base64")}` },
    ]);
    // no files: the words alone, as before
    expect(await codexInput("hi")).toEqual([{ type: "text", text: "hi", text_elements: [] }]);
    // files alone: no empty words
    const alone = await codexInput("", [file("a.png", put("d.bin", png), "image")]);
    expect(alone.map((item) => item.type)).toEqual(["text", "image"]);
  });

  test("send_attachments_opencode_files: images, PDFs and text as data URIs, other files as paths", async () => {
    const png = pngOf(64, 48);
    const given = await opencodeFiles("look", [
      file("a.png", put("a.bin", png), "image"),
      file("notes.txt", put("b.bin", "HERON\n")),
      file("s.pdf", put("c.bin", "%PDF-1.4\n")),
      file("blob.bin", put("d.bin", Buffer.from([0, 1, 2]))),
    ]);
    expect(given.files).toEqual([
      { uri: `data:image/png;base64,${png.toString("base64")}`, mime: "image/png", name: "a.png" },
      {
        uri: `data:text/plain;base64,${Buffer.from("HERON\n").toString("base64")}`,
        mime: "text/plain",
        name: "notes.txt",
      },
      {
        uri: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n").toString("base64")}`,
        mime: "application/pdf",
        name: "s.pdf",
      },
    ]);
    expect(given.text).toBe(
      "look\n\nAttached: a.png\n\nAttached: notes.txt\n\nAttached: s.pdf\n\nAttached: blob.bin (file: /w/.kodel/chat-files/x/blob.bin)",
    );
  });
});
