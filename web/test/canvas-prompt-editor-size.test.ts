import { beforeEach, describe, expect, test } from "bun:test";
import { scopedLocalStorage } from "../src/lib/user-scope";
import {
    PROMPT_EDITOR_HEIGHT_STORAGE_KEY,
    PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY,
    clampPromptEditorModalSize,
    readPreferredPromptHeight,
    readPreferredPromptModalSize,
    writePreferredPromptHeight,
    writePreferredPromptModalSize,
} from "../src/lib/canvas/canvas-prompt-editor-size";

function installMemoryLocalStorage() {
    const store = new Map<string, string>();
    const storage = {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        get length() { return store.size; },
    };
    Object.defineProperty(globalThis, "window", { value: { localStorage: storage }, configurable: true });
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    return store;
}

describe("prompt editor window bounds", () => {
    test("keeps desktop minimums and leaves a viewport margin", () => {
        const viewport = { width: 1440, height: 900 };
        expect(clampPromptEditorModalSize({ width: 100, height: 100 }, viewport)).toEqual({ width: 560, height: 320 });
        expect(clampPromptEditorModalSize({ width: 2000, height: 2000 }, viewport)).toEqual({ width: 1416, height: 876 });
    });

    test("a narrow or short viewport takes precedence over desktop minimums", () => {
        expect(clampPromptEditorModalSize({ width: 1200, height: 800 }, { width: 390, height: 844 })).toEqual({ width: 366, height: 800 });
        expect(clampPromptEditorModalSize({ width: 1200, height: 800 }, { width: 844, height: 300 })).toEqual({ width: 820, height: 276 });
    });

    test("reconstrains a previously resized window after viewport shrink", () => {
        const desktop = clampPromptEditorModalSize({ width: 1200, height: 800 }, { width: 1440, height: 900 });
        const mobile = clampPromptEditorModalSize(desktop, { width: 390, height: 300 });
        expect(mobile).toEqual({ width: 366, height: 276 });
        expect(clampPromptEditorModalSize(mobile, { width: 390, height: 300 })).toEqual(mobile);
    });
});

describe("prompt editor size preference persistence", () => {
    beforeEach(() => {
        installMemoryLocalStorage();
    });

    test("persists and clears manual prompt height", () => {
        expect(readPreferredPromptHeight()).toBeNull();
        writePreferredPromptHeight(248.6);
        expect(readPreferredPromptHeight()).toBe(249);
        writePreferredPromptHeight(null);
        expect(readPreferredPromptHeight()).toBeNull();
    });

    test("ignores corrupted or non-positive stored prompt height", () => {
        scopedLocalStorage.setItem(PROMPT_EDITOR_HEIGHT_STORAGE_KEY, "not-a-number");
        expect(readPreferredPromptHeight()).toBeNull();
        scopedLocalStorage.setItem(PROMPT_EDITOR_HEIGHT_STORAGE_KEY, "-10");
        expect(readPreferredPromptHeight()).toBeNull();
    });

    test("persists and clears expanded prompt modal size", () => {
        expect(readPreferredPromptModalSize()).toBeNull();
        writePreferredPromptModalSize({ width: 960.4, height: 540.7 });
        expect(readPreferredPromptModalSize()).toEqual({ width: 960, height: 541 });
        writePreferredPromptModalSize(null);
        expect(readPreferredPromptModalSize()).toBeNull();
    });

    test("ignores corrupted modal size JSON", () => {
        scopedLocalStorage.setItem(PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY, "{broken");
        expect(readPreferredPromptModalSize()).toBeNull();
        scopedLocalStorage.setItem(PROMPT_EDITOR_MODAL_SIZE_STORAGE_KEY, "null");
        expect(readPreferredPromptModalSize()).toBeNull();
    });
});
