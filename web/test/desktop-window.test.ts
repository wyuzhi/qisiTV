import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
    isDesktopShellRuntime,
    isMacDesktopInsetTitlebar,
    isMacDesktopInsetTitlebarActive,
    isManagedDesktopWindowOrigin,
    markSecondaryDesktopWindow,
    subscribeDesktopTitlebar,
} from "@/lib/desktop-shell";
import { isNativeDesktopRuntime } from "@/lib/runtime-mode";
import {
    hydrateSecondaryDesktopWindowMeta,
    isSecondaryDesktopWindow,
    openWorkspaceWindow,
    openWorkspaceWindowWithFeedback,
    resetDesktopWindowStateForTests,
    syncDesktopWindowState,
} from "@/services/desktop-window";
import { canUseLoopbackMediaTicket, canUseSameOriginResourceAsset } from "@/services/media-asset-url";
import { usesBrowserLocalResourceStore, usesSingleSourceLocalPersistence } from "@/services/workspace-resource-storage";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

type MockWindow = {
    location: { protocol: string; hostname: string; host: string; href: string };
    go?: { main?: { DesktopApp?: Record<string, unknown> } };
    open: ReturnType<typeof mock>;
};

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

function installMockWindow(overrides?: Partial<MockWindow>): MockWindow {
    const win: MockWindow = {
        location: { protocol: "https:", hostname: "studio.example.com", host: "studio.example.com", href: "https://studio.example.com/" },
        open: mock(() => null),
        ...overrides,
    };
    Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
    return win;
}

