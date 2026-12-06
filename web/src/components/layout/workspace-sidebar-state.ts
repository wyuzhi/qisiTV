import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { isCanvasEditorPath } from "@/lib/workspace-routes";

export const WORKSPACE_SIDEBAR_STORAGE_KEY = "infinite-canvas:workspace-sidebar-collapsed";
export const WORKSPACE_SIDEBAR_CHANGE_EVENT = "workspace:sidebar-collapsed-change";
export const WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY = "infinite-canvas:canvas-sidebar-open";
export const WORKSPACE_CANVAS_SIDEBAR_CHANGE_EVENT = "workspace:canvas-sidebar-open-change";
export const WORKSPACE_CANVAS_FOCUS_CHANGE_EVENT = "workspace:canvas-focus-mode-change";

type WorkspaceSidebarStorage = Pick<Storage, "getItem" | "setItem">;

let memoryCanvasSidebarOpen: boolean | null = null;
let canvasFocusModeActive = false;

function workspaceSidebarStorage(storage?: WorkspaceSidebarStorage) {
    if (storage) return storage;
    if (typeof window === "undefined") return undefined;
    try {
        return window.localStorage;
    } catch {
        return undefined;
    }
}

export function readWorkspaceSidebarCollapsed(storage?: WorkspaceSidebarStorage) {
    try {
        return workspaceSidebarStorage(storage)?.getItem(WORKSPACE_SIDEBAR_STORAGE_KEY) === "1";
    } catch {
        return false;
    }
}

export function writeWorkspaceSidebarCollapsed(collapsed: boolean, storage?: WorkspaceSidebarStorage) {
    try {
        workspaceSidebarStorage(storage)?.setItem(WORKSPACE_SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
    } catch {
        // localStorage 不可用时保留当前内存状态，不能阻断侧栏交互。
    }
}

export function publishWorkspaceSidebarCollapsed(collapsed: boolean) {
    writeWorkspaceSidebarCollapsed(collapsed);
    window.dispatchEvent(new CustomEvent(WORKSPACE_SIDEBAR_CHANGE_EVENT, { detail: { collapsed } }));
}

export function subscribeWorkspaceSidebarCollapsed(onChange: (collapsed: boolean) => void) {
    const handleChange = (event: Event) => onChange(Boolean((event as CustomEvent<{ collapsed?: boolean }>).detail?.collapsed));
    const handleStorage = (event: StorageEvent) => {
        if (event.key === WORKSPACE_SIDEBAR_STORAGE_KEY) onChange(event.newValue === "1");
    };
    window.addEventListener(WORKSPACE_SIDEBAR_CHANGE_EVENT, handleChange);
    window.addEventListener("storage", handleStorage);
    return () => {
        window.removeEventListener(WORKSPACE_SIDEBAR_CHANGE_EVENT, handleChange);
        window.removeEventListener("storage", handleStorage);
    };
}

export function canShowCanvasSidebar(pathname: string, search = "", options?: { embedded?: boolean }): boolean {
    if (!isCanvasEditorPath(pathname)) return false;
    if (options?.embedded ?? isEmbeddedRuntime()) return false;
    const params = new URLSearchParams(search);
    if (params.get("readonly") === "1" || params.get("mode") === "readonly") return false;
    if (params.get("libtvChrome") === "1") return false;
    if (params.get("fixture") === "libtv-readonly-dense") return false;
    return true;
}

export function readCanvasSidebarOpen(storage?: WorkspaceSidebarStorage) {
    try {
        const target = workspaceSidebarStorage(storage);
        if (target) {
            const raw = target.getItem(WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY);
            if (raw !== null) return raw === "1";
        }
    } catch {
        // localStorage 不可用时退回会话内内存状态。
    }
    return storage ? false : Boolean(memoryCanvasSidebarOpen);
}

export function writeCanvasSidebarOpen(open: boolean, storage?: WorkspaceSidebarStorage) {
    if (!storage) {
        memoryCanvasSidebarOpen = open;
    }
    try {
        workspaceSidebarStorage(storage)?.setItem(WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY, open ? "1" : "0");
    } catch {
        // localStorage 不可用时保留当前内存状态，不能阻断侧栏交互。
    }
}

export function publishCanvasSidebarOpen(open: boolean) {
    memoryCanvasSidebarOpen = open;
    writeCanvasSidebarOpen(open);
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(WORKSPACE_CANVAS_SIDEBAR_CHANGE_EVENT, { detail: { open } }));
    }
}

export function subscribeCanvasSidebarOpen(onChange: (open: boolean) => void) {
    if (typeof window === "undefined") return () => {};
    const handleChange = (event: Event) => {
        const next = Boolean((event as CustomEvent<{ open?: boolean }>).detail?.open);
        memoryCanvasSidebarOpen = next;
        onChange(next);
    };
    const handleStorage = (event: StorageEvent) => {
        if (event.key === WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY) {
            const next = event.newValue === "1";
            memoryCanvasSidebarOpen = next;
            onChange(next);
        }
    };
    window.addEventListener(WORKSPACE_CANVAS_SIDEBAR_CHANGE_EVENT, handleChange);
    window.addEventListener("storage", handleStorage);
    return () => {
        window.removeEventListener(WORKSPACE_CANVAS_SIDEBAR_CHANGE_EVENT, handleChange);
        window.removeEventListener("storage", handleStorage);
    };
}

export function getCanvasFocusMode() {
    return canvasFocusModeActive;
}

export function publishCanvasFocusMode(active: boolean) {
    canvasFocusModeActive = active;
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(WORKSPACE_CANVAS_FOCUS_CHANGE_EVENT, { detail: { active } }));
    }
}

export function subscribeCanvasFocusMode(onChange: (active: boolean) => void) {
    if (typeof window === "undefined") return () => {};
    const handleChange = (event: Event) => {
        const next = Boolean((event as CustomEvent<{ active?: boolean }>).detail?.active);
        canvasFocusModeActive = next;
        onChange(next);
    };
    window.addEventListener(WORKSPACE_CANVAS_FOCUS_CHANGE_EVENT, handleChange);
    return () => window.removeEventListener(WORKSPACE_CANVAS_FOCUS_CHANGE_EVENT, handleChange);
}
