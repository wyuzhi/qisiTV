import { create } from "zustand";

import { appChangelogZh } from "@/components/layout/app-changelog.zh";

export const LAST_SEEN_CHANGELOG_VERSION_KEY = "beeftv.lastSeenChangelogVersion";

export type ChangelogModalMode = "whats-new" | "changelog" | "pending-update";

export type PendingReleasePreview = {
    version: string;
    notes: string;
};

export function normalizeAppVersion(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return `v${trimmed.replace(/^v/i, "")}`;
}

export function compareAppVersions(a: string, b: string): number {
    const parse = (value: string) =>
        value
            .trim()
            .replace(/^v/i, "")
            .split("-")[0]
            .split(".")
            .map((part) => {
                const parsed = Number.parseInt(part, 10);
                return Number.isFinite(parsed) ? parsed : 0;
            });
    const left = parse(a);
    const right = parse(b);
    const len = Math.max(left.length, right.length, 3);
    for (let i = 0; i < len; i += 1) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
}

function readStoredSeenVersion(): string {
    if (typeof window === "undefined") return "";
    try {
        return normalizeAppVersion(window.localStorage.getItem(LAST_SEEN_CHANGELOG_VERSION_KEY) || "");
    } catch {
        return "";
    }
}

function writeStoredSeenVersion(version: string): void {
    if (typeof window === "undefined") return;
    const normalized = normalizeAppVersion(version);
    if (!normalized) return;
    try {
        window.localStorage.setItem(LAST_SEEN_CHANGELOG_VERSION_KEY, normalized);
    } catch {
        // Ignore storage quota or sandbox restrictions.
    }
}

type ChangelogModalState = {
    open: boolean;
    mode: ChangelogModalMode;
    pendingRelease: PendingReleasePreview | null;
    unread: boolean;
    bootstrappedVersion: string;
    dismissedReadyVersion: string;
    bootstrapForVersion: (rawVersion: string) => void;
    markVersionSeen: (rawVersion: string) => void;
    openWhatsNew: (rawVersion?: string) => void;
    openChangelog: (rawVersion?: string) => void;
    openPendingRelease: (preview: PendingReleasePreview) => void;
    dismissReadyPrompt: (rawVersion: string) => void;
    close: (rawVersion?: string) => void;
    resetForTests: () => void;
};

export const useChangelogModalStore = create<ChangelogModalState>((set, get) => ({
    open: false,
    mode: "changelog",
    pendingRelease: null,
    unread: false,
    bootstrappedVersion: "",
    dismissedReadyVersion: "",

    bootstrapForVersion: (rawVersion) => {
        const current = normalizeAppVersion(rawVersion);
        if (!current || get().bootstrappedVersion === current) return;
        const stored = readStoredSeenVersion();
        if (!stored) {
            // Fresh install: record installed version quietly without popping upgrade notes.
            writeStoredSeenVersion(current);
            set({ bootstrappedVersion: current, unread: false });
            return;
        }
        if (compareAppVersions(stored, current) >= 0) {
            set({ bootstrappedVersion: current, unread: false });
            return;
        }
        const entry = appChangelogZh.find((item) => normalizeAppVersion(item.version) === current);
        const shouldAutoOpen = Boolean(entry?.featured && entry.highlights?.length);
        set({
            bootstrappedVersion: current,
            unread: true,
            ...(shouldAutoOpen
                ? { open: true, mode: "whats-new" as const, pendingRelease: null }
                : {}),
        });
    },

    markVersionSeen: (rawVersion) => {
        const current = normalizeAppVersion(rawVersion);
        if (current) writeStoredSeenVersion(current);
        set({ unread: false });
    },

    openWhatsNew: (rawVersion) => {
        const current = normalizeAppVersion(rawVersion || get().bootstrappedVersion);
        if (current) writeStoredSeenVersion(current);
        set({
            open: true,
            mode: "whats-new",
            pendingRelease: null,
            unread: false,
        });
    },

    openChangelog: (rawVersion) => {
        const current = normalizeAppVersion(rawVersion || get().bootstrappedVersion);
        if (current) writeStoredSeenVersion(current);
        set({
            open: true,
            mode: "changelog",
            pendingRelease: null,
            unread: false,
        });
    },

    openPendingRelease: (preview) => {
        set({
            open: true,
            mode: "pending-update",
            pendingRelease: {
                version: normalizeAppVersion(preview.version),
                notes: preview.notes.trim(),
            },
        });
    },

    dismissReadyPrompt: (rawVersion) => {
        const normalized = normalizeAppVersion(rawVersion);
        if (!normalized) return;
        set({ dismissedReadyVersion: normalized });
    },

    close: (rawVersion) => {
        const state = get();
        if (state.mode !== "pending-update") {
            const current = normalizeAppVersion(rawVersion || state.bootstrappedVersion);
            if (current) writeStoredSeenVersion(current);
            set({ open: false, pendingRelease: null, unread: false });
            return;
        }
        set({ open: false, pendingRelease: null });
    },

    resetForTests: () => {
        set({
            open: false,
            mode: "changelog",
            pendingRelease: null,
            unread: false,
            bootstrappedVersion: "",
            dismissedReadyVersion: "",
        });
    },
}));
