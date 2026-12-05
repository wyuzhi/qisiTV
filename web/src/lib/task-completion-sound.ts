import { onStorageNamespaceChange, scopedLocalStorage } from "@/lib/user-scope";

export const TASK_COMPLETION_SOUND_ENABLED_KEY = "beeftv.taskCompletionSoundEnabled";
export const TASK_COMPLETION_SOUND_PRESET_KEY = "beeftv.taskCompletionSoundPreset";
export const TASK_COMPLETION_SOUND_VOLUME_KEY = "beeftv.taskCompletionSoundVolume";
export const SOUND_NOTIFIED_TASK_IDS_SESSION_KEY = "beeftv.soundNotifiedTaskIds";
export const TASK_COMPLETION_CHIME_THROTTLE_MS = 1500;

export type TaskCompletionSoundPreset = "chime" | "glass" | "marimba" | "chord" | "bubble" | "bell";

export const DEFAULT_TASK_COMPLETION_SOUND_PRESET: TaskCompletionSoundPreset = "chime";
export const DEFAULT_TASK_COMPLETION_SOUND_VOLUME = 80;

export const TASK_COMPLETION_SOUND_PRESETS: ReadonlyArray<{
    value: TaskCompletionSoundPreset;
    label: string;
    description: string;
}> = [
    { value: "chime", label: "清脆双音", description: "温和明亮的双音提示" },
    { value: "glass", label: "水晶铃声", description: "清透利落的玻璃泛音" },
    { value: "marimba", label: "木琴三连", description: "轻快温暖的上行三音" },
    { value: "chord", label: "暖调和弦", description: "舒缓柔和的分解和弦" },
    { value: "bubble", label: "水滴气泡", description: "灵动轻巧的清脆弹出音" },
    { value: "bell", label: "风铃轻响", description: "悠扬清雅的高音风铃" },
];

const VALID_SOUND_PRESETS = new Set<string>(TASK_COMPLETION_SOUND_PRESETS.map((item) => item.value));

export function normalizeTaskCompletionSoundPreset(raw: unknown): TaskCompletionSoundPreset {
    if (typeof raw === "string") {
        const normalized = raw.trim().toLowerCase();
        if (VALID_SOUND_PRESETS.has(normalized)) {
            return normalized as TaskCompletionSoundPreset;
        }
    }
    return DEFAULT_TASK_COMPLETION_SOUND_PRESET;
}

export function normalizeTaskCompletionSoundVolume(raw: unknown): number {
    if (typeof raw === "number" && Number.isFinite(raw)) {
        return Math.min(100, Math.max(0, Math.round(raw)));
    }
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed !== "") {
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed)) {
                return Math.min(100, Math.max(0, Math.round(parsed)));
            }
        }
    }
    return DEFAULT_TASK_COMPLETION_SOUND_VOLUME;
}

export function soundGainScaleForVolume(volume: number): number {
    const normalized = normalizeTaskCompletionSoundVolume(volume);
    if (normalized <= 0) return 0;
    return normalized / DEFAULT_TASK_COMPLETION_SOUND_VOLUME;
}

const MAX_TRACKED_TASK_IDS = 500;
const inMemoryNotifiedTaskIds = new Set<string>();
const changeListeners = new Set<() => void>();

let lastChimeAtMs = 0;

export type MinimalAudioParam = {
    value: number;
    setValueAtTime?: (value: number, startTime: number) => void;
    linearRampToValueAtTime?: (value: number, endTime: number) => void;
    exponentialRampToValueAtTime?: (value: number, endTime: number) => void;
};

export type MinimalOscillatorNode = {
    type: OscillatorType;
    frequency: MinimalAudioParam;
    connect: (destination: unknown) => void;
    start: (when?: number) => void;
    stop: (when?: number) => void;
    onended?: (() => void) | null;
};

export type MinimalGainNode = {
    gain: MinimalAudioParam;
    connect: (destination: unknown) => void;
};

export type MinimalAudioContext = {
    currentTime: number;
    state?: string;
    destination: unknown;
    resume?: () => Promise<void>;
    close?: () => Promise<void> | void;
    createOscillator: () => MinimalOscillatorNode;
    createGain: () => MinimalGainNode;
};

export type AudioContextConstructor = new () => MinimalAudioContext;

