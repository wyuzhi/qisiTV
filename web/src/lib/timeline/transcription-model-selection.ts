export type TranscriptionModelOption = {
    value: string;
    label: string;
};

export type TranscriptionSelectionInput = {
    currentModel: string;
    userSelected: boolean;
    models: ReadonlyArray<TranscriptionModelOption>;
    localWhisperConfigured: boolean;
    explicitRefresh?: boolean;
};

export type TranscriptionSelectionResult = {
    model: string;
    status: string;
};

/**
 * Resolve the effective transcription model after fetching the available cloud
 * catalog. When local Whisper is not configured and at least one cloud model is
 * available, default-select the first cloud model unless the user explicitly
 * picked local mode.
 *
 * Notice that the mode helper line beneath the picker already renders clear
 * guidance when local Whisper is unconfigured, so we avoid duplicating the same
 * guidance in `role="status"` and only emit a concise refresh feedback message
 * on explicit manual refreshes with no cloud models.
 */
export function resolveTranscriptionModelSelection({
    currentModel,
    userSelected,
    models,
    localWhisperConfigured,
    explicitRefresh = false,
}: TranscriptionSelectionInput): TranscriptionSelectionResult {
    const hasCurrentCloud = Boolean(currentModel) && models.some((item) => item.value === currentModel);
    if (hasCurrentCloud) {
        return { model: currentModel, status: "" };
    }
    if (userSelected && currentModel === "") {
        return {
            model: "",
            status: explicitRefresh && models.length === 0
                ? (localWhisperConfigured ? "当前连接没有可用的云端转写模型，已默认使用本地 Whisper 服务" : "当前连接没有可用的云端转写模型")
                : "",
        };
    }
    if (!localWhisperConfigured && models.length > 0) {
        return { model: models[0].value, status: "" };
    }
    if (localWhisperConfigured) {
        return {
            model: "",
            status: explicitRefresh && models.length === 0 ? "当前连接没有可用的云端转写模型，已默认使用本地 Whisper 服务" : "",
        };
    }
    return {
        model: "",
        status: explicitRefresh ? "当前连接没有可用的云端转写模型" : "",
    };
}

export function buildTranscriptionPickerOptions(
    models: ReadonlyArray<TranscriptionModelOption>,
    localWhisperConfigured: boolean | null,
): Array<{ value: string; label: string; provider: string }> {
    const localLabel = localWhisperConfigured === false ? "本地 whisper.cpp（未配置）" : "本地 whisper.cpp";
    return [
        { value: "", label: localLabel, provider: "local" },
        ...models.map((item) => ({ ...item, provider: "beeftv" })),
    ];
}

export function describeTranscriptionMode({
    model,
    modelsCount,
    localWhisperConfigured,
    surface,
}: {
    model: string;
    modelsCount: number;
    localWhisperConfigured: boolean | null;
    surface: "subtitle-dialog" | "timeline";
}): string {
    if (model) {
        return surface === "timeline"
            ? "使用云端模型转写并按所选模型计费，结果自动对齐当前片段时间。"
            : "音频会上传至云端并按模型计费，转写将替换当前草稿。";
    }
    if (localWhisperConfigured === false) {
        if (modelsCount > 0) {
            return "本地 Whisper 暂未配置，可切换到上方云端转写模型，或参考使用文档配置本地 Whisper 服务。";
        }
        return "暂未配置本地 Whisper 服务：请连接 BeefTV 使用云端转写模型，或参考使用文档配置本地 Whisper 服务。";
    }
    return surface === "timeline"
        ? "默认使用本地 whisper.cpp 识别，音视频不上传，支持 ⌘/Ctrl+Z 撤销。"
        : "使用本地 whisper.cpp 识别，音视频不出本机；转写结果会替换当前字幕草稿。";
}

export type TranscriptionCatalogLoaderCallbacks = {
    fetchCatalog: (signal: AbortSignal) => Promise<{
        models: TranscriptionModelOption[];
        localWhisperConfigured: boolean;
    }>;
    isMounted: () => boolean;
    isBusy: () => boolean;
    getCurrentModel: () => string;
    isUserSelected: () => boolean;
    onLoadingChange: (loading: boolean) => void;
    onClearStatusBeforeRefresh: () => void;
    onCatalogApplied: (result: {
        models: TranscriptionModelOption[];
        localWhisperConfigured: boolean;
        model: string;
        status: string;
        shouldSetStatus: boolean;
    }) => void;
    onError: (error: unknown, options: { silentOnError: boolean; shouldSetStatus: boolean }) => void;
};

export type TranscriptionCatalogLoader = {
    isLoading: () => boolean;
    hasLoadedOnce: () => boolean;
    refresh: (options?: { silentOnError?: boolean }) => Promise<boolean>;
    ensureLoaded: () => Promise<boolean>;
    reset: () => void;
    dispose: () => void;
};

export function createTranscriptionCatalogLoader(
    callbacks: TranscriptionCatalogLoaderCallbacks,
): TranscriptionCatalogLoader {
    let requestSeq = 0;
    let controller: AbortController | null = null;
    let loading = false;
    let loadedOnce = false;

    const setLoading = (next: boolean) => {
        if (loading === next) return;
        loading = next;
        callbacks.onLoadingChange(next);
    };

    const refresh = async ({ silentOnError = false }: { silentOnError?: boolean } = {}): Promise<boolean> => {
        const request = ++requestSeq;
        controller?.abort();
        const nextController = new AbortController();
        controller = nextController;
        setLoading(true);
        if (!silentOnError && !callbacks.isBusy()) {
            callbacks.onClearStatusBeforeRefresh();
        }
        try {
            const catalog = await callbacks.fetchCatalog(nextController.signal);
            if (!callbacks.isMounted() || request !== requestSeq) return false;
            loadedOnce = true;
            const resolved = resolveTranscriptionModelSelection({
                currentModel: callbacks.getCurrentModel(),
                userSelected: callbacks.isUserSelected(),
                models: catalog.models,
                localWhisperConfigured: catalog.localWhisperConfigured,
                explicitRefresh: !silentOnError,
            });
            callbacks.onCatalogApplied({
                models: catalog.models,
                localWhisperConfigured: catalog.localWhisperConfigured,
                model: resolved.model,
                status: resolved.status,
                shouldSetStatus: !callbacks.isBusy(),
            });
            return true;
        } catch (error) {
            if (!callbacks.isMounted() || request !== requestSeq || nextController.signal.aborted) {
                return false;
            }
            callbacks.onError(error, {
                silentOnError,
                shouldSetStatus: !callbacks.isBusy(),
            });
            return false;
        } finally {
            if (request === requestSeq) {
                if (controller === nextController) controller = null;
                if (callbacks.isMounted()) {
                    setLoading(false);
                } else {
                    loading = false;
                }
            }
        }
    };

    return {
        isLoading: () => loading,
        hasLoadedOnce: () => loadedOnce,
        refresh,
        ensureLoaded: () => {
            if (loadedOnce || loading) return Promise.resolve(false);
            return refresh({ silentOnError: true });
        },
        reset: () => {
            requestSeq++;
            controller?.abort();
            controller = null;
            loadedOnce = false;
            setLoading(false);
        },
        dispose: () => {
            requestSeq++;
            controller?.abort();
            controller = null;
            loading = false;
        },
    };
}
