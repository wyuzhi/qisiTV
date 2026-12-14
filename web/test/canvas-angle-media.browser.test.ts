import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
    const virtualEntry = resolve(import.meta.dir, "fixtures/angle-media-harness.tsx");
    const build = await Bun.build({
        entrypoints: [virtualEntry],
        target: "browser",
        define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
        plugins: [
            {
                name: "angle-media-test-stubs",
                setup(builder) {
                    builder.onResolve({ filter: /^@\/services\/image-storage$/ }, () => ({
                        path: resolve(import.meta.dir, "fixtures/angle-media-storage-stub.ts"),
                    }));
                    builder.onResolve({ filter: /^@\/services\/resource-blob-cache$/ }, () => ({
                        path: resolve(import.meta.dir, "fixtures/angle-media-blob-cache-stub.ts"),
                    }));
                    builder.onResolve({ filter: /^@\// }, (args) => ({
                        path: Bun.resolveSync(resolve(import.meta.dir, "../src", args.path.slice(2)), import.meta.dir),
                    }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.map((item) => item.message).join("\n"));
    const jsAsset = build.outputs.find((item) => item.path.endsWith(".js")) ?? build.outputs[0];
    const script = await jsAsset.text();
    const cssAsset = build.outputs.find((item) => item.path.endsWith(".css"));
    const css = cssAsset ? await cssAsset.text() : "";
    server = Bun.serve({
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === "/harness.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (url.pathname.startsWith("/api/resources/")) {
                return new Response("Unauthorized without desktop token", { status: 401 });
            }
            if (url.pathname === "/nonexistent-broken-preview.png") {
                return new Response("Not Found", { status: 404 });
            }
            return new Response(
                `<!doctype html><meta charset="UTF-8"><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script>`,
                { headers: { "Content-Type": "text/html" } },
            );
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
        (candidate): candidate is string => Boolean(candidate && existsSync(candidate)),
    );
    browser = await chromium.launch({ executablePath, headless: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

const SAMPLE_PNG_DATA_URL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVQIW2NkYGD4z8DAwMgAI0AMAA4IAgL4f6N4AAAAAElFTkSuQmCC";

test("CanvasNodeAnglePanel resolves protected desktop resource URLs and renders thumbnails in both camera and skybox modes", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 640 } });
    const unauthorizedResourceRequests: string[] = [];
    page.on("request", (req) => {
        if (req.url().includes("/api/resources/")) unauthorizedResourceRequests.push(req.url());
    });
    try {
        await page.goto(`${server.url}?dataUrl=${encodeURIComponent("/api/resources/res-desktop-574/file")}&storageKey=${encodeURIComponent("resource:res-desktop-574")}`);
        await page.locator("[data-angle-placeholder]").waitFor();

        // While resolving, raw protected /api/resources/.../file URL must never hit <img> or CSS background-image
        expect(unauthorizedResourceRequests).toEqual([]);
        expect(await page.locator(".canvas-angle-subject img").count()).toBe(0);
        const initialScreenBg = await page.locator(".canvas-angle-cam-screen").evaluate((el) => (el as HTMLElement).style.backgroundImage);
        expect(initialScreenBg).toBe("none");

        const calls = await page.evaluate(() => (window as unknown as { __angleMediaCalls: Array<{ storageKey?: string; fallback: string }> }).__angleMediaCalls);
        expect(calls).toEqual([{ storageKey: "resource:res-desktop-574", fallback: "/api/resources/res-desktop-574/file" }]);

        // Resolve authenticated media URL
        await page.evaluate((resolvedUrl) => {
            (window as unknown as { __resolveAngleMedia?: (url: string) => void }).__resolveAngleMedia?.(resolvedUrl);
        }, SAMPLE_PNG_DATA_URL);

        const cameraImg = page.locator(".canvas-angle-subject img");
        await cameraImg.waitFor();
        expect(await cameraImg.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL);
        const resolvedScreenBg = await page.locator(".canvas-angle-cam-screen").evaluate((el) => (el as HTMLElement).style.backgroundImage);
        expect(resolvedScreenBg).toContain(SAMPLE_PNG_DATA_URL);

        // Switch to skybox mode and verify front cube face renders the resolved thumbnail
        await page.getByRole("button", { name: "天空盒", exact: true }).click();
        const skyboxImg = page.locator(".canvas-angle-cube-face.is-front.has-image img");
        await skyboxImg.waitFor();
        expect(await skyboxImg.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL);
        expect(unauthorizedResourceRequests).toEqual([]);
    } finally {
        await page.close();
    }
}, 20_000);

test("CanvasNodeAnglePanel recovers via authenticated resource fallback when initial preview image fails to load", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 640 } });
    try {
        await page.addInitScript((fallbackUrl) => {
            (window as unknown as { __angleFallbackUrl?: string }).__angleFallbackUrl = fallbackUrl;
        }, SAMPLE_PNG_DATA_URL);
        await page.goto(`${server.url}?dataUrl=${encodeURIComponent("/api/resources/res-fallback-574/file")}&storageKey=${encodeURIComponent("resource:res-fallback-574")}`);
        await page.locator("[data-angle-placeholder]").waitFor();

        // Simulate a broken first image URL (e.g. failed preview or revoked blob)
        await page.evaluate(() => {
            (window as unknown as { __resolveAngleMedia?: (url: string) => void }).__resolveAngleMedia?.("/nonexistent-broken-preview.png");
        });

        const cameraImg = page.locator(".canvas-angle-subject img");
        await page.waitForFunction((expected) => {
            const img = document.querySelector(".canvas-angle-subject img") as HTMLImageElement | null;
            return Boolean(img && img.getAttribute("src") === expected && img.complete && img.naturalWidth > 0);
        }, SAMPLE_PNG_DATA_URL);
        expect(await cameraImg.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL);

        const fallbackCalls = await page.evaluate(() => (window as unknown as { __angleFallbackCalls?: Array<{ storageKey: string }> }).__angleFallbackCalls);
        expect(fallbackCalls?.length).toBe(1);
        expect(fallbackCalls?.[0]?.storageKey).toBe("resource:res-fallback-574");
    } finally {
        await page.close();
    }
}, 20_000);

