import { describe, expect, test } from "bun:test";
import {
  chatFileName,
  decodeChatFileDescriptor,
  encodeChatFileDescriptor,
  encodeSend,
  FRAME,
  isSafeRelativePath,
  parseSend,
  uniqueChatFileName,
} from "../src";

const file = (path: string, name = "a.png") => ({
  id: "0".repeat(32),
  name,
  mime: "image/png",
  kind: "image" as const,
  path,
  source: `/state/chat-files/p/w/${"a".repeat(32)}.bin`,
});
const payload = (message: unknown) => new TextEncoder().encode(JSON.stringify(message));

describe("chat files", () => {
  test("pasted_image_names_are_unique", () => {
    const taken: string[] = [];
    for (let i = 0; i < 3; i++) {
      const name = uniqueChatFileName(undefined, "image/png", taken);
      taken.push(name);
    }
    expect(taken).toEqual(["image.png", "image-2.png", "image-3.png"]);
    expect(uniqueChatFileName(undefined, "image/jpeg", ["image.jpg"])).toBe("image-2.jpg");
    expect(uniqueChatFileName("photo.jpg", "image/jpeg", ["photo.jpg"])).toBe("photo-2.jpg");
    expect(uniqueChatFileName("photo.jpg", "image/jpeg", ["photo.jpg", "photo-2.jpg"])).toBe(
      "photo-3.jpg",
    );
    expect(uniqueChatFileName("image.png", "image/png", ["image-2.png"])).toBe("image.png");
  });

  test("name_rules", () => {
    expect(chatFileName("../../a.txt")).toBe("a.txt");
    expect(chatFileName("%2e%2e%2fb.txt")).toBe("b.txt");
    expect(chatFileName("..")).toBeUndefined();
    expect(chatFileName("a\0b")).toBe("ab");
    expect(chatFileName(`${"x".repeat(300)}.png`)?.length).toBeLessThanOrEqual(100);
    expect(chatFileName("снимок.png")).toBe("снимок.png");
  });

  test("frame_paths_validated_and_fit", () => {
    expect(isSafeRelativePath("w/id/a.png")).toBe(true);
    for (const bad of ["../a", "/abs", "a\\b", "C:/x", "a/../b", "a//b", ""]) {
      expect(isSafeRelativePath(bad)).toBe(false);
      expect(parseSend(payload({ text: "x", attachments: [file(bad)] }))).toBeUndefined();
    }
    const ok = parseSend(payload({ text: "", attachments: [file("w/id/a.png")] }));
    expect(ok?.attachments?.[0]?.path).toBe("w/id/a.png");
    expect(
      parseSend(payload({ text: "x", attachments: Array(6).fill(file("w/id/a.png")) })),
    ).toBeUndefined();
    const five = Array.from({ length: 5 }, (_, i) => file(`w/id${i}/${"n".repeat(100)}.png`));
    expect(() => encodeSend({ text: "x", attachments: five })).not.toThrow();
    expect(FRAME.SEND).toBe(4);
  });

  test("t_source_must_be_an_original_of_the_store", () => {
    const withSource = (source: string) => ({ ...file("w/id/a.png"), source });
    const id = "a".repeat(32);
    for (const bad of [
      "/etc/passwd",
      `/state/chat-files/p/w/${id}.png`,
      `/state/chat-files/p/${id}.bin`,
      `/state/chat-files/../../etc/p/w/${id}.bin`,
      `/state/chat-files/p/../${id}.bin`,
      `state/chat-files/p/w/${id}.bin`,
    ]) {
      expect(parseSend(payload({ text: "x", attachments: [withSource(bad)] }))).toBeUndefined();
    }
    for (const good of [
      `/state/chat-files/p/w/${id}.bin`,
      `/a b/state/chat-files/managers/conv-1/${id}.bin`,
    ]) {
      expect(parseSend(payload({ text: "x", attachments: [withSource(good)] }))).toBeDefined();
    }
  });

  test("descriptor_codec_reads_only_its_format", () => {
    const d = {
      v: 1 as const,
      id: "a".repeat(32),
      name: "a.png",
      mime: "image/png",
      size: 4,
      kind: "image" as const,
      created_at: 1,
    };
    const back = decodeChatFileDescriptor(encodeChatFileDescriptor(d));
    expect(back.ok && back.descriptor).toEqual(d);
    expect(decodeChatFileDescriptor('{"v":2}').ok).toBe(false);
    expect(decodeChatFileDescriptor("nope").ok).toBe(false);
  });
});