type ChimeNoteSpec = {
    frequencyHz: number;
    endFrequencyHz?: number;
    offsetSec: number;
    durationSec: number;
    peakGain: number;
    wave?: OscillatorType;
    attackSec?: number;
};

const SOUND_PRESET_NOTES: Record<TaskCompletionSoundPreset, readonly ChimeNoteSpec[]> = {
    chime: [
        { frequencyHz: 587.33, offsetSec: 0, durationSec: 0.14, peakGain: 0.1, wave: "sine" },
        { frequencyHz: 880, offsetSec: 0.11, durationSec: 0.22, peakGain: 0.12, wave: "sine" },
    ],
    glass: [
        { frequencyHz: 1318.51, offsetSec: 0, durationSec: 0.16, peakGain: 0.085, wave: "sine", attackSec: 0.008 },
        { frequencyHz: 1975.53, offsetSec: 0.015, durationSec: 0.2, peakGain: 0.045, wave: "sine", attackSec: 0.008 },
        { frequencyHz: 2637.02, offsetSec: 0.085, durationSec: 0.26, peakGain: 0.032, wave: "sine", attackSec: 0.01 },
    ],
    marimba: [
        { frequencyHz: 523.25, offsetSec: 0, durationSec: 0.12, peakGain: 0.11, wave: "triangle", attackSec: 0.008 },
        { frequencyHz: 659.25, offsetSec: 0.085, durationSec: 0.13, peakGain: 0.11, wave: "triangle", attackSec: 0.008 },
        { frequencyHz: 783.99, offsetSec: 0.17, durationSec: 0.2, peakGain: 0.12, wave: "triangle", attackSec: 0.008 },
    ],
    chord: [
        { frequencyHz: 523.25, offsetSec: 0, durationSec: 0.34, peakGain: 0.075, wave: "sine", attackSec: 0.018 },
        { frequencyHz: 783.99, offsetSec: 0.06, durationSec: 0.32, peakGain: 0.07, wave: "sine", attackSec: 0.018 },
        { frequencyHz: 987.77, offsetSec: 0.12, durationSec: 0.3, peakGain: 0.06, wave: "sine", attackSec: 0.018 },
        { frequencyHz: 1046.5, offsetSec: 0.18, durationSec: 0.32, peakGain: 0.08, wave: "sine", attackSec: 0.018 },
    ],
    bubble: [
        { frequencyHz: 698.46, endFrequencyHz: 1046.5, offsetSec: 0, durationSec: 0.09, peakGain: 0.1, wave: "sine", attackSec: 0.006 },
        { frequencyHz: 1174.66, endFrequencyHz: 1567.98, offsetSec: 0.075, durationSec: 0.14, peakGain: 0.095, wave: "sine", attackSec: 0.006 },
    ],
    bell: [
        { frequencyHz: 880, offsetSec: 0, durationSec: 0.24, peakGain: 0.085, wave: "sine", attackSec: 0.012 },
        { frequencyHz: 1318.51, offsetSec: 0.12, durationSec: 0.32, peakGain: 0.095, wave: "sine", attackSec: 0.012 },
        { frequencyHz: 1760, offsetSec: 0.12, durationSec: 0.34, peakGain: 0.04, wave: "sine", attackSec: 0.012 },
    ],
};

function notifySoundPreferenceListeners(): void {
    for (const listener of changeListeners) {
        try {
            listener();
        } catch {
            // Ignore listener failures so setting changes remain non-blocking.
        }
    }
}

export function onTaskCompletionSoundChange(listener: () => void): () => void {
    changeListeners.add(listener);
    const unsubscribeNamespace = onStorageNamespaceChange(listener);
    return () => {
        changeListeners.delete(listener);
        unsubscribeNamespace();
    };
}

export function getTaskCompletionSoundEnabled(): boolean {
    const raw = scopedLocalStorage.getItem(TASK_COMPLETION_SOUND_ENABLED_KEY);
    return raw === "true" || raw === "1";
}

export function setTaskCompletionSoundEnabled(enabled: boolean): void {
    scopedLocalStorage.setItem(TASK_COMPLETION_SOUND_ENABLED_KEY, enabled ? "true" : "false");
    notifySoundPreferenceListeners();
}

