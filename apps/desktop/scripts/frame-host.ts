// Writes the frame host of a plugin's page for the desktop (`src-tauri/frame/`), which Rust serves on the scheme
// `kodel-frame://` (src-tauri/src/frame.rs): the same files the node serves at `/frame.html`, under a policy that
// lets only the desktop's window frame them. The copies are committed; a test fails when they differ from the source.
//
//   bun apps/desktop/scripts/frame-host.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_FRAME_CSP, FRAME_HTML } from "../../../packages/cli/src/web/frame-host";

export const FRAME_DIR = join(import.meta.dir, "..", "src-tauri", "frame");

/** The files of the folder, by name. */
export const frameFiles = (): Record<string, string> => ({
  "frame.html": FRAME_HTML,
  "csp.txt": `${DESKTOP_FRAME_CSP}\n`,
});

if (import.meta.main) {
  for (const [name, text] of Object.entries(frameFiles()))
    writeFileSync(join(FRAME_DIR, name), text);
}
