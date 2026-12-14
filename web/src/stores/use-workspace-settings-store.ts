import { create } from "zustand";

import { getAutoDownloadGeneratedMedia, setAutoDownloadGeneratedMedia } from "@/lib/auto-download-preference";
import { persistCanvasMediaPerformanceMode, readCanvasMediaPerformanceMode } from "@/lib/canvas/canvas-performance-mode";
import { parseCanvasWheelBehavior } from "@/lib/canvas/canvas-wheel";
import {
    DEFAULT_TASK_COMPLETION_SOUND_PRESET,
    DEFAULT_TASK_COMPLETION_SOUND_VOLUME,
    getTaskCompletionSoundEnabled,
    getTaskCompletionSoundPreset,
    getTaskCompletionSoundVolume,
    normalizeTaskCompletionSoundPreset,
    normalizeTaskCompletionSoundVolume,
    setTaskCompletionSoundEnabled,
    setTaskCompletionSoundPreset,
    setTaskCompletionSoundVolume,
} from "@/lib/task-completion-sound";
import { scopedLocalStorage } from "@/lib/user-scope";
import {
    DEFAULT_CLOUD_SYNC_CONCURRENCY,
    DEFAULT_TASK_WORKER_CONCURRENCY,
    getWorkspaceSettings,
    normalizeCloseWindowBehavior,
    normalizeCloudSyncConcurrency,
    normalizeTaskWorkerConcurrency,
    patchWorkspaceSettings,
    type CloseWindowBehavior,
    type VideoDefaultAudioPreference,
    type WorkspaceAutoDownloadView,
    type WorkspacePreferences,
    type WorkspaceSettingsPatch,
    type WorkspaceSettingsSnapshot,
} from "@/services/api/workspace-settings";
import { hydrateModelConfig, withoutModelConfigAutosave } from "@/services/model-config-repository";
import { normalizeConfigSnapshot, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { useThemeStore } from "@/stores/use-theme-store";

const AGENT_FOLLOW_STORAGE_KEY = "beeftv_canvas_agent_follow";
const VIDEO_DEFAULT_AUDIO_STORAGE_KEY = "beeftv.videoDefaultAudio";
const AUTO_DOWNLOAD_UPDATES_STORAGE_KEY = "beeftv.autoDownloadUpdates";
const CLOSE_WINDOW_BEHAVIOR_STORAGE_KEY = "beeftv.closeWindowBehavior";

function readLocalAutoDownloadUpdates(): boolean {
    return scopedLocalStorage.getItem(AUTO_DOWNLOAD_UPDATES_STORAGE_KEY) !== "0";
}

function writeLocalAutoDownloadUpdates(value: boolean): void {
    scopedLocalStorage.setItem(AUTO_DOWNLOAD_UPDATES_STORAGE_KEY, value ? "1" : "0");
}

function readLocalCloseWindowBehavior(): CloseWindowBehavior {
    return normalizeCloseWindowBehavior(scopedLocalStorage.getItem(CLOSE_WINDOW_BEHAVIOR_STORAGE_KEY));
}

function writeLocalCloseWindowBehavior(value: CloseWindowBehavior): void {
    scopedLocalStorage.setItem(CLOSE_WINDOW_BEHAVIOR_STORAGE_KEY, value);
}

function readLocalVideoDefaultAudio(): VideoDefaultAudioPreference {
    const raw = scopedLocalStorage.getItem(VIDEO_DEFAULT_AUDIO_STORAGE_KEY);
    return raw === "on" || raw === "off" ? raw : "model";
}

function writeLocalVideoDefaultAudio(value: VideoDefaultAudioPreference): void {
    scopedLocalStorage.setItem(VIDEO_DEFAULT_AUDIO_STORAGE_KEY, value);
}

export function readInitialWorkspacePreferences(): WorkspacePreferences {
    const theme = useThemeStore.getState().preference;
    return {
        theme,
        taskCompletionSound: getTaskCompletionSoundEnabled(),
        taskCompletionSoundPreset: getTaskCompletionSoundPreset(),
        taskCompletionSoundVolume: getTaskCompletionSoundVolume(),
        taskWorkerConcurrency: DEFAULT_TASK_WORKER_CONCURRENCY,
        cloudSyncConcurrency: DEFAULT_CLOUD_SYNC_CONCURRENCY,
        videoDefaultAudio: readLocalVideoDefaultAudio(),
        autoDownloadEnabled: getAutoDownloadGeneratedMedia(),
        autoDownloadCustomDir: "",
        autoDownloadUpdates: readLocalAutoDownloadUpdates(),
        closeWindowBehavior: readLocalCloseWindowBehavior(),
        canvasMinimap: scopedLocalStorage.getItem("canvas:minimap") === "1",
        canvasSnapToGrid: scopedLocalStorage.getItem("canvas:snap-to-grid") === "1",
        canvasShowConnections: scopedLocalStorage.getItem("canvas:show-connections") !== "0",
        canvasWheelBehavior: parseCanvasWheelBehavior(scopedLocalStorage.getItem("canvas:wheel-behavior")),
        canvasAgentFollow: scopedLocalStorage.getItem(AGENT_FOLLOW_STORAGE_KEY) !== "0",
        canvasMediaPerformance: readCanvasMediaPerformanceMode(),
        localWhisperBaseUrl: "",
    };
}

function applyPreferencesToLocalCaches(prefs: WorkspacePreferences): void {
    if (useThemeStore.getState().preference !== prefs.theme) {
        useThemeStore.getState().setTheme(prefs.theme);
    }
    if (getTaskCompletionSoundEnabled() !== prefs.taskCompletionSound) {
        setTaskCompletionSoundEnabled(prefs.taskCompletionSound);
    }
    const nextSoundPreset = normalizeTaskCompletionSoundPreset(prefs.taskCompletionSoundPreset);
    if (getTaskCompletionSoundPreset() !== nextSoundPreset) {
        setTaskCompletionSoundPreset(nextSoundPreset);
    }
    const nextSoundVolume = normalizeTaskCompletionSoundVolume(prefs.taskCompletionSoundVolume);
    if (getTaskCompletionSoundVolume() !== nextSoundVolume) {
        setTaskCompletionSoundVolume(nextSoundVolume);
    }
    if (readLocalVideoDefaultAudio() !== prefs.videoDefaultAudio) {
        writeLocalVideoDefaultAudio(prefs.videoDefaultAudio);
    }
    if (getAutoDownloadGeneratedMedia() !== prefs.autoDownloadEnabled) {
        setAutoDownloadGeneratedMedia(prefs.autoDownloadEnabled);
    }
    const nextAutoDownloadUpdates = prefs.autoDownloadUpdates !== false;
    if (readLocalAutoDownloadUpdates() !== nextAutoDownloadUpdates) {
        writeLocalAutoDownloadUpdates(nextAutoDownloadUpdates);
    }
    const nextCloseBehavior = normalizeCloseWindowBehavior(prefs.closeWindowBehavior);
    if (readLocalCloseWindowBehavior() !== nextCloseBehavior) {
        writeLocalCloseWindowBehavior(nextCloseBehavior);
    }
    scopedLocalStorage.setItem("canvas:minimap", prefs.canvasMinimap ? "1" : "0");
    scopedLocalStorage.setItem("canvas:snap-to-grid", prefs.canvasSnapToGrid ? "1" : "0");
    scopedLocalStorage.setItem("canvas:show-connections", prefs.canvasShowConnections ? "1" : "0");
    scopedLocalStorage.setItem("canvas:wheel-behavior", prefs.canvasWheelBehavior);
    scopedLocalStorage.setItem(AGENT_FOLLOW_STORAGE_KEY, prefs.canvasAgentFollow ? "1" : "0");
    persistCanvasMediaPerformanceMode(prefs.canvasMediaPerformance);
}

function syncDefaultModelsToConfigStore(
    prevSnapshot: WorkspaceSettingsSnapshot | null,
    nextSnapshot: WorkspaceSettingsSnapshot,
): void {
    const dm = nextSnapshot.defaultModels;
    if (!dm || dm.available === false) return;
    // 首次水合由 WorkspaceBootstrapHydrator 负责权威模型配置归一化，避免用未归一化的空字段覆写默认模型。
    if (!prevSnapshot) return;
    const prevDm = prevSnapshot.defaultModels;
    const keys = ["textModel", "imageModel", "videoModel", "audioModel", "assistantModel", "mediaReviewModel"] as const;
    const changedPatch: Partial<Pick<AiConfig, typeof keys[number]>> = {};
    for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(dm, key)) continue;
        const nextVal = dm[key];
        if (typeof nextVal !== "string") continue;
        const prevVal = prevDm && prevDm.available !== false ? prevDm[key] : undefined;
        if (nextVal !== prevVal) {
            changedPatch[key] = nextVal;
        }
    }
    const changedKeys = Object.keys(changedPatch) as Array<typeof keys[number]>;
    if (changedKeys.length === 0) return;

    const cfgStore = useConfigStore.getState();
    const cur = cfgStore.config;
    const normalized = normalizeConfigSnapshot({ config: { ...cur, ...changedPatch } }).config;
    let applied = false;
    withoutModelConfigAutosave(() => {
        for (const key of changedKeys) {
            const resolved = normalized[key];
            if (cur[key] !== resolved) {
                cfgStore.updateConfig(key, resolved);
                applied = true;
                if (key === "imageModel") {
                    useCreationPreferencesStore.getState().clearRememberedModel("image");
                } else if (key === "videoModel") {
                    useCreationPreferencesStore.getState().clearRememberedModel("video");
                }
            }
        }
    });
    if (applied) {
        void hydrateModelConfig().catch(() => undefined);
    }
}

