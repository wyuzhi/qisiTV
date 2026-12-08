import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("explicit slim release drops browser FFmpeg WASM and MediaPipe heavy runtimes", () => {
    expect(packageJson.dependencies["@ffmpeg/core"]).toBeUndefined();
    expect(packageJson.dependencies["@ffmpeg/ffmpeg"]).toBeUndefined();
    expect(packageJson.dependencies["@mediapipe/tasks-vision"]).toBeUndefined();
    expect(packageJson.scripts["build:slim"]).toContain("BEEFTV_FULL_MEDIA_RESOURCES=0");
});