export function getTaskCompletionSoundPreset(): TaskCompletionSoundPreset {
    return normalizeTaskCompletionSoundPreset(scopedLocalStorage.getItem(TASK_COMPLETION_SOUND_PRESET_KEY));
}

export function setTaskCompletionSoundPreset(preset: TaskCompletionSoundPreset): void {
    const normalized = normalizeTaskCompletionSoundPreset(preset);
    scopedLocalStorage.setItem(TASK_COMPLETION_SOUND_PRESET_KEY, normalized);
    notifySoundPreferenceListeners();
}

export function getTaskCompletionSoundVolume(): number {
    return normalizeTaskCompletionSoundVolume(scopedLocalStorage.getItem(TASK_COMPLETION_SOUND_VOLUME_KEY));
}

export function setTaskCompletionSoundVolume(volume: number): void {
    const normalized = normalizeTaskCompletionSoundVolume(volume);
    scopedLocalStorage.setItem(TASK_COMPLETION_SOUND_VOLUME_KEY, String(normalized));
    notifySoundPreferenceListeners();
}

function readSessionNotifiedTaskIds(): Set<string> {
    const combined = new Set<string>(inMemoryNotifiedTaskIds);
    if (typeof window === "undefined") return combined;
    try {
        const raw = window.sessionStorage?.getItem(SOUND_NOTIFIED_TASK_IDS_SESSION_KEY);
        if (!raw) return combined;
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
            for (const item of parsed) {
                if (typeof item === "string" && item.trim()) {
                    combined.add(item.trim());
                }
            }
        }
    } catch {
        // Ignore sessionStorage read errors in restricted environments.
    }
    return combined;
}

function writeSessionNotifiedTaskIds(ids: Set<string>): void {
    const list = Array.from(ids).slice(-MAX_TRACKED_TASK_IDS);
    inMemoryNotifiedTaskIds.clear();
    for (const id of list) {
        inMemoryNotifiedTaskIds.add(id);
    }
    if (typeof window === "undefined") return;
    try {
        window.sessionStorage?.setItem(SOUND_NOTIFIED_TASK_IDS_SESSION_KEY, JSON.stringify(list));
    } catch {
        // Ignore sessionStorage quota or security errors.
    }
}

export function hasTaskCompletionSoundPlayed(taskId: string): boolean {
    const normalized = String(taskId || "").trim();
    if (!normalized) return false;
    return readSessionNotifiedTaskIds().has(normalized);
}

function markTaskCompletionSoundPlayed(taskId: string): void {
    const normalized = String(taskId || "").trim();
    if (!normalized) return;
    const ids = readSessionNotifiedTaskIds();
    ids.add(normalized);
    writeSessionNotifiedTaskIds(ids);
}

function resolveAudioContextConstructor(override?: AudioContextConstructor): AudioContextConstructor | undefined {
    if (override) return override;
    if (typeof window !== "undefined") {
        const win = window as unknown as {
            AudioContext?: AudioContextConstructor;
            webkitAudioContext?: AudioContextConstructor;
        };
        if (typeof win.AudioContext === "function") return win.AudioContext;
        if (typeof win.webkitAudioContext === "function") return win.webkitAudioContext;
    }
    const g = globalThis as unknown as { AudioContext?: AudioContextConstructor };
    return typeof g.AudioContext === "function" ? g.AudioContext : undefined;
}

function scheduleNote(
    ctx: MinimalAudioContext,
    baseTime: number,
    spec: ChimeNoteSpec,
    gainScale: number,
): MinimalOscillatorNode {
    const startTime = baseTime + spec.offsetSec;
    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();
    oscillator.type = spec.wave ?? "sine";
    if (oscillator.frequency.setValueAtTime) {
        oscillator.frequency.setValueAtTime(spec.frequencyHz, startTime);
        if (spec.endFrequencyHz && oscillator.frequency.exponentialRampToValueAtTime) {
            oscillator.frequency.exponentialRampToValueAtTime(spec.endFrequencyHz, startTime + spec.durationSec);
        }
    } else {
        oscillator.frequency.value = spec.frequencyHz;
    }

    const peakGain = Math.max(0.0002, spec.peakGain * gainScale);
    const attackSec = spec.attackSec ?? 0.015;
    if (gainNode.gain.setValueAtTime && gainNode.gain.linearRampToValueAtTime && gainNode.gain.exponentialRampToValueAtTime) {
        gainNode.gain.setValueAtTime(0.0001, startTime);
        gainNode.gain.linearRampToValueAtTime(peakGain, startTime + attackSec);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, startTime + spec.durationSec);
    } else {
        gainNode.gain.value = peakGain;
    }

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + spec.durationSec + 0.01);
    return oscillator;
}

