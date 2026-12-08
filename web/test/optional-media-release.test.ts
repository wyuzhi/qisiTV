import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const faceDetection = readFileSync(new URL("../src/lib/canvas/canvas-face-detection.ts", import.meta.url), "utf8");
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("explicit slim release preserves clear optional-media degradation and drops browser FFmpeg WASM", () => {
    expect(packageJson.dependencies["@ffmpeg/core"]).toBeUndefined();
    expect(packageJson.dependencies["@ffmpeg/ffmpeg"]).toBeUndefined();
    expect(faceDetection).toContain("精简版未包含自动人脸识别");
    expect(packageJson.scripts["build:slim"]).toContain("BEEFTV_FULL_MEDIA_RESOURCES=0");
});