function buildOneTimeUpgradeMigrationPatch(): WorkspaceSettingsPatch | null {
    const local = readInitialWorkspacePreferences();
    const patch: WorkspaceSettingsPatch = {};
    if (local.theme !== "dark") patch.theme = local.theme;
    if (local.taskCompletionSound) patch.taskCompletionSound = true;
    if (local.taskCompletionSoundPreset && local.taskCompletionSoundPreset !== DEFAULT_TASK_COMPLETION_SOUND_PRESET) {
        patch.taskCompletionSoundPreset = local.taskCompletionSoundPreset;
    }
    if (
        local.taskCompletionSoundVolume !== undefined &&
        local.taskCompletionSoundVolume !== DEFAULT_TASK_COMPLETION_SOUND_VOLUME
    ) {
        patch.taskCompletionSoundVolume = local.taskCompletionSoundVolume;
    }
    if (local.videoDefaultAudio !== "model") patch.videoDefaultAudio = local.videoDefaultAudio;
    if (local.autoDownloadEnabled) patch.autoDownloadEnabled = true;
    if (local.canvasMinimap) patch.canvasMinimap = true;
    if (local.canvasSnapToGrid) patch.canvasSnapToGrid = true;
    if (!local.canvasShowConnections) patch.canvasShowConnections = false;
    if (local.canvasWheelBehavior !== "auto") patch.canvasWheelBehavior = local.canvasWheelBehavior;
    if (!local.canvasAgentFollow) patch.canvasAgentFollow = false;
    if (local.canvasMediaPerformance !== "auto") patch.canvasMediaPerformance = local.canvasMediaPerformance;
    return Object.keys(patch).length > 0 ? patch : null;
}

