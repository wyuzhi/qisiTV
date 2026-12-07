import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";

import { compileAppGlobalsStyles } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let recoverMode: "ok" | "fail" = "ok";
let recoverCalls = 0;

beforeAll(async () => {
    const built = await Bun.build({
        entrypoints: ["corrupt-recovery-entry"],
        target: "browser",
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
        plugins: [
            {
                name: "corrupt-recovery-harness",
                setup(builder) {
                    builder.onResolve({ filter: /^corrupt-recovery-entry$/ }, () => ({ path: "entry", namespace: "entry-fixture" }));
                    builder.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: "css-noop" }));
                    builder.onLoad({ filter: /.*/, namespace: "css-noop" }, () => ({ contents: "", loader: "js" }));
                    builder.onResolve({ filter: /^@\// }, (args) => ({
                        path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir),
                    }));
                    builder.onLoad({ filter: /.*/, namespace: "entry-fixture" }, () => ({
                        loader: "tsx",
                        resolveDir: import.meta.dir,
                        contents: `
                            import React, { useState } from "react";
                            import { createRoot } from "react-dom/client";
                            import { WorkspaceStartupError } from "@/components/workspace/workspace-startup-error";

                            const params = new URLSearchParams(location.search);
                            const reason = params.get("reason") || "provider_config_corrupt";
                            (window as any).__retryCount = 0;

                            function Host() {
                                const [recovered, setRecovered] = useState(false);
                                if (recovered) {
                                    return <div data-testid="workspace-recovered">工作区已恢复</div>;
                                }
                                return (
                                    <WorkspaceStartupError
                                        failure={{
                                            stage: "session_hydration",
                                            reason,
                                            message:
                                                reason === "provider_config_corrupt"
                                                    ? "本地模型配置文件损坏且无可用备份，请检查工作区目录或联系支持"
                                                    : "当前数据目录正被另一个窗口占用",
                                            dataDir: "D:\\\\BeefTV-Workspace",
                                        }}
                                        onRetry={() => {
                                            (window as any).__retryCount += 1;
                                            setRecovered(true);
                                        }}
                                    />
                                );
                            }

                            createRoot(document.getElementById("root")!).render(<Host />);
                        `,
                    }));
                },
            },
        ],
    });
    if (!built.success) throw new Error(built.logs.join("\n"));
    const js = await built.outputs[0]!.text();
    const css = await compileAppGlobalsStyles();

    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/app.js") return new Response(js, { headers: { "Content-Type": "text/javascript" } });
            if (url.pathname === "/style.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (url.pathname === "/api/workspace/model-config/recover-corrupt" && req.method === "POST") {
                recoverCalls += 1;
                await Bun.sleep(40);
                if (recoverMode === "fail") {
                    return Response.json(
                        {
                            code: 503,
                            msg: "本地模型配置文件正被其他程序占用，请稍后重试",
                            reason: "provider_config_locked",
                            data: null,
                        },
                        { status: 503 },
                    );
                }
                return Response.json({
                    code: 0,
                    msg: "ok",
                    data: {
                        recovered: true,
                        quarantinedFiles: ["local-model-config.corrupt-20261207T073045Z.json"],
                    },
                });
            }
            const dark = url.searchParams.has("dark");
            return new Response(
                `<!doctype html><html class="${dark ? "dark" : ""}" style="color-scheme:${dark ? "dark" : "light"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
                { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
        },
    });

    const executablePath = [
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
        process.env.CHROME_PATH,
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

test("WorkspaceStartupError exposes corrupt-config recovery button only for provider_config_corrupt, surfaces failure errors, and triggers retry on success", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    try {
        // Non-corrupt reason must not expose the reset button.
        await page.goto(`${server.url}?reason=workspace_locked&dark`, { waitUntil: "domcontentloaded" });
        await page.getByRole("heading", { name: "工作区暂时无法加载", exact: true }).waitFor();
        expect(await page.getByRole("button", { name: "备份损坏配置并重置", exact: true }).count()).toBe(0);

        // Corrupt reason shows primary recovery button; failure surfaces real error without triggering retry.
        recoverCalls = 0;
        recoverMode = "fail";
        await page.goto(`${server.url}?reason=provider_config_corrupt&dark`, { waitUntil: "domcontentloaded" });
        const recoverBtn = page.getByRole("button", { name: "备份损坏配置并重置", exact: true });
        await recoverBtn.waitFor();
        await recoverBtn.click();
        await page.getByText("本地模型配置文件正被其他程序占用，请稍后重试", { exact: true }).waitFor();
        expect(recoverCalls).toBe(1);
        expect(await page.evaluate(() => (window as any).__retryCount)).toBe(0);

        // Once unlocked, clicking again quarantines/resets and immediately invokes onRetry.
        recoverMode = "ok";
        await recoverBtn.click();
        await page.getByTestId("workspace-recovered").waitFor();
        expect(recoverCalls).toBe(2);
        expect(await page.evaluate(() => (window as any).__retryCount)).toBe(1);
    } finally {
        await page.close();
    }
}, 30_000);

test("compiled app stylesheet exposes @supports not (height: 100dvh) 100vh fallback rules and corrupt-recovery layout keeps WCAG contrast", async () => {
    for (const { width, dark } of [
        { width: 1440, dark: false },
        { width: 1440, dark: true },
        { width: 390, dark: false },
        { width: 390, dark: true },
    ]) {
        const page = await browser.newPage({ viewport: { width, height: 844 } });
        try {
            await page.goto(`${server.url}?reason=provider_config_corrupt${dark ? "&dark" : ""}`, { waitUntil: "domcontentloaded" });
            await page.getByRole("button", { name: "备份损坏配置并重置", exact: true }).waitFor();

            const result = await page.evaluate(() => {
                const fallbackRules: string[] = [];
                const visitRules = (rules: CSSRuleList) => {
                    for (const rule of Array.from(rules)) {
                        if (rule instanceof CSSSupportsRule && /not\s*\(\s*height\s*:\s*100dvh\s*\)/i.test(rule.conditionText)) {
                            fallbackRules.push(rule.cssText);
                        }
                        if ("cssRules" in rule && rule.cssRules) {
                            visitRules(rule.cssRules as CSSRuleList);
                        }
                    }
                };
                for (const sheet of Array.from(document.styleSheets)) {
                    try {
                        visitRules(sheet.cssRules);
                    } catch {
                        // Ignore unreadable stylesheets if any.
                    }
                }

                function parseRgb(raw: string): [number, number, number, number] {
                    const canvas = document.createElement("canvas");
                    canvas.width = 1;
                    canvas.height = 1;
                    const ctx = canvas.getContext("2d")!;
                    ctx.fillStyle = raw;
                    ctx.fillRect(0, 0, 1, 1);
                    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
                    return [r!, g!, b!, a! / 255];
                }
                function effectiveBackground(el: Element | null): [number, number, number] {
                    const layers: Array<[number, number, number, number]> = [];
                    let cursor: Element | null = el;
                    while (cursor) {
                        const bg = getComputedStyle(cursor).backgroundColor;
                        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") layers.unshift(parseRgb(bg));
                        cursor = cursor.parentElement;
                    }
                    let rgb: [number, number, number] = document.documentElement.classList.contains("dark") ? [16, 16, 16] : [248, 248, 250];
                    for (const [r, g, b, a] of layers) {
                        rgb = [
                            Math.round(r * a + rgb[0] * (1 - a)),
                            Math.round(g * a + rgb[1] * (1 - a)),
                            Math.round(b * a + rgb[2] * (1 - a)),
                        ];
                    }
                    return rgb;
                }
                function luminance([r, g, b]: [number, number, number]) {
                    const channel = (v: number) => {
                        const s = v / 255;
                        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
                    };
                    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
                }
                function contrastOf(el: Element) {
                    const [fr, fg, fb] = parseRgb(getComputedStyle(el).color);
                    const bg = effectiveBackground(el);
                    const l1 = luminance([fr, fg, fb]);
                    const l2 = luminance(bg);
                    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
                }

                const root = document.querySelector('[data-slot="workspace-startup-error"]')!;
                const nodes = Array.from(root.querySelectorAll("h1, p, dt, dd, button"));
                return {
                    fallbackJoined: fallbackRules.join("\n"),
                    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
                    minContrast: Math.min(...nodes.map(contrastOf)),
                };
            });

            expect(result.fallbackJoined).toContain("100vh");
            expect(result.fallbackJoined).toContain(".h-dvh");
            expect(result.fallbackJoined).toContain(".min-h-dvh");
            expect(result.fallbackJoined).toContain(".max-h-dvh");
            expect(result.fallbackJoined).toContain(".full-screen-loader-shell");
            expect(result.fallbackJoined).toContain(".full-screen-loader");
            expect(result.horizontalOverflow).toBe(false);
            expect(result.minContrast).toBeGreaterThanOrEqual(4.5);
        } finally {
            await page.close();
        }
    }
}, 30_000);
