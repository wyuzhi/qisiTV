import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { build } from "vite";

import { canvasToolImports } from "../canvas-tool-imports";

let root: string;
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "qisitv-canvas-import-")));
    const components = join(root, "src/components/canvas");
    mkdirSync(components, { recursive: true });
    writeFileSync(join(root, "index.html"), '<!doctype html><html><body><script type="module" src="/main.ts"></script></body></html>');
    writeFileSync(join(components, "lazy-canvas-tool.tsx"), "export function tool(fn) { window.openTool = fn }");
    writeFileSync(join(components, "review.tsx"), "import './review.css'; export const title = '审片';");
    writeFileSync(join(components, "review.css"), "body { --canvas-panel: ready; }");
    writeFileSync(join(root, "other.ts"), "export const name = 'other';");
    writeFileSync(join(root, "main.ts"), [
        "import { tool } from './src/components/canvas/lazy-canvas-tool';",
        "window.name = '画布 🎥';",
        "tool(() => import('./src/components/canvas/review').then(m => m.title));",
        "window.other = () => import('./other').then(m => m.name);",
    ].join("\n"));
    const result = await build({
        root, configFile: false, logLevel: "error", plugins: [canvasToolImports(root)],
        base: "/qisitv/", build: { write: false, assetsDir: "static", cssCodeSplit: true },
    });
    if (!("output" in result)) throw new Error("expected a single website build");
    const files = new Map(result.output.map(item => ["/qisitv/" + item.fileName, item.type === "chunk" ? item.code : item.source]));
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const path = new URL(request.url).pathname;
        const body = files.get(path);
        if (!body) return new Response("missing", { status: 404 });
        const mime = path.endsWith(".css") ? "text/css" : path.endsWith(".js") ? "text/javascript" : "text/html";
        return new Response(body, { headers: { "Content-Type": mime } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && existsSync(p));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
    if (root) rmSync(root, { recursive: true, force: true });
});

for (const storage of [true, false]) test("retry the failed tool only on demand, tab storage " + (storage ? "available" : "blocked"), async () => {
    const page = await browser.newPage();
    const assets: URL[] = [];
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => assets.push(new URL(request.url())));
    try {
        if (!storage) await page.addInitScript(() => Object.defineProperty(window, "sessionStorage", {
            get: () => { throw new DOMException("Unavailable", "SecurityError"); },
        }));
        const unavailable = /\/review-.*\.js$/;
        await page.route(unavailable, route => route.fulfill({ status: 503 }));
        await page.goto(new URL("qisitv/index.html", server.url).href);
        const tools = () => assets.filter(u => u.pathname.includes("/review-") && u.pathname.endsWith(".js"));
        expect(tools()).toHaveLength(0);
        expect(await page.evaluate(() => (window as any).openTool().catch(() => "unavailable"))).toBe("unavailable");
        // Vite can schedule a modulepreload before the actual import.
        const initial = tools().length;
        expect(initial).toBeGreaterThan(0);
        await page.unroute(unavailable);
        expect(await page.evaluate(() => (window as any).other())).toBe("other");
        expect(assets.every(u => !u.search)).toBe(true);
        expect(await page.evaluate(() => (window as any).openTool())).toBe("审片");
        expect(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue("--canvas-panel").trim())).toBe("ready");
        expect(tools().slice(initial).map(u => u.search)).toEqual(["?qisi_retry=1"]);
        expect(tools()[0]!.pathname).toBe(tools().at(-1)!.pathname);
        await page.reload();
        expect(await page.evaluate(() => (window as any).openTool())).toBe("审片");
        const latest = tools().at(-1)!;
        expect(latest.search).toBe(storage ? "?qisi_retry=1" : "");
        expect(assets.every(u => u.origin === server.url.origin)).toBe(true);
        expect(errors).toEqual([]);
    } finally { await page.close(); }
}, 20000);
