/**
 * Shrinks an image in the window before it is sent, and makes its small preview (`data:` only: the window's CSP
 * allows no `blob:` image). The sizes come from `fitPlan` (`attachments-model.ts`); this does the drawing, which
 * needs a browser, so it is checked by hand (`docs/attachments.md`) and not by a unit test.
 */
import { FIT_QUALITIES, type FitLimits, fitPlan, isShrinkable } from "./attachments-model";

const PREVIEW_SIDE = 96;

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));

const draw = (bitmap: ImageBitmap, width: number, height: number): HTMLCanvasElement => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
  return canvas;
};

export interface PreparedImage {
  /** What is sent: the file itself, or a smaller one. */
  blob: Blob;
  /** A `data:` URL of a small version, for the chip; absent for what the canvas cannot read. */
  preview?: string;
}

const readAsDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

export async function prepareImage(file: File, limits: FitLimits): Promise<PreparedImage> {
  if (!isShrinkable(file.type)) {
    // A GIF (maybe animated) is sent as it is; its preview is the file itself when it is small.
    return file.size <= 1024 * 1024
      ? { blob: file, preview: await readAsDataUrl(file).catch(() => undefined) }
      : { blob: file };
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    // A picture the browser cannot read (a truncated file): sent as a file; the node judges it by its bytes.
    return { blob: file };
  }
  try {
    const plan = fitPlan(
      { width: bitmap.width, height: bitmap.height, bytes: file.size, mime: file.type },
      limits,
    );
    let blob: Blob = file;
    if (!plan.keep) {
      const canvas = draw(bitmap, plan.width, plan.height);
      let best = await encode(canvas, plan.type);
      // Still over the size: WebP keeps transparency and is smaller; JPEG is the last resort.
      for (const type of ["image/webp", "image/jpeg"]) {
        for (const q of FIT_QUALITIES) {
          if (best !== null && best.size <= limits.maxBytes) break;
          const next = await encode(canvas, type, q);
          if (next !== null && next.type === type) best = next;
        }
        if (best !== null && best.size <= limits.maxBytes) break;
      }
      if (best !== null) blob = best;
    }
    const scale = Math.min(1, PREVIEW_SIDE / Math.max(bitmap.width, bitmap.height));
    const thumb = draw(
      bitmap,
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    return { blob, preview: thumb.toDataURL("image/png") };
  } finally {
    bitmap.close();
  }
}
