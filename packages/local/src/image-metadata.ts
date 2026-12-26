/**
 * An image without what its file says besides the picture: where and with what it was taken, who edited it, a preview
 * of the picture before it was cropped. Only the containers are rewritten, never the picture's own data. What cannot
 * be walked to its end is refused (`undefined`), so nothing goes out that was not looked at.
 */
import { sniffImage } from "./attachments";

const ascii = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

export function withoutImageMetadata(bytes: Uint8Array): Uint8Array | undefined {
  const type = sniffImage(bytes);
  try {
    if (type === "png") return png(bytes);
    if (type === "jpeg") return jpeg(bytes);
    if (type === "webp") return webp(bytes);
    if (type === "gif") return gif(bytes);
  } catch {
    // A length that points outside the file.
  }
  return undefined;
}

const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** What a PNG needs to be drawn: its picture, its colours, its transparency and its animation. */
const PNG_KEPT = new Set([
  ...["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "sBIT"],
  ...["bKGD", "pHYs", "acTL", "fcTL", "fdAT"],
]);

function png(bytes: Uint8Array): Uint8Array | undefined {
  const view = viewOf(bytes);
  const parts = [bytes.subarray(0, 8)];
  let at = 8;
  while (at < bytes.length) {
    const end = at + 12 + view.getUint32(at);
    if (end > bytes.length) return undefined;
    const kind = ascii(bytes, at + 4, 4);
    if (PNG_KEPT.has(kind)) parts.push(bytes.subarray(at, end));
    // Whatever a program put after the end is left behind.
    if (kind === "IEND") return Buffer.concat(parts);
    at = end;
  }
  return undefined;
}

/** How a camera was held, from its Exif: without it a phone's photo would lie on its side. */
function orientationOf(segment: Uint8Array): number | undefined {
  if (ascii(segment, 4, 6) !== "Exif\0\0") return undefined;
  const tiff = segment.subarray(10);
  if (tiff.length < 14) return undefined;
  const view = viewOf(tiff);
  const little = ascii(tiff, 0, 2) === "II";
  const ifd = view.getUint32(4, little);
  if (ifd + 2 > tiff.length) return undefined;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return undefined;
    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little);
      return value > 1 && value <= 8 ? value : undefined;
    }
  }
  return undefined;
}

/** An Exif segment that says the orientation and nothing else. */
const orientationSegment = (value: number): Uint8Array =>
  Buffer.from([
    ...[0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00],
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01],
    ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, value, 0x00, 0x00],
    ...[0x00, 0x00, 0x00, 0x00],
  ]);

function jpeg(bytes: Uint8Array): Uint8Array | undefined {
  const view = viewOf(bytes);
  const parts: Uint8Array[] = [];
  let orientation: number | undefined;
  let at = 2;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd9) {
      const kept = orientation === undefined ? [] : [orientationSegment(orientation)];
      return Buffer.concat([bytes.subarray(0, 2), ...kept, ...parts, bytes.subarray(at, at + 2)]);
    }
    let end = at + 2 + view.getUint16(at + 2);
    if (end > bytes.length) return undefined;
    const segment = bytes.subarray(at, end);
    if (marker === 0xe1) orientation ??= orientationOf(segment);
    if (marker === 0xda) {
      // The scan goes on until a marker that is neither a stuffed byte nor a restart.
      while (end + 1 < bytes.length) {
        const next = bytes[end + 1] ?? 0;
        if (bytes[end] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
        end += 1;
      }
    }
    // Of the application segments only the colours stay: JFIF, the ICC profile and Adobe's transform.
    const icc = marker === 0xe2 && ascii(segment, 4, 12) === "ICC_PROFILE\0";
    const adobe = marker === 0xee && segment.length === 16 && ascii(segment, 4, 5) === "Adobe";
    const extra = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if (marker === 0xe0 && segment.length >= 18 && ascii(segment, 4, 5) === "JFIF\0") {
      // Without the small picture it may hold, which can show what was cropped away.
      const jfif = Buffer.from(segment.subarray(0, 18));
      jfif.writeUInt16BE(16, 2);
      jfif.writeUInt16BE(0, 16);
      parts.push(jfif);
    } else if (!extra || icc || adobe) parts.push(bytes.subarray(at, end));
    at = end;
  }
  return undefined;
}

const WEBP_KEPT = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
const WEBP_FRAME_KEPT = new Set(["VP8 ", "VP8L", "ALPH"]);

/** The chunks of `bytes` from `at` that are `kept`; the frames of an animation hold chunks of their own. */
function riffChunks(
  bytes: Uint8Array,
  from: number,
  kept: ReadonlySet<string>,
): Uint8Array[] | undefined {
  const view = viewOf(bytes);
  const parts: Uint8Array[] = [];
  let at = from;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    if (at + 8 + size > bytes.length) return undefined;
    const kind = ascii(bytes, at, 4);
    let body = Buffer.from(bytes.subarray(at + 8, at + 8 + size));
    if (kept.has(kind)) {
      // The header says whether Exif (0x08) and XMP (0x04) follow: they no longer do.
      if (kind === "VP8X" && size > 0) body.writeUInt8(body.readUInt8(0) & ~0x0c, 0);
      if (kind === "ANMF") {
        const frame = size < 16 ? undefined : riffChunks(body, 16, WEBP_FRAME_KEPT);
        if (frame === undefined) return undefined;
        body = Buffer.concat([body.subarray(0, 16), ...frame]);
      }
      const head = Buffer.from(bytes.subarray(at, at + 8));
      head.writeUInt32LE(body.length, 4);
      parts.push(head, body, Buffer.alloc(body.length % 2));
    }
    at += 8 + size + (size % 2);
  }
  return parts;
}

function webp(bytes: Uint8Array): Uint8Array | undefined {
  const whole = 8 + viewOf(bytes).getUint32(4, true);
  if (whole > bytes.length) return undefined;
  const parts = riffChunks(bytes.subarray(0, whole), 12, WEBP_KEPT);
  if (parts === undefined || parts.length === 0) return undefined;
  const body = Buffer.concat(parts);
  const head = Buffer.from(bytes.subarray(0, 12));
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}

function gif(bytes: Uint8Array): Uint8Array | undefined {
  /** The bytes of a colour table by the flags that announce it. */
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const blocksEnd = (from: number): number => {
    let at = from;
    while (at < bytes.length) {
      const size = bytes[at] ?? 0;
      at += 1 + size;
      if (size === 0) return at;
    }
    throw new Error("cut short");
  };
  let at = 13 + table(bytes[10] ?? 0);
  const parts = [bytes.subarray(0, at)];
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) return Buffer.concat([...parts, bytes.subarray(at, at + 1)]);
    let end: number;
    let keep = true;
    if (kind === 0x2c) {
      end = blocksEnd(at + 10 + table(bytes[at + 9] ?? 0) + 1);
    } else if (kind === 0x21) {
      end = blocksEnd(at + 2);
      const label = bytes[at + 1];
      // The timing of a frame, and how often the animation repeats.
      keep = label === 0xf9 || (label === 0xff && ascii(bytes, at + 3, 11) === "NETSCAPE2.0");
    } else {
      return undefined;
    }
    if (keep) parts.push(bytes.subarray(at, end));
    at = end;
  }
  return undefined;
}
