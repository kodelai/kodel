import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FRAME_DIR, frameFiles } from "../scripts/frame-host";
import { desktopPlatform, FRAME_URL } from "../src/platform";

describe("the desktop's frame host of a plugin's page (TASK-RDET)", () => {
  test("rdet_desktop_frame_host_is_the_nodes_own", () => {
    // Rust embeds these files (`src-tauri/src/frame.rs`): a change of frame-host.ts must reach them.
    for (const [name, text] of Object.entries(frameFiles())) {
      expect(
        readFileSync(join(FRAME_DIR, name), "utf8"),
        `${name}: run bun apps/desktop/scripts/frame-host.ts`,
      ).toBe(text);
    }
    expect(frameFiles()["csp.txt"]).toContain("frame-ancestors tauri://localhost;");
  });

  test("rdet_desktop_platform_loads_frames_from_its_own_scheme", () => {
    const platform = desktopPlatform(() => undefined);
    expect(platform.pluginFrames).toBe(true);
    expect(platform.frameUrl).toBe(FRAME_URL);
    expect(new URL(FRAME_URL).protocol).toBe("kodel-frame:");
    // The window may frame only that host.
    const conf = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "src-tauri", "tauri.conf.json"), "utf8"),
    );
    expect(conf.app.security.csp["frame-src"]).toBe("kodel-frame://localhost");
  });
});
