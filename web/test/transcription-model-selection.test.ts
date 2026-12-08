import { describe, expect, test } from "bun:test";
import {
    buildTranscriptionPickerOptions,
    createTranscriptionCatalogLoader,
    describeTranscriptionMode,
    resolveTranscriptionModelSelection,
    type TranscriptionModelOption,
} from "@/lib/timeline/transcription-model-selection";
import { apiClient } from "@/services/api/request";
import { getTranscriptionCatalog } from "@/services/api/timeline-tasks";

describe("transcription model selection (#697)", () => {
    const cloudModels = [
        { value: "hy-asr-3.0-preview", label: "混元 ASR 3.0" },
        { value: "whisper-large-v3", label: "Whisper Large V3" },
    ];

    test("auto-selects first available cloud model when local whisper is unconfigured", () => {
        const result = resolveTranscriptionModelSelection({
            currentModel: "",
            userSelected: false,
            models: cloudModels,
            localWhisperConfigured: false,
        });
        expect(result.model).toBe("hy-asr-3.0-preview");
        expect(result.status).toBe("");
    });

    test("keeps local whisper by default when local whisper is configured", () => {
        const result = resolveTranscriptionModelSelection({
            currentModel: "",
            userSelected: false,
            models: cloudModels,
            localWhisperConfigured: true,
        });
        expect(result.model).toBe("");
        expect(result.status).toBe("");
    });

    test("preserves existing valid cloud model selection across refreshes", () => {
        const result = resolveTranscriptionModelSelection({
            currentModel: "whisper-large-v3",
            userSelected: true,
            models: cloudModels,
            localWhisperConfigured: false,
        });
        expect(result.model).toBe("whisper-large-v3");
        expect(result.status).toBe("");
    });

    test("avoids duplicating helper copy in status on auto-load and gives concise status on explicit empty refresh", () => {
        const silent = resolveTranscriptionModelSelection({
            currentModel: "",
            userSelected: false,
            models: [],
            localWhisperConfigured: false,
            explicitRefresh: false,
        });
        expect(silent.model).toBe("");
        expect(silent.status).toBe("");

        const explicit = resolveTranscriptionModelSelection({
            currentModel: "",
            userSelected: false,
            models: [],
            localWhisperConfigured: false,
            explicitRefresh: true,
        });
        expect(explicit.model).toBe("");
        expect(explicit.status).toContain("云端转写模型");
        expect(explicit.status).not.toContain("CANVAS_WHISPER_BASE_URL");
    });

    test("respects explicit user choice of local whisper without duplicating helper text", () => {
        const result = resolveTranscriptionModelSelection({
            currentModel: "",
            userSelected: true,
            models: cloudModels,
            localWhisperConfigured: false,
        });
        expect(result.model).toBe("");
        expect(result.status).toBe("");
    });

    test("labels unconfigured local whisper clearly in picker options and helper copy", () => {
        const options = buildTranscriptionPickerOptions(cloudModels, false);
        expect(options[0]).toEqual({ value: "", label: "本地 whisper.cpp（未配置）", provider: "local" });
        expect(options[1]).toEqual({ value: "hy-asr-3.0-preview", label: "混元 ASR 3.0", provider: "beeftv" });

        const helperEmpty = describeTranscriptionMode({
            model: "",
            modelsCount: 0,
            localWhisperConfigured: false,
            surface: "timeline",
        });
        expect(helperEmpty).toContain("本地 Whisper");
        expect(helperEmpty).not.toContain("CANVAS_WHISPER_BASE_URL");

        const helperWithCloud = describeTranscriptionMode({
            model: "",
            modelsCount: 1,
            localWhisperConfigured: false,
            surface: "subtitle-dialog",
        });
        expect(helperWithCloud).toContain("云端转写模型");
        expect(helperWithCloud).not.toContain("CANVAS_WHISPER_BASE_URL");
    });

    test("getTranscriptionCatalog filters audio.transcriptions models and exposes localWhisperConfigured", async () => {
        const previous = apiClient.defaults.adapter;
        apiClient.defaults.adapter = async (config) => ({
            status: 200,
            statusText: "OK",
            headers: {},
            config,
            data: {
                code: 0,
                data: {
                    localWhisperConfigured: false,
                    models: [
                        { id: "hy-asr-3.0-preview", supportedEndpointTypes: ["audio.transcriptions"] },
                        { id: "minimax-speech-2.8-hd", supportedEndpointTypes: ["audio.speech"] },
                    ],
                },
            },
        });
        try {
            const catalog = await getTranscriptionCatalog();
            expect(catalog.localWhisperConfigured).toBe(false);
            expect(catalog.models.map((item) => item.id)).toEqual(["hy-asr-3.0-preview"]);
        } finally {
            apiClient.defaults.adapter = previous;
        }
    });

    test("catalog loader resets loadingModels on close, blocks stale apply, retries after transient failure, and preserves busy status", async () => {
        let resolvePending!: (val: { models: TranscriptionModelOption[]; localWhisperConfigured: boolean }) => void;
        let seenSignal: AbortSignal | null = null;
        let attempt = 0;
        let loadingState = false;
        let busy = false;
        let appliedCount = 0;
        let lastShouldSetStatus: boolean | null = null;

        const loader = createTranscriptionCatalogLoader({
            fetchCatalog: (signal) => {
                attempt += 1;
                seenSignal = signal;
                if (attempt === 1) {
                    return new Promise((resolve) => {
                        resolvePending = resolve;
                    });
                }
                if (attempt === 2) {
                    return Promise.reject(new Error("transient network glitch"));
                }
                return Promise.resolve({ models: cloudModels, localWhisperConfigured: false });
            },
            isMounted: () => true,
            isBusy: () => busy,
            getCurrentModel: () => "",
            isUserSelected: () => false,
            onLoadingChange: (next) => { loadingState = next; },
            onClearStatusBeforeRefresh: () => {},
            onCatalogApplied: (res) => {
                appliedCount += 1;
                lastShouldSetStatus = res.shouldSetStatus;
            },
            onError: () => {},
        });

        // 1. Start loading -> loading is true (disables run/submit); close dialog mid-flight via reset().
        const firstLoad = loader.ensureLoaded();
        expect(loader.isLoading()).toBe(true);
        expect(loadingState).toBe(true);
        loader.reset();
        expect(seenSignal!.aborted).toBe(true);
        expect(loader.isLoading()).toBe(false);
        expect(loadingState).toBe(false);
        expect(loader.hasLoadedOnce()).toBe(false);

        // Late resolution from the cancelled request must be discarded.
        resolvePending({ models: cloudModels, localWhisperConfigured: false });
        expect(await firstLoad).toBe(false);
        expect(appliedCount).toBe(0);

        // 2. Transient failure on next open must NOT lock loadedOnce=true, allowing automatic retry.
        expect(await loader.ensureLoaded()).toBe(false);
        expect(loader.hasLoadedOnce()).toBe(false);
        expect(loader.isLoading()).toBe(false);

        // 3. Subsequent open retries cleanly; when busy=true, status overwrite is suppressed.
        busy = true;
        expect(await loader.ensureLoaded()).toBe(true);
        expect(loader.hasLoadedOnce()).toBe(true);
        expect(appliedCount).toBe(1);
        expect(lastShouldSetStatus).toBe(false);
    });
});