test("CanvasNodeAnglePanel keeps horizontal/pitch orbit, skybox faces, and pointer drag aligned in both modes", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 640 } });
    try {
        await page.goto(`${server.url}?dataUrl=${encodeURIComponent(SAMPLE_PNG_DATA_URL)}&storageKey=`);
        await page.locator(".canvas-angle-subject img").waitFor();

        const readCameraGeometry = () =>
            page.evaluate(() => {
                const subject = document.querySelector(".canvas-angle-subject")!.getBoundingClientRect();
                const cam = document.querySelector(".canvas-angle-cam-body.is-back")!.getBoundingClientRect();
                const pivot = (document.querySelector(".canvas-angle-cam-pivot") as HTMLElement).style.transform;
                return {
                    dx: cam.left + cam.width / 2 - (subject.left + subject.width / 2),
                    dy: cam.top + cam.height / 2 - (subject.top + subject.height / 2),
                    pivot,
                };
            });

        // Default (+45°, 0°): camera is to the right of subject at level height
        const defaultCam = await readCameraGeometry();
        expect(defaultCam.dx).toBeGreaterThan(20);
        expect(Math.abs(defaultCam.dy)).toBeLessThan(5);

        // Camera mode presets: 右侧 (+90°) -> right, 左侧 (-90°) -> left, 俯拍 (+60°) -> above
        await page.getByRole("button", { name: "右侧", exact: true }).click();
        await page.waitForTimeout(180);
        expect((await readCameraGeometry()).dx).toBeGreaterThan(50);

        await page.getByRole("button", { name: "左侧", exact: true }).click();
        await page.waitForTimeout(180);
        expect((await readCameraGeometry()).dx).toBeLessThan(-50);

        // Combined 右侧 (+90°) + 向上俯仰 keeps camera elevated above subject (rotateY * rotateX order)
        await page.getByRole("button", { name: "右侧", exact: true }).click();
        const upArrow = page.locator(".canvas-angle-dir.is-up");
        for (let i = 0; i < 6; i += 1) {
            await upArrow.click();
        }
        await page.waitForTimeout(180);
        const rightHighCam = await readCameraGeometry();
        expect(rightHighCam.pivot).toBe("rotateY(90deg) rotateX(30deg)");
        expect(rightHighCam.dx).toBeGreaterThan(30);
        expect(rightHighCam.dy).toBeLessThan(-20);

        // Camera mode drag right increases horizontalAngle from 0° to positive
        await page.getByRole("button", { name: "正面", exact: true }).click();
        const stage = page.locator(".canvas-angle-unified");
        const box = (await stage.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 54, box.y + box.height / 2 - 44, { steps: 4 });
        await page.mouse.up();
        await page.waitForTimeout(180);
        const afterCameraDrag = await readCameraGeometry();
        expect(afterCameraDrag.dx).toBeGreaterThan(15);
        expect(afterCameraDrag.dy).toBeLessThan(-10);

        // Switch to skybox mode and verify cube faces face the viewer with the right normal direction
        await page.getByRole("button", { name: "天空盒", exact: true }).click();
        await page.locator(".canvas-angle-cube-wrap").waitFor();

        const readSkyboxFaceNormals = () =>
            page.evaluate(() => {
                const wrap = document.querySelector(".canvas-angle-cube-wrap") as HTMLElement;
                const wrapMatrix = new DOMMatrixReadOnly(getComputedStyle(wrap).transform);
                const faceNormalZ = (selector: string) => {
                    const el = document.querySelector(selector) as HTMLElement;
                    const faceMatrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
                    const combined = wrapMatrix.multiply(faceMatrix);
                    const origin = combined.transformPoint(new DOMPoint(0, 0, 0));
                    const tip = combined.transformPoint(new DOMPoint(0, 0, 1));
                    return tip.z - origin.z;
                };
                return {
                    transform: wrap.style.transform,
                    front: faceNormalZ(".canvas-angle-cube-face.is-front"),
                    back: faceNormalZ(".canvas-angle-cube-face.is-back"),
                    right: faceNormalZ(".canvas-angle-cube-face.is-right"),
                    left: faceNormalZ(".canvas-angle-cube-face.is-left"),
                    top: faceNormalZ(".canvas-angle-cube-face.is-top"),
                    bottom: faceNormalZ(".canvas-angle-cube-face.is-bottom"),
                };
            });

        // Preset 右侧 (+90°): cube shows "右侧" face toward viewer
        await page.getByRole("button", { name: "右侧", exact: true }).click();
        await page.waitForTimeout(180);
        const skyRight = await readSkyboxFaceNormals();
        expect(skyRight.transform).toContain("rotateY(-90deg)");
        expect(skyRight.right).toBeGreaterThan(0.5);
        expect(skyRight.left).toBeLessThan(-0.5);

        // Preset 左侧 (-90°): cube shows "左侧" face toward viewer
        await page.getByRole("button", { name: "左侧", exact: true }).click();
        await page.waitForTimeout(180);
        const skyLeft = await readSkyboxFaceNormals();
        expect(skyLeft.transform).toContain("rotateY(90deg)");
        expect(skyLeft.left).toBeGreaterThan(0.5);
        expect(skyLeft.right).toBeLessThan(-0.5);

        // Preset 俯拍 (+60°): cube tilts "顶面" toward viewer
        await page.getByRole("button", { name: "俯拍", exact: true }).click();
        await page.waitForTimeout(180);
        const skyTop = await readSkyboxFaceNormals();
        expect(skyTop.top).toBeGreaterThan(0.5);
        expect(skyTop.bottom).toBeLessThan(-0.5);

        // Skybox mode drag LEFT from 正面 rotates front face left, exposing 右侧 face (positive horizontalAngle)
        await page.getByRole("button", { name: "正面", exact: true }).click();
        await page.waitForTimeout(180);
        const skyBox = (await page.locator(".canvas-angle-unified.is-skybox").boundingBox())!;
        await page.mouse.move(skyBox.x + skyBox.width / 2, skyBox.y + skyBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(skyBox.x + skyBox.width / 2 - 72, skyBox.y + skyBox.height / 2 + 44, { steps: 4 });
        await page.mouse.up();
        await page.waitForTimeout(180);
        const afterSkyDrag = await readSkyboxFaceNormals();
        expect(afterSkyDrag.right).toBeGreaterThan(0.3);
        expect(afterSkyDrag.top).toBeGreaterThan(0.15);
    } finally {
        await page.close();
    }
}, 20_000);