export function playTaskCompletionChime(options?: {
    force?: boolean;
    now?: number;
    preset?: TaskCompletionSoundPreset;
    volume?: number;
    AudioContextClass?: AudioContextConstructor;
}): boolean {
    const volume = options?.volume !== undefined
        ? normalizeTaskCompletionSoundVolume(options.volume)
        : getTaskCompletionSoundVolume();
    const gainScale = soundGainScaleForVolume(volume);
    if (gainScale <= 0) {
        return false;
    }
    const now = options?.now ?? Date.now();
    if (!options?.force && lastChimeAtMs > 0 && now - lastChimeAtMs < TASK_COMPLETION_CHIME_THROTTLE_MS) {
        return false;
    }
    const Ctor = resolveAudioContextConstructor(options?.AudioContextClass);
    if (!Ctor) return false;

    const preset = options?.preset ? normalizeTaskCompletionSoundPreset(options.preset) : getTaskCompletionSoundPreset();
    const sequence = SOUND_PRESET_NOTES[preset] ?? SOUND_PRESET_NOTES[DEFAULT_TASK_COMPLETION_SOUND_PRESET];

    try {
        const ctx = new Ctor();
        if (!options?.force) {
            lastChimeAtMs = now;
        }
        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
            void ctx.resume().catch(() => {});
        }
        const baseTime = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        let lastNote: MinimalOscillatorNode | null = null;
        let maxEndSec = 0;
        for (const spec of sequence) {
            const osc = scheduleNote(ctx, baseTime, spec, gainScale);
            const endSec = spec.offsetSec + spec.durationSec + 0.01;
            if (endSec >= maxEndSec) {
                maxEndSec = endSec;
                lastNote = osc;
            }
        }

        let closed = false;
        const closeContext = () => {
            if (closed) return;
            closed = true;
            if (typeof ctx.close === "function") {
                try {
                    void Promise.resolve(ctx.close()).catch(() => {});
                } catch {
                    // Ignore close errors.
                }
            }
        };
        if (lastNote) {
            lastNote.onended = closeContext;
        }
        const timer = setTimeout(closeContext, Math.max(450, Math.ceil(maxEndSec * 1000) + 120));
        (timer as unknown as { unref?: () => void })?.unref?.();
        return true;
    } catch {
        return false;
    }
}

export function triggerSoundForCompletedTask(taskId?: string, options?: { now?: number }): boolean {
    if (!getTaskCompletionSoundEnabled()) return false;
    const normalized = String(taskId || "").trim();
    if (normalized && hasTaskCompletionSoundPlayed(normalized)) {
        return false;
    }
    const now = options?.now ?? Date.now();
    if (lastChimeAtMs > 0 && now - lastChimeAtMs < TASK_COMPLETION_CHIME_THROTTLE_MS) {
        // Coalesce concurrent completions within the throttle window so delayed retries do not double-chime.
        if (normalized) markTaskCompletionSoundPlayed(normalized);
        return false;
    }
    const played = playTaskCompletionChime({ now });
    if (played && normalized) {
        markTaskCompletionSoundPlayed(normalized);
    }
    return played;
}

export function triggerSoundForCompletedAssistantTurn(turnId?: string, options?: { now?: number }): boolean {
    const normalized = String(turnId || "").trim();
    const dedupeKey = normalized ? `assistant-turn:${normalized}` : undefined;
    return triggerSoundForCompletedTask(dedupeKey, options);
}

export function resetTaskCompletionSoundStateForTests(): void {
    lastChimeAtMs = 0;
    inMemoryNotifiedTaskIds.clear();
    if (typeof window === "undefined") return;
    try {
        window.sessionStorage?.removeItem(SOUND_NOTIFIED_TASK_IDS_SESSION_KEY);
    } catch {
        // Ignore cleanup errors.
    }
}
