import { describe, expect, test } from "bun:test";
import { imageSize } from "../src/attachments";

describe("the sides of a picture, from its header", () => {
  test("png_gif_jpeg_webp_headers_give_their_sides", () => {
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(imageSize(png)).toEqual({ width: 640, height: 480 });

    const gif = Buffer.alloc(16);
    gif.write("GIF89a");
    gif.writeUInt16LE(300, 6);
    gif.writeUInt16LE(200, 8);
    expect(imageSize(gif)).toEqual({ width: 300, height: 200 });

    // an APP0 segment first, then the start of frame
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.alloc(14),
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0xe8, 0x07, 0xd0, 0x03]),
      Buffer.alloc(16),
    ]);
    expect(imageSize(jpeg)).toEqual({ width: 2000, height: 1000 });

    const webp = (kind: string) => {
      const bytes = Buffer.alloc(40);
      bytes.write("RIFF", 0);
      bytes.write("WEBP", 8);
      bytes.write(kind, 12);
      return bytes;
    };
    const extended = webp("VP8X");
    extended.writeUIntLE(1999, 24, 3);
    extended.writeUIntLE(999, 27, 3);
    expect(imageSize(extended)).toEqual({ width: 2000, height: 1000 });
    const lossless = webp("VP8L");
    lossless.writeUInt32LE(399 | (299 << 14), 21);
    expect(imageSize(lossless)).toEqual({ width: 400, height: 300 });
    const lossy = webp("VP8 ");
    lossy.writeUInt16LE(500, 26);
    lossy.writeUInt16LE(250, 28);
    expect(imageSize(lossy)).toEqual({ width: 500, height: 250 });
  });

  test("a_header_cut_short_or_not_a_picture_gives_nothing", () => {
    expect(
      imageSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])),
    ).toBeUndefined();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeUndefined();
    expect(
      imageSize(Buffer.from("plain text, long enough to be read as a header")),
    ).toBeUndefined();
  });
});
