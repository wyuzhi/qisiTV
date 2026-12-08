import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { compileAppGlobalsStyles } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
    const css = await compileAppGlobalsStyles();
    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/globals.css") {
                return new Response(css, { headers: { "content-type": "text/css; charset=utf-8" } });
            }
            return new Response(
                `<!doctype html>
<html lang="zh-CN" class="dark font-sans">
<head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/globals.css" />
</head>
<body class="bg-background text-foreground">
    <div id="root">
        <div id="stage" class="relative h-full w-full overflow-hidden">
            <div id="node" style="position:absolute;left:380px;top:120px;width:320px;height:420px;background:#886644"></div>
            <div id="node-panel" data-canvas-node-panel style="position:absolute;left:0;top:0;transform:translate3d(210px,560px,0);width:660px;height:200px;background:#181818"></div>
        </div>
    </div>
</body>
</html>`,
                { headers: { "content-type": "text/html; charset=utf-8" } },
            );
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
        (candidate): candidate is string => Boolean(candidate && existsSync(candidate)),
    );
    browser = await chromium.launch({ headless: true, executablePath });
}, 30_000);

afterAll(async () => {
    await browser?.close();
    server?.stop();
}, 30_000);

test("#root avoids nested position:fixed around fixed overlays while preserving viewport bounds and body portal stacking", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
        await page.goto(`http://127.0.0.1:${server.port}/`);

        const before = await page.evaluate(() => {
            const root = document.getElementById("root")!;
            const cs = getComputedStyle(root);
            const rect = root.getBoundingClientRect();
            return {
                position: cs.position,
                isolation: cs.isolation,
                overflow: cs.overflow,
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            };
        });

        expect(before.position).toBe("relative");
        expect(before.isolation).toBe("isolate");
        expect(before.overflow).toBe("hidden");
        expect(before.rect).toEqual({ x: 0, y: 0, width: 1280, height: 720 });

        const after = await page.evaluate(() => {
            // Simulate node left-click -> right-click commit: unmount absolute node panel and mount fixed context menu in one frame.
            document.getElementById("node-panel")?.remove();
            const menu = document.createElement("div");
            menu.id = "ctx-menu";
            menu.setAttribute("data-canvas-context-menu", "");
            menu.className = "fixed z-[var(--z-popover)] isolate overflow-hidden rounded-xl border backdrop-blur-2xl";
            menu.style.cssText = "left:655px;top:139px;width:224px;height:277px;background:rgba(15,15,15,0.97)";
            document.getElementById("stage")!.appendChild(menu);

            const menuRect = menu.getBoundingClientRect();
            const hitMenu = document.elementsFromPoint(700, 200).map((el) => el.id || el.tagName);
            const hitNode = document.elementsFromPoint(450, 300).map((el) => el.id || el.tagName);

            // Simulate a sibling body portal (e.g. AntD modal/dropdown) mounted after #root with a lower z-index
            // than #ctx-menu (--z-popover = 200): #root isolation must still keep the body portal above #root.
            const portal = document.createElement("div");
            portal.id = "body-portal";
            portal.style.cssText = "position:fixed;inset:0;z-index:1";
            document.body.appendChild(portal);

            const rootRect = document.getElementById("root")!.getBoundingClientRect();
            const hitWithPortal = document.elementsFromPoint(700, 200).map((el) => el.id || el.tagName);
            return {
                rootRect: { x: rootRect.x, y: rootRect.y, width: rootRect.width, height: rootRect.height },
                menuRect: { x: menuRect.x, y: menuRect.y, width: menuRect.width, height: menuRect.height },
                hitMenu,
                hitNode,
                hitWithPortal,
            };
        });

        expect(after.rootRect).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
        expect(after.menuRect).toEqual({ x: 655, y: 139, width: 224, height: 277 });
        expect(after.hitMenu[0]).toBe("ctx-menu");
        expect(after.hitNode).toContain("node");
        expect(after.hitWithPortal[0]).toBe("body-portal");
    } finally {
        await page.close();
    }
}, 20_000);
