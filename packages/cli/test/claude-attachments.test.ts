import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeUserMessage, claudeUserMessageWithFiles } from "../src/claude-sdk";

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
const PNG = pngOf(64, 48);
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-claude-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const image = (name: string, source: string) => ({
  name,
  kind: "image" as const,
  mime: "image/png",
  source,
  copy: join(dir, "copy", name),
});

describe("claude takes a person's files", () => {
  test("claude_user_message_with_image_block", async () => {
    const original = join(dir, "o.bin");
    writeFileSync(original, PNG);
    const message = await claudeUserMessageWithFiles("what is this", "s1", [
      image("image.png", original),
      image("image-2.png", original),
      {
        name: "notes.txt",
        kind: "file",
        mime: "text/plain",
        source: original,
        copy: "/w/.kodel/chat-files/x/notes.txt",
      },
    ]);
    const content = (message.message as { content: Record<string, unknown>[] }).content;
    // two images as image blocks, then one text block with the words and the lines
    expect(content.map((c) => c.type)).toEqual(["image", "image", "text"]);
    expect((content[0] as { source: { data: string } }).source.data).toBe(PNG.toString("base64"));
    expect((content[2] as { text: string }).text).toBe(
      "what is this\n\nAttached: image.png\n\nAttached: image-2.png\n\nAttached: notes.txt (file: /w/.kodel/chat-files/x/notes.txt)",
    );
    // files alone: no empty text block
    const alone = await claudeUserMessageWithFiles("", "s1", [image("a.png", original)]);
    const parts = (alone.message as { content: Record<string, unknown>[] }).content;
    expect(parts.map((c) => c.type)).toEqual(["image", "text"]);
    expect((parts[1] as { text: string }).text).toBe("Attached: a.png");
    // a format claude does not take as an image goes as a path
    const gifLike = await claudeUserMessageWithFiles("", "s1", [
      { ...image("a.bmp", original), mime: "image/bmp" },
    ]);
    expect(JSON.stringify(gifLike)).toContain("file: ");
    expect(JSON.stringify(gifLike)).not.toContain('"type":"image"');
    // text only is as it was
    expect(claudeUserMessage("hi", "s1")).toMatchObject({ message: { content: "hi" } });
  });

  test("claude_reads_only_the_original_and_never_follows_a_link", async () => {
    const real = join(dir, "real.bin");
    writeFileSync(real, PNG);
    const link = join(dir, "link.bin");
    symlinkSync(real, link);
    const message = await claudeUserMessageWithFiles("", "s1", [image("a.png", link)]);
    // a link is not read: the file goes as a line, and no bytes of it reach the engine
    expect(JSON.stringify(message)).not.toContain(PNG.toString("base64"));
    expect(JSON.stringify(message)).toContain("Attached: a.png (file:");
  });

  test("claude_sends_an_image_over_its_limit_or_of_another_type_as_a_line", async () => {
    const big = join(dir, "big.bin");
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]));
    const notImage = join(dir, "text.bin");
    writeFileSync(notImage, "just text, not a png at all");
    const message = await claudeUserMessageWithFiles("", "s1", [
      image("big.png", big),
      image("fake.png", notImage),
    ]);
    const text = JSON.stringify(message);
    expect(text).not.toContain('"type":"image"');
    expect(text).toContain("Attached: big.png (file:");
    expect(text).toContain("Attached: fake.png (file:");
  });

  test("claude_sends_a_picture_with_sides_over_its_limit_as_a_line", async () => {
    const wide = join(dir, "wide.bin");
    writeFileSync(wide, pngOf(10000, 100));
    const ok = join(dir, "ok.bin");
    writeFileSync(ok, pngOf(2000, 2000));
    const cut = join(dir, "cut.bin");
    writeFileSync(cut, PNG.subarray(0, 12));
    const text = JSON.stringify(
      await claudeUserMessageWithFiles("", "s1", [
        image("wide.png", wide),
        image("ok.png", ok),
        image("cut.png", cut),
      ]),
    );
    expect(text).toContain("Attached: wide.png (file:");
    expect(text).toContain("Attached: cut.png (file:");
    expect(text).toContain('"type":"image"');
    expect(text).toContain("Attached: ok.png");
    expect(text).not.toContain("Attached: ok.png (file:");
  });
});