type WorkspaceSettingsStore = {
    loaded: boolean;
    revision: number;
    preferences: WorkspacePreferences;
    autoDownload: WorkspaceAutoDownloadView | null;
    backendAutoDownload: boolean;
    snapshot: WorkspaceSettingsSnapshot | null;
    applySnapshot: (snapshot: WorkspaceSettingsSnapshot, options?: { allowRevisionReset?: boolean }) => void;
    hydrateFromBackend: (signal?: AbortSignal) => Promise<WorkspaceSettingsSnapshot | null>;
    updateSettings: (patch: WorkspaceSettingsPatch) => Promise<WorkspaceSettingsSnapshot | null>;
};

let upgradeMigrationCompleted = false;

export function resetWorkspaceSettingsMigrationForTests(): void {
    upgradeMigrationCompleted = false;
}

export const useWorkspaceSettingsStore = create<WorkspaceSettingsStore>()((set, get) => ({
    loaded: false,
    revision: 0,
    preferences: readInitialWorkspacePreferences(),
    autoDownload: null,
    backendAutoDownload: false,
    snapshot: null,

    applySnapshot: (snapshot, options) => {
        const prev = get();
        if (prev.loaded && !options?.allowRevisionReset && snapshot.revision < prev.revision) {
            return;
        }
        const normalizedPrefs: WorkspacePreferences = {
            ...snapshot.preferences,
            autoDownloadUpdates: snapshot.preferences.autoDownloadUpdates !== false,
            closeWindowBehavior: normalizeCloseWindowBehavior(snapshot.preferences.closeWindowBehavior),
            taskCompletionSoundPreset: normalizeTaskCompletionSoundPreset(snapshot.preferences.taskCompletionSoundPreset),
            taskCompletionSoundVolume: normalizeTaskCompletionSoundVolume(snapshot.preferences.taskCompletionSoundVolume),
            taskWorkerConcurrency: normalizeTaskWorkerConcurrency(snapshot.preferences.taskWorkerConcurrency),
            cloudSyncConcurrency: normalizeCloudSyncConcurrency(snapshot.preferences.cloudSyncConcurrency),
        };
        const normalizedSnapshot: WorkspaceSettingsSnapshot = {
            ...snapshot,
            preferences: normalizedPrefs,
        };
        applyPreferencesToLocalCaches(normalizedPrefs);
        syncDefaultModelsToConfigStore(prev.loaded ? prev.snapshot : null, normalizedSnapshot);
        set({
            loaded: true,
            revision: normalizedSnapshot.revision,
            preferences: normalizedPrefs,
            autoDownload: normalizedSnapshot.autoDownload,
            backendAutoDownload: Boolean(normalizedSnapshot.autoDownload?.backendManaged),
            snapshot: normalizedSnapshot,
        });
    },

    hydrateFromBackend: async (signal) => {
        try {
            const snapshot = await getWorkspaceSettings(signal);
            if (signal?.aborted) return null;
            if (snapshot.revision === 0 && !upgradeMigrationCompleted) {
                const migration = buildOneTimeUpgradeMigrationPatch();
                if (!migration) {
                    upgradeMigrationCompleted = true;
                } else {
                    try {
                        const migrated = await patchWorkspaceSettings(migration, signal);
                        if (signal?.aborted) return null;
                        upgradeMigrationCompleted = true;
                        get().applySnapshot(migrated, { allowRevisionReset: true });
                        return migrated;
                    } catch {
                        if (signal?.aborted) return null;
                        // Fall through and hydrate the backend snapshot without marking migration completed.
                    }
                }
            }
            get().applySnapshot(snapshot, { allowRevisionReset: true });
            return snapshot;
        } catch {
            return null;
        }
    },

    updateSettings: async (patch) => {
        const previous = get().preferences;
        const optimistic: WorkspacePreferences = {
            ...previous,
            ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
            ...(patch.taskCompletionSound !== undefined ? { taskCompletionSound: patch.taskCompletionSound } : {}),
            ...(patch.taskCompletionSoundPreset !== undefined ? { taskCompletionSoundPreset: patch.taskCompletionSoundPreset } : {}),
            ...(patch.taskCompletionSoundVolume !== undefined
                ? { taskCompletionSoundVolume: normalizeTaskCompletionSoundVolume(patch.taskCompletionSoundVolume) }
                : {}),
            ...(patch.taskWorkerConcurrency !== undefined
                ? { taskWorkerConcurrency: normalizeTaskWorkerConcurrency(patch.taskWorkerConcurrency) }
                : {}),
            ...(patch.cloudSyncConcurrency !== undefined
                ? { cloudSyncConcurrency: normalizeCloudSyncConcurrency(patch.cloudSyncConcurrency) }
                : {}),
            ...(patch.videoDefaultAudio !== undefined ? { videoDefaultAudio: patch.videoDefaultAudio } : {}),
            ...(patch.autoDownloadEnabled !== undefined ? { autoDownloadEnabled: patch.autoDownloadEnabled } : {}),
            ...(patch.autoDownloadDirectory !== undefined ? { autoDownloadCustomDir: patch.autoDownloadDirectory } : {}),
            ...(patch.autoDownloadUpdates !== undefined ? { autoDownloadUpdates: patch.autoDownloadUpdates } : {}),
            ...(patch.closeWindowBehavior !== undefined
                ? { closeWindowBehavior: normalizeCloseWindowBehavior(patch.closeWindowBehavior) }
                : {}),
            ...(patch.canvasMinimap !== undefined ? { canvasMinimap: patch.canvasMinimap } : {}),
            ...(patch.canvasSnapToGrid !== undefined ? { canvasSnapToGrid: patch.canvasSnapToGrid } : {}),
            ...(patch.canvasShowConnections !== undefined ? { canvasShowConnections: patch.canvasShowConnections } : {}),
            ...(patch.canvasWheelBehavior !== undefined ? { canvasWheelBehavior: patch.canvasWheelBehavior } : {}),
            ...(patch.canvasAgentFollow !== undefined ? { canvasAgentFollow: patch.canvasAgentFollow } : {}),
            ...(patch.canvasMediaPerformance !== undefined ? { canvasMediaPerformance: patch.canvasMediaPerformance } : {}),
            ...(patch.localWhisperBaseUrl !== undefined ? { localWhisperBaseUrl: patch.localWhisperBaseUrl } : {}),
        };
        applyPreferencesToLocalCaches(optimistic);
        set({ preferences: optimistic });
        try {
            const saved = await patchWorkspaceSettings(patch);
            get().applySnapshot(saved);
            return saved;
        } catch {
            // Roll back optimistic state when backend rejects the update so UI stays truthful.
            applyPreferencesToLocalCaches(previous);
            set({ preferences: previous });
            return null;
        }
    },
}));