describe("desktop-window bridge & runtime classification", () => {
    beforeEach(() => {
        resetDesktopWindowStateForTests();
        useThemeStore.setState({ theme: "dark", preference: "dark" });
        useUserStore.setState({ storageMode: "local" });
    });

    afterEach(() => {
        resetDesktopWindowStateForTests();
        Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
        globalThis.fetch = originalFetch;
    });

    test("uses Wails DesktopApp binding in main desktop window and reports conflict", async () => {
        const openSpy = mock(async () => ({ status: "current", windowId: "main", canvasId: "ep14" }));
        const syncSpy = mock(async () => true);
        installMockWindow({
            location: { protocol: "wails:", hostname: "wails", host: "wails", href: "wails://wails/" },
            go: { main: { DesktopApp: { OpenWorkspaceWindow: openSpy, SyncMainWindowState: syncSpy } } },
        });

        const feedback = { info: mock(() => undefined), error: mock(() => undefined) };
        const result = await openWorkspaceWindowWithFeedback({ path: "/canvas/ep14", title: "雨夜追击" }, feedback);
        expect(result).toEqual({ status: "current", windowId: "main", canvasId: "ep14" });
        expect(openSpy).toHaveBeenCalledWith("/canvas/ep14", "雨夜追击", "dark");
        expect(feedback.info).toHaveBeenCalledWith("该项目已在当前窗口打开");

        const conflict = await syncDesktopWindowState({ canvasId: "ep15", title: "咖啡馆重逢", theme: "light" });
        expect(conflict).toBe(true);
        expect(syncSpy).toHaveBeenCalledWith("ep15", "咖啡馆重逢", "light");
    });

    test("classifies secondary loopback window as native single-source desktop runtime and bridges open/state", async () => {
        installMockWindow({
            location: { protocol: "http:", hostname: "127.0.0.1", host: "127.0.0.1:54321", href: "http://127.0.0.1:54321/canvas/ep14" },
        });
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            calls.push({ url, init });
            if (url === "/__window/meta") {
                return new Response(JSON.stringify({ isSecondaryWindow: true, windowId: "win-2", theme: "light" }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            if (url === "/__window/open") {
                return new Response(JSON.stringify({ code: 0, data: { status: "opened", windowId: "win-3", canvasId: "ep15" } }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            if (url === "/__window/state") {
                return new Response(JSON.stringify({ code: 409, reason: "canvas_open_in_other_window" }), { status: 409 });
            }
            return new Response("not found", { status: 404 });
        }) as unknown as typeof fetch;

        const meta = await hydrateSecondaryDesktopWindowMeta();
        expect(meta).toEqual({ isSecondaryWindow: true, windowId: "win-2", theme: "light" });
        expect(isSecondaryDesktopWindow()).toBe(true);
        expect(useThemeStore.getState().theme).toBe("light");

        // Secondary desktop windows MUST use BrowserRouter (not Wails hash routing)
        // while still using single-source Go/SQLite persistence and native media assets.
        expect(isDesktopShellRuntime()).toBe(false);
        expect(isManagedDesktopWindowOrigin()).toBe(true);
        expect(isNativeDesktopRuntime()).toBe(true);
        expect(usesBrowserLocalResourceStore()).toBe(false);
        expect(usesSingleSourceLocalPersistence()).toBe(true);
        expect(canUseSameOriginResourceAsset()).toBe(true);
        expect(canUseLoopbackMediaTicket()).toBe(true);

        const result = await openWorkspaceWindow({ path: "/canvas/ep15", title: "咖啡馆重逢" });
        expect(result).toEqual({ status: "opened", windowId: "win-3", canvasId: "ep15" });
        const openCall = calls.find((c) => c.url === "/__window/open");
        expect(openCall?.init?.method).toBe("POST");
        expect((openCall?.init?.headers as Record<string, string>)["X-Beeftv-Window-Bridge"]).toBe("1");

        const conflict = await syncDesktopWindowState({ canvasId: "ep-main", title: "主窗口项目", theme: "light" });
        expect(conflict).toBe(true);
    });

    test("surfaces server error through shared feedback helper when window limit is reached", async () => {
        installMockWindow({
            location: { protocol: "http:", hostname: "127.0.0.1", host: "127.0.0.1:54321", href: "http://127.0.0.1:54321/" },
        });
        globalThis.fetch = mock(async (input: RequestInfo | URL) => {
            if (String(input) === "/__window/meta") {
                return new Response(JSON.stringify({ isSecondaryWindow: true, windowId: "win-1", theme: "dark" }), { status: 200 });
            }
            return new Response(JSON.stringify({ code: 429, msg: "最多可同时打开 10 个独立窗口" }), { status: 429 });
        }) as unknown as typeof fetch;

        await hydrateSecondaryDesktopWindowMeta();
        const feedback = { info: mock(() => undefined), error: mock(() => undefined) };
        const result = await openWorkspaceWindowWithFeedback({ path: "/canvas/ep99" }, feedback);
        expect(result).toBeNull();
        expect(feedback.error).toHaveBeenCalledWith("最多可同时打开 10 个独立窗口");
    });

    test("falls back to window.open in plain web browsers without probing loopback", async () => {
        const win = installMockWindow();
        const fetchSpy = mock(async () => new Response("unexpected", { status: 500 }));
        globalThis.fetch = fetchSpy as unknown as typeof fetch;

        expect(await hydrateSecondaryDesktopWindowMeta()).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(isManagedDesktopWindowOrigin()).toBe(false);

        const result = await openWorkspaceWindow({ path: "/canvas/ep14" });
        expect(result).toEqual({ status: "opened" });
        expect(win.open).toHaveBeenCalledWith("https://studio.example.com/canvas/ep14", "_blank", "noopener,noreferrer");
    });

    test("enables macOS inset titlebar chrome only inside macOS desktop windows", () => {
        expect(isMacDesktopInsetTitlebar({
            location: { protocol: "wails:", hostname: "wails", host: "wails" },
            platform: "MacIntel",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        })).toBe(true);
        expect(isMacDesktopInsetTitlebar({
            location: { protocol: "wails:", hostname: "wails", host: "wails" },
            platform: "Win32",
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        })).toBe(false);
        expect(isMacDesktopInsetTitlebar({
            location: { protocol: "https:", hostname: "beeftv.cn", host: "beeftv.cn" },
            desktopApp: undefined,
            platform: "MacIntel",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        })).toBe(false);
    });

    test("notifies desktop titlebar subscribers when a secondary macOS window activates late", () => {
        const previousDocument = globalThis.document;
        const previousNavigator = globalThis.navigator;
        const dataset: Record<string, string | undefined> = {};
        Object.defineProperty(globalThis, "document", {
            value: { documentElement: { dataset } },
            configurable: true,
            writable: true,
        });
        Object.defineProperty(globalThis, "navigator", {
            value: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
            configurable: true,
            writable: true,
        });
        installMockWindow({
            location: { protocol: "http:", hostname: "127.0.0.1", host: "127.0.0.1:54321", href: "http://127.0.0.1:54321/" },
        });
        const notifications: boolean[] = [];
        const unsubscribe = subscribeDesktopTitlebar(() => {
            notifications.push(isMacDesktopInsetTitlebarActive());
        });
        try {
            expect(isMacDesktopInsetTitlebarActive()).toBe(false);
            markSecondaryDesktopWindow(true);
            expect(dataset.desktopTitlebar).toBe("mac-inset");
            expect(isMacDesktopInsetTitlebarActive()).toBe(true);
            expect(notifications).toEqual([true]);

            markSecondaryDesktopWindow(false);
            expect(dataset.desktopTitlebar).toBeUndefined();
            expect(isMacDesktopInsetTitlebarActive()).toBe(false);
            expect(notifications).toEqual([true, false]);
        } finally {
            unsubscribe();
            Object.defineProperty(globalThis, "document", { value: previousDocument, configurable: true, writable: true });
            Object.defineProperty(globalThis, "navigator", { value: previousNavigator, configurable: true, writable: true });
        }
    });
});
