import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { getAutoDownloadGeneratedMedia } from "../src/lib/auto-download-preference";
import { getTaskCompletionSoundEnabled, getTaskCompletionSoundPreset, getTaskCompletionSoundVolume } from "../src/lib/task-completion-sound";
import { scopedLocalStorage } from "../src/lib/user-scope";
import { isApplyingExternalModelConfig } from "../src/services/model-config-repository";
import * as browserWorkspace from "../src/services/browser-workspace";
import { apiClient } from "../src/services/api/request";
import type { WorkspaceSettingsSnapshot } from "../src/services/api/workspace-settings";
import { useConfigStore } from "../src/stores/use-config-store";
import { useCreationPreferencesStore } from "../src/stores/use-creation-preferences-store";
import { useThemeStore } from "../src/stores/use-theme-store";
import { useWorkspaceSettingsStore } from "../src/stores/use-workspace-settings-store";

function createMemoryStorage(): Storage {
    const store = new Map<string, string>();
    return {
        get length() {
            return store.size;
        },
        clear() {
            store.clear();
        },
        getItem(key: string) {
            return store.get(key) ?? null;
        },
        key(index: number) {
            return Array.from(store.keys())[index] ?? null;
        },
        removeItem(key: string) {
            store.delete(key);
        },
        setItem(key: string, value: string) {
            store.set(key, String(value));
        },
    };
}

function makeSnapshot(revision: number, overrides?: Partial<WorkspaceSettingsSnapshot["preferences"]>): WorkspaceSettingsSnapshot {
    return {
        revision,
        preferences: {
            theme: "light",
            taskCompletionSound: true,
            taskCompletionSoundPreset: "glass",
            taskCompletionSoundVolume: 65,
            taskWorkerConcurrency: 36,
            videoDefaultAudio: "on",
            autoDownloadEnabled: true,
            autoDownloadCustomDir: "",
            canvasMinimap: true,
            canvasSnapToGrid: true,
            canvasShowConnections: false,
            canvasWheelBehavior: "pan",
            canvasAgentFollow: false,
            canvasMediaPerformance: "performance",
            ...overrides,
        },
        autoDownload: {
            enabled: true,
            directory: "/tmp/downloads",
            defaultDirectory: "/tmp/downloads",
            available: true,
            backendManaged: true,
        },
        networkProxy: {
            mode: "system",
            effectiveMode: "system",
            autoConfigOnly: false,
        },
        canvasDocumentLimitMB: 256,
        defaultModels: {
            available: true,
            videoModel: "beeftv::seedance-2.0",
            assistantModel: "",
        },
    };
}

