import { appHref } from "@/lib/app-routing";
import {
    hasDesktopAppBinding,
    isDesktopShellOrigin,
    markSecondaryDesktopWindow,
} from "@/lib/desktop-shell";
import { getDesktopAppBinding } from "@/services/desktop-runtime";
import { useThemeStore, type ThemeName } from "@/stores/use-theme-store";

export type WorkspaceWindowOpenResult = {
    status: "opened" | "focused" | "current";
    windowId?: string;
    canvasId?: string;
};

type SecondaryWindowMeta = {
    isSecondaryWindow: boolean;
    windowId?: string;
    theme?: ThemeName;
};

type MessageFeedbackLike = {
    info: (content: string) => unknown;
    error: (content: string) => unknown;
};

let cachedSecondaryMeta: SecondaryWindowMeta | null = null;
let pendingSecondaryMetaProbe: Promise<SecondaryWindowMeta | null> | null = null;

function isLoopbackHttpWindow(): boolean {
    if (typeof window === "undefined") return false;
    if (isDesktopShellOrigin(window.location) || hasDesktopAppBinding()) return false;
    const protocol = String(window.location.protocol || "").toLowerCase();
    const hostname = String(window.location.hostname || "").toLowerCase();
    return protocol === "http:" && hostname === "127.0.0.1";
}

export function isSecondaryDesktopWindow(): boolean {
    return Boolean(cachedSecondaryMeta?.isSecondaryWindow);
}

export function resetDesktopWindowStateForTests() {
    cachedSecondaryMeta = null;
    pendingSecondaryMetaProbe = null;
    markSecondaryDesktopWindow(false);
}

/**
 * Probes whether this page is hosted inside a native BeefTV secondary desktop
 * window (`127.0.0.1:<ephemeral>` loopback server). Plain browser sessions and
 * the main Wails window skip this probe completely.
 */
export async function hydrateSecondaryDesktopWindowMeta(): Promise<SecondaryWindowMeta | null> {
    if (cachedSecondaryMeta !== null) return cachedSecondaryMeta;
    if (!isLoopbackHttpWindow()) return null;
    if (pendingSecondaryMetaProbe) return pendingSecondaryMetaProbe;

    const probe = (async (): Promise<SecondaryWindowMeta | null> => {
        try {
            const response = await fetch("/__window/meta", {
                method: "GET",
                credentials: "same-origin",
                cache: "no-store",
            });
            if (!response.ok) {
                cachedSecondaryMeta = { isSecondaryWindow: false };
                markSecondaryDesktopWindow(false);
                return cachedSecondaryMeta;
            }
            const payload = (await response.json()) as {
                isSecondaryWindow?: unknown;
                windowId?: unknown;
                theme?: unknown;
            };
            const isSecondary = payload?.isSecondaryWindow === true;
            const theme: ThemeName | undefined =
                payload?.theme === "light" ? "light" : payload?.theme === "dark" ? "dark" : undefined;
            cachedSecondaryMeta = {
                isSecondaryWindow: isSecondary,
                windowId: typeof payload?.windowId === "string" ? payload.windowId : undefined,
                theme,
            };
            markSecondaryDesktopWindow(isSecondary);
            if (isSecondary && theme) {
                useThemeStore.getState().setTheme(theme);
            }
            return cachedSecondaryMeta;
        } catch {
            cachedSecondaryMeta = { isSecondaryWindow: false };
            markSecondaryDesktopWindow(false);
            return cachedSecondaryMeta;
        } finally {
            pendingSecondaryMetaProbe = null;
        }
    })();

    pendingSecondaryMetaProbe = probe;
    return probe;
}

function normalizeOpenStatus(status: unknown): WorkspaceWindowOpenResult["status"] {
    if (status === "focused" || status === "current") return status;
    return "opened";
}

export async function openWorkspaceWindow(options?: {
    path?: string;
    title?: string;
    theme?: ThemeName;
}): Promise<WorkspaceWindowOpenResult> {
    const targetPath = options?.path?.trim() || "/";
    const title = options?.title?.trim() || "";
    const theme = options?.theme ?? useThemeStore.getState().theme;

    const binding = getDesktopAppBinding();
    if (typeof binding?.OpenWorkspaceWindow === "function") {
        const result = await binding.OpenWorkspaceWindow(targetPath, title, theme);
        return {
            status: normalizeOpenStatus(result?.status),
            windowId: result?.windowId,
            canvasId: result?.canvasId,
        };
    }

    if (isSecondaryDesktopWindow() || (cachedSecondaryMeta === null && isLoopbackHttpWindow())) {
        const meta = cachedSecondaryMeta ?? (await hydrateSecondaryDesktopWindowMeta());
        if (meta?.isSecondaryWindow) {
            const response = await fetch("/__window/open", {
                method: "POST",
                credentials: "same-origin",
                headers: {
                    "Content-Type": "application/json",
                    "X-Beeftv-Window-Bridge": "1",
                },
                body: JSON.stringify({ path: targetPath, title, theme }),
            });
            const payload = (await response.json().catch(() => null)) as {
                code?: number;
                msg?: string;
                data?: WorkspaceWindowOpenResult;
            } | null;
            if (!response.ok || (payload && typeof payload.code === "number" && payload.code !== 0)) {
                throw new Error(payload?.msg || "无法打开新窗口，请稍后重试");
            }
            return {
                status: normalizeOpenStatus(payload?.data?.status),
                windowId: payload?.data?.windowId,
                canvasId: payload?.data?.canvasId,
            };
        }
    }

    if (typeof window !== "undefined") {
        window.open(appHref(targetPath), "_blank", "noopener,noreferrer");
    }
    return { status: "opened" };
}

export async function openWorkspaceWindowWithFeedback(
    options: { path?: string; title?: string; theme?: ThemeName },
    feedback: MessageFeedbackLike,
): Promise<WorkspaceWindowOpenResult | null> {
    try {
        const result = await openWorkspaceWindow(options);
        if (result.status === "focused") {
            feedback.info("该项目已在对应窗口打开，已为你切换");
        } else if (result.status === "current") {
            feedback.info("该项目已在当前窗口打开");
        }
        return result;
    } catch (error) {
        feedback.error(error instanceof Error ? error.message : "打开新窗口失败");
        return null;
    }
}

/**
 * Reports the active canvas, title, and theme for this desktop window.
 * Returns `true` when the target canvas is already open in ANOTHER active
 * desktop window (which has been focused), so the caller should step away
 * instead of competing on the same canvas autosave & Agent lock.
 */
export async function syncDesktopWindowState(state: {
    canvasId?: string;
    title?: string;
    theme?: ThemeName;
}): Promise<boolean> {
    const canvasId = state.canvasId?.trim() || "";
    const title = state.title?.trim() || "";
    const theme = state.theme ?? useThemeStore.getState().theme;

    const binding = getDesktopAppBinding();
    if (typeof binding?.SyncMainWindowState === "function") {
        try {
            return Boolean(await binding.SyncMainWindowState(canvasId, title, theme));
        } catch {
            return false;
        }
    }

    if (!isSecondaryDesktopWindow()) return false;

    try {
        const response = await fetch("/__window/state", {
            method: "POST",
            credentials: "same-origin",
            headers: {
                "Content-Type": "application/json",
                "X-Beeftv-Window-Bridge": "1",
            },
            body: JSON.stringify({ canvasId, title, theme }),
        });
        return response.status === 409;
    } catch {
        return false;
    }
}
