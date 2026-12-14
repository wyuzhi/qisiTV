import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { appChangelogZh } from "../src/components/layout/app-changelog.zh";
import {
    compareAppVersions,
    LAST_SEEN_CHANGELOG_VERSION_KEY,
    useChangelogModalStore,
} from "../src/stores/use-changelog-modal-store";

const root = resolve(import.meta.dir, "..");

function read(path: string) {
    return readFileSync(resolve(root, path), "utf8");
}

function installMemoryLocalStorage() {
    const store = new Map<string, string>();
    const storage = {
        getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        get length() { return store.size; },
    };
    Object.defineProperty(globalThis, "window", {
        value: { localStorage: storage },
        configurable: true,
        writable: true,
    });
    return store;
}

describe("desktop update & changelog data contract", () => {
    test("installed release has published notes in both the release and in-app changelogs", () => {
        const version = read("../VERSION").trim();
        expect(read("../CHANGELOG.md")).toContain(`## ${version}\n`);
        const currentEntry = appChangelogZh.find((entry) => entry.version === version);
        expect(currentEntry?.changes.length).toBeGreaterThan(0);
        expect(new Set(appChangelogZh.map((entry) => entry.version)).size).toBe(appChangelogZh.length);
        if (currentEntry?.featured) {
            expect(currentEntry.highlights?.length ?? 0).toBeGreaterThan(0);
            for (const item of currentEntry.highlights ?? []) {
                expect(item.title.trim().length).toBeGreaterThan(0);
                expect(item.summary.trim().length).toBeGreaterThan(0);
            }
        }
    });
});

describe("whats-new changelog modal store", () => {
    let storage: Map<string, string>;

    beforeEach(() => {
        storage = installMemoryLocalStorage();
        useChangelogModalStore.getState().resetForTests();
    });

    afterEach(() => {
        useChangelogModalStore.getState().resetForTests();
    });

    test("compares semantic versions accurately", () => {
        expect(compareAppVersions("v2.9.5", "v2.10.0")).toBe(-1);
        expect(compareAppVersions("v2.10.0", "2.10.0")).toBe(0);
        expect(compareAppVersions("v2.10.1", "v2.10.0")).toBe(1);
    });

    test("fresh install records current version silently without popping up", () => {
        useChangelogModalStore.getState().bootstrapForVersion("v2.10.0");
        const state = useChangelogModalStore.getState();
        expect(state.open).toBe(false);
        expect(state.unread).toBe(false);
        expect(storage.get(LAST_SEEN_CHANGELOG_VERSION_KEY)).toBe("v2.10.0");
    });

    test("upgrade to a featured release auto-opens whats-new once and marks seen on close", () => {
        storage.set(LAST_SEEN_CHANGELOG_VERSION_KEY, "v2.9.5");
        useChangelogModalStore.getState().bootstrapForVersion("v2.10.0");
        let state = useChangelogModalStore.getState();
        expect(state.open).toBe(true);
        expect(state.mode).toBe("whats-new");
        expect(state.unread).toBe(true);

        state.close("v2.10.0");
        state = useChangelogModalStore.getState();
        expect(state.open).toBe(false);
        expect(state.unread).toBe(false);
        expect(storage.get(LAST_SEEN_CHANGELOG_VERSION_KEY)).toBe("v2.10.0");

        // Re-bootstrapping same version never opens again.
        useChangelogModalStore.getState().resetForTests();
        useChangelogModalStore.getState().bootstrapForVersion("v2.10.0");
        expect(useChangelogModalStore.getState().open).toBe(false);
        expect(useChangelogModalStore.getState().unread).toBe(false);
    });

    test("upgrade to a non-featured release sets unread dot without auto-opening modal", () => {
        storage.set(LAST_SEEN_CHANGELOG_VERSION_KEY, "v2.9.2");
        useChangelogModalStore.getState().bootstrapForVersion("v2.9.3");
        const state = useChangelogModalStore.getState();
        expect(state.open).toBe(false);
        expect(state.unread).toBe(true);

        state.openChangelog("v2.9.3");
        expect(useChangelogModalStore.getState().open).toBe(true);
        expect(useChangelogModalStore.getState().unread).toBe(false);
        expect(storage.get(LAST_SEEN_CHANGELOG_VERSION_KEY)).toBe("v2.9.3");
    });

    test("pending release preview opens cleanly without clearing installed unread flag", () => {
        storage.set(LAST_SEEN_CHANGELOG_VERSION_KEY, "v2.9.2");
        useChangelogModalStore.getState().bootstrapForVersion("v2.9.3");
        useChangelogModalStore.getState().openPendingRelease({
            version: "v2.10.1",
            notes: "- 优化性能\n- 修复问题",
        });
        const state = useChangelogModalStore.getState();
        expect(state.open).toBe(true);
        expect(state.mode).toBe("pending-update");
        expect(state.pendingRelease?.version).toBe("v2.10.1");
        expect(state.unread).toBe(true);

        state.close("v2.9.3");
        expect(useChangelogModalStore.getState().open).toBe(false);
        expect(useChangelogModalStore.getState().unread).toBe(true);
    });
});