describe("useWorkspaceSettingsStore", () => {
    const initialStoreState = useWorkspaceSettingsStore.getState();
    const initialTheme = useThemeStore.getState().preference;
    const initialConfig = useConfigStore.getState().config;
    const initialCreationPrefs = useCreationPreferencesStore.getState().preferences;
    const initialVideoModel = initialConfig.videoModel;
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;

    beforeEach(() => {
        const storage = createMemoryStorage();
        (globalThis as Record<string, unknown>).localStorage = storage;
        (globalThis as Record<string, unknown>).window = {
            localStorage: storage,
            dispatchEvent: () => true,
            addEventListener: () => {},
            removeEventListener: () => {},
        };
    });

    afterEach(() => {
        useWorkspaceSettingsStore.setState({
            loaded: initialStoreState.loaded,
            revision: initialStoreState.revision,
            preferences: initialStoreState.preferences,
            autoDownload: initialStoreState.autoDownload,
            backendAutoDownload: initialStoreState.backendAutoDownload,
            snapshot: initialStoreState.snapshot,
        });
        useThemeStore.getState().setTheme(initialTheme);
        useConfigStore.setState({ config: initialConfig });
        useCreationPreferencesStore.setState({ preferences: initialCreationPrefs });
        (globalThis as Record<string, unknown>).window = originalWindow;
        (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
    });

    test("browser canvas preferences persist on this device without an engine", async () => {
        const workspace = spyOn(browserWorkspace, "isBrowserWorkspace").mockReturnValue(true);
        try {
            const store = useWorkspaceSettingsStore.getState;
            await store().hydrateFromBackend();
            const saved = await store().updateSettings({ canvasShowConnections: false, canvasMinimap: true });
            expect(saved?.autoDownload.backendManaged).toBe(false);
            expect(scopedLocalStorage.getItem("canvas:show-connections")).toBe("0");
            expect(scopedLocalStorage.getItem("canvas:minimap")).toBe("1");
            const reloaded = await store().hydrateFromBackend();
            expect(reloaded?.preferences.canvasShowConnections).toBe(false);
            expect(reloaded?.preferences.canvasMinimap).toBe(true);
            expect(await store().updateSettings({ networkProxyMode: "direct" })).toBeNull();
        } finally {
            workspace.mockRestore();
        }
    });

    test("applySnapshot syncs all local caches, default models, and ignores stale revisions", () => {
        useWorkspaceSettingsStore.setState({ loaded: false, revision: 0 });
        const snap = makeSnapshot(3);
        useWorkspaceSettingsStore.getState().applySnapshot(snap);

        const state = useWorkspaceSettingsStore.getState();
        expect(state.loaded).toBe(true);
        expect(state.revision).toBe(3);
        expect(state.backendAutoDownload).toBe(true);
        expect(state.preferences.videoDefaultAudio).toBe("on");
        expect(useThemeStore.getState().preference).toBe("light");
        expect(getTaskCompletionSoundEnabled()).toBe(true);
        expect(getTaskCompletionSoundPreset()).toBe("glass");
        expect(getTaskCompletionSoundVolume()).toBe(65);
        expect(state.preferences.taskWorkerConcurrency).toBe(36);
        expect(getAutoDownloadGeneratedMedia()).toBe(true);
        expect(scopedLocalStorage.getItem("canvas:minimap")).toBe("1");
        expect(scopedLocalStorage.getItem("canvas:snap-to-grid")).toBe("1");
        expect(scopedLocalStorage.getItem("canvas:show-connections")).toBe("0");
        expect(scopedLocalStorage.getItem("canvas:wheel-behavior")).toBe("pan");
        expect(scopedLocalStorage.getItem("beeftv_canvas_agent_follow")).toBe("0");
        // Initial hydration must NOT clobber already-normalized default models in useConfigStore.
        expect(useConfigStore.getState().config.videoModel).toBe(initialVideoModel);

        // Stale revision must not overwrite newer snapshot unless allowRevisionReset (SSE ready after restart).
        useWorkspaceSettingsStore.getState().applySnapshot(makeSnapshot(2, { theme: "dark", videoDefaultAudio: "off" }));
        expect(useWorkspaceSettingsStore.getState().revision).toBe(3);
        expect(useWorkspaceSettingsStore.getState().preferences.videoDefaultAudio).toBe("on");
        expect(useThemeStore.getState().preference).toBe("light");

        useWorkspaceSettingsStore.getState().applySnapshot(makeSnapshot(1, { theme: "dark", videoDefaultAudio: "off", taskCompletionSoundVolume: 0, taskWorkerConcurrency: 0 }), { allowRevisionReset: true });
        expect(useWorkspaceSettingsStore.getState().revision).toBe(1);
        expect(useWorkspaceSettingsStore.getState().preferences.videoDefaultAudio).toBe("off");
        expect(useThemeStore.getState().preference).toBe("dark");
        expect(getTaskCompletionSoundVolume()).toBe(0);
        expect(useWorkspaceSettingsStore.getState().preferences.taskWorkerConcurrency).toBe(24);
    });

    test("live defaultModels delta preserves auto-selected video/image models on empty strings while clearing assistantModel inside withoutModelConfigAutosave", () => {
        useConfigStore.getState().updateConfig("assistantModel", "beeftv::gpt-4o");
        useConfigStore.getState().updateConfig("videoModel", "beeftv::seedance-2.0");
        let observedExternalFlag = false;
        const unsub = useConfigStore.subscribe(() => {
            if (isApplyingExternalModelConfig()) {
                observedExternalFlag = true;
            }
        });
        try {
            useWorkspaceSettingsStore.setState({ loaded: false, revision: 0, snapshot: null });
            const initialSnap: WorkspaceSettingsSnapshot = {
                ...makeSnapshot(1),
                defaultModels: {
                    available: true,
                    textModel: "",
                    imageModel: "",
                    videoModel: "",
                    audioModel: "",
                    assistantModel: "beeftv::gpt-4o",
                    mediaReviewModel: "",
                },
            };
            // Initial hydration with empty videoModel/imageModel must NOT wipe normalized useConfigStore values.
            useWorkspaceSettingsStore.getState().applySnapshot(initialSnap);
            expect(useConfigStore.getState().config.videoModel).toBe("beeftv::seedance-2.0");
            expect(useConfigStore.getState().config.assistantModel).toBe("beeftv::gpt-4o");

            // Live SSE update clearing assistantModel -> "" clears assistantModel inside withoutModelConfigAutosave,
            // while leaving untouched videoModel intact.
            const liveSnap: WorkspaceSettingsSnapshot = {
                ...initialSnap,
                revision: 2,
                defaultModels: {
                    ...initialSnap.defaultModels,
                    assistantModel: "",
                },
            };
            useWorkspaceSettingsStore.getState().applySnapshot(liveSnap);
            expect(useConfigStore.getState().config.assistantModel).toBe("");
            expect(useConfigStore.getState().config.videoModel).toBe("beeftv::seedance-2.0");
            expect(observedExternalFlag).toBe(true);

            // Live SSE defaultModels change for imageModel/videoModel updates useConfigStore and clears sticky remembered canvas models.
            useConfigStore.setState({
                config: {
                    ...useConfigStore.getState().config,
                    imageModel: "beeftv::seedream-5.0",
                    videoModel: "beeftv::seedance-2.0",
                    channels: [
                        {
                            id: "beeftv",
                            name: "BeefTV",
                            baseUrl: "https://beeftv.cn/v1",
                            apiKey: "k",
                            apiFormat: "openai",
                            models: ["seedream-5.0", "seedream-5.5", "seedance-2.0", "happy-wan"],
                            modelProfiles: [
                                { model: "seedream-5.0", capability: "image" },
                                { model: "seedream-5.5", capability: "image" },
                                { model: "seedance-2.0", capability: "video" },
                                { model: "happy-wan", capability: "video" },
                            ],
                            enabled: true,
                        },
                    ],
                    models: ["beeftv::seedream-5.0", "beeftv::seedream-5.5", "beeftv::seedance-2.0", "beeftv::happy-wan"],
                },
            });
            useCreationPreferencesStore.setState({
                preferences: {
                    image: { model: "beeftv::seedream-5.0", count: "2" },
                    video: { model: "beeftv::seedance-2.0" },
                    videoByModel: { "beeftv::seedance-2.0": { seconds: "5" } },
                },
            });
            useWorkspaceSettingsStore.getState().applySnapshot({
                ...liveSnap,
                revision: 3,
                defaultModels: {
                    ...liveSnap.defaultModels,
                    imageModel: "beeftv::seedream-5.5",
                    videoModel: "beeftv::happy-wan",
                },
            });
            expect(useConfigStore.getState().config.imageModel).toBe("beeftv::seedream-5.5");
            expect(useConfigStore.getState().config.videoModel).toBe("beeftv::happy-wan");
            expect(useCreationPreferencesStore.getState().preferences.image?.model).toBeUndefined();
            expect(useCreationPreferencesStore.getState().preferences.image?.count).toBe("2");
            expect(useCreationPreferencesStore.getState().preferences.video?.model).toBeUndefined();
            expect(useCreationPreferencesStore.getState().preferences.videoByModel?.["beeftv::seedance-2.0"]?.seconds).toBe("5");

            // Delayed SSE echo where useConfigStore already has the target default model must NOT clobber
            // a model the user newly selected inside the canvas after closing Settings.
            useConfigStore.getState().updateConfig("imageModel", "beeftv::seedream-5.0");
            useCreationPreferencesStore.getState().rememberImageSettings({ model: "beeftv::seedream-5.5", count: "3" });
            useWorkspaceSettingsStore.getState().applySnapshot({
                ...liveSnap,
                revision: 4,
                defaultModels: {
                    ...liveSnap.defaultModels,
                    imageModel: "beeftv::seedream-5.0",
                    videoModel: "beeftv::happy-wan",
                },
            });
            expect(useConfigStore.getState().config.imageModel).toBe("beeftv::seedream-5.0");
            expect(useCreationPreferencesStore.getState().preferences.image?.model).toBe("beeftv::seedream-5.5");
            expect(useCreationPreferencesStore.getState().preferences.image?.count).toBe("3");
        } finally {
            unsub();
        }
    });

    test("failed updateSettings rolls back optimistic preferences and local caches", async () => {
        const origPatch = apiClient.patch;
        useWorkspaceSettingsStore.setState({ loaded: false, revision: 0 });
        useWorkspaceSettingsStore.getState().applySnapshot(makeSnapshot(1, {
            autoDownloadEnabled: false,
            videoDefaultAudio: "model",
            theme: "dark",
            taskWorkerConcurrency: 24,
        }));
        apiClient.patch = (() => Promise.reject(new Error("network down"))) as typeof apiClient.patch;
        try {
            const result = await useWorkspaceSettingsStore.getState().updateSettings({
                autoDownloadEnabled: true,
                videoDefaultAudio: "on",
                theme: "light",
                taskWorkerConcurrency: 60,
            });
            expect(result).toBeNull();
            expect(useWorkspaceSettingsStore.getState().preferences.autoDownloadEnabled).toBe(false);
            expect(useWorkspaceSettingsStore.getState().preferences.videoDefaultAudio).toBe("model");
            expect(useWorkspaceSettingsStore.getState().preferences.theme).toBe("dark");
            expect(useWorkspaceSettingsStore.getState().preferences.taskWorkerConcurrency).toBe(24);
            expect(getAutoDownloadGeneratedMedia()).toBe(false);
            expect(useThemeStore.getState().preference).toBe("dark");
        } finally {
            apiClient.patch = origPatch;
        }
    });
});
