type VoicePreviewStateListener = (playingVoiceId: string | null) => void;

export type VoicePreviewOptions = {
    speed?: number;
    onError?: (message: string) => void;
};

let activeVoiceId: string | null = null;
let activeToken = 0;
let activeListener: VoicePreviewStateListener | null = null;
let activeCleanup: (() => void) | null = null;

function notifyListener(listener: VoicePreviewStateListener | null, voiceId: string | null) {
    if (!listener) return;
    try {
        listener(voiceId);
    } catch {
        // Ignore UI callback errors after unmount
    }
}

function clampPlaybackRate(value: number): number {
    if (!Number.isFinite(value) || value <= 0) return 1;
    return Math.max(0.5, Math.min(2, Number(value.toFixed(2))));
}

export function isPlayableVoicePreviewUrl(url?: string | null): boolean {
    const trimmed = String(url || "").trim();
    return /^(https?:\/\/|blob:|data:audio\/)/i.test(trimmed);
}

export function getPlayingAudioVoiceId(): string | null {
    return activeVoiceId;
}

export function stopAudioVoicePreview(): void {
    activeToken += 1;
    const cleanup = activeCleanup;
    activeCleanup = null;
    if (cleanup) {
        try {
            cleanup();
        } catch {
            // Ignore cleanup failure
        }
    }
    const previousListener = activeListener;
    activeVoiceId = null;
    activeListener = null;
    notifyListener(previousListener, null);
}

export async function previewAudioVoice(
    voiceId: string,
    previewUrl: string,
    onStateChange?: VoicePreviewStateListener,
    options?: VoicePreviewOptions,
): Promise<boolean> {
    const normalizedVoice = String(voiceId || "").trim();
    const normalizedUrl = String(previewUrl || "").trim();
    if (!normalizedVoice || !isPlayableVoicePreviewUrl(normalizedUrl)) {
        stopAudioVoicePreview();
        if (onStateChange) notifyListener(onStateChange, null);
        return false;
    }

    // Clicking preview on the currently playing voice stops it immediately.
    if (activeVoiceId === normalizedVoice) {
        const previousListener = activeListener;
        stopAudioVoicePreview();
        if (onStateChange && onStateChange !== previousListener) {
            notifyListener(onStateChange, null);
        }
        return false;
    }

    // Switching to another voice stops the previous audio first.
    if (activeVoiceId !== null || activeCleanup !== null) {
        stopAudioVoicePreview();
    }

    const AudioCtor = (globalThis as { Audio?: typeof Audio }).Audio;
    if (typeof AudioCtor !== "function") {
        if (onStateChange) notifyListener(onStateChange, null);
        options?.onError?.("当前环境不支持音频试听");
        return false;
    }

    const token = ++activeToken;
    activeVoiceId = normalizedVoice;
    activeListener = onStateChange ?? null;
    notifyListener(activeListener, normalizedVoice);
    if (token !== activeToken) return false;

    const finishIfCurrent = (errorMessage?: string) => {
        if (token !== activeToken) return;
        activeToken += 1;
        const cleanup = activeCleanup;
        const listener = activeListener;
        activeCleanup = null;
        activeVoiceId = null;
        activeListener = null;
        if (cleanup) {
            try {
                cleanup();
            } catch {
                // Ignore cleanup failure
            }
        }
        notifyListener(listener, null);
        if (errorMessage) {
            options?.onError?.(errorMessage);
        }
    };

    const audio = new AudioCtor(normalizedUrl);
    audio.preload = "auto";
    try {
        audio.playbackRate = clampPlaybackRate(options?.speed ?? 1);
    } catch {
        // Ignore playbackRate assignment failure in restricted audio runtimes
    }

    const handleEnded = () => finishIfCurrent();
    const handleError = () => finishIfCurrent("音色试听音频加载失败，请稍后重试");
    audio.addEventListener?.("ended", handleEnded);
    audio.addEventListener?.("error", handleError);

    activeCleanup = () => {
        audio.removeEventListener?.("ended", handleEnded);
        audio.removeEventListener?.("error", handleError);
        try {
            audio.pause?.();
            audio.currentTime = 0;
        } catch {
            // Ignore pause/seek failure during teardown
        }
        try {
            // Remove the attribute instead of setting `src = ""` so browsers do not resolve an
            // empty URL against the document and fire a spurious MEDIA_ERR_SRC_NOT_SUPPORTED.
            audio.removeAttribute?.("src");
            audio.load?.();
        } catch {
            // Ignore source clear failure
        }
    };

    try {
        const result = audio.play?.();
        if (result && typeof result.then === "function") {
            await result;
        }
        return token === activeToken;
    } catch {
        finishIfCurrent("无法播放音色试听，请检查网络连接");
        return false;
    }
}
