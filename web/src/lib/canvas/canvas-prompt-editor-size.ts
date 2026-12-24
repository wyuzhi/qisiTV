import { scopedLocalStorage } from "@/lib/user-scope";

type Size = { width: number; height: number };

export const PROMPT_EDITOR_VIEWPORT_MARGIN = 24;
export const PROMPT_EDITOR_HEIGHT_STORAGE_KEY = "canvas:prompt-editor-height";
export const PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY = "canvas:prompt-editor-modal-size";

export function clampPromptEditorModalSize(size: Size, viewport: Size): Size {
    const maxWidth = Math.max(1, viewport.width - PROMPT_EDITOR_VIEWPORT_MARGIN);
    const maxHeight = Math.max(1, viewport.height - PROMPT_EDITOR_VIEWPORT_MARGIN);
    return {
        width: Math.min(maxWidth, Math.max(560, Math.round(size.width))),
        height: Math.min(maxHeight, Math.max(320, Math.round(size.height))),
    };
}

export function readPreferredPromptHeight(): number | null {
    const raw = scopedLocalStorage.getItem(PROMPT_EDITOR_HEIGHT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

export function writePreferredPromptHeight(height: number | null): void {
    if (height === null || !Number.isFinite(height) || height <= 0) {
        scopedLocalStorage.removeItem(PROMPT_EDITOR_HEIGHT_STORAGE_KEY);
        return;
    }
    scopedLocalStorage.setItem(PROMPT_EDITOR_HEIGHT_STORAGE_KEY, String(Math.round(height)));
}

export function readPreferredPromptModalSize(): Size | null {
    const raw = scopedLocalStorage.getItem(PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY);
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<Size>;
        if (typeof parsed.width === "number" && typeof parsed.height === "number" && Number.isFinite(parsed.width) && Number.isFinite(parsed.height) && parsed.width > 0 && parsed.height > 0) {
            return { width: Math.round(parsed.width), height: Math.round(parsed.height) };
        }
    } catch {
        // Ignore corrupted local preference values.
    }
    return null;
}

export function writePreferredPromptModalSize(size: Size | null): void {
    if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
        scopedLocalStorage.removeItem(PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY);
        return;
    }
    scopedLocalStorage.setItem(
        PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY,
        JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }),
    );
}
