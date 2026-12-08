import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { IMAGE_PROMPT_REVERSE, VIDEO_PROMPT_REVERSE } from "@/lib/prompts";
import {
    CUSTOM_IMAGE_REVERSE_PROMPT_KEY,
    CUSTOM_VIDEO_REVERSE_PROMPT_KEY,
    getEffectiveReversePrompt,
    hasCustomReversePrompt,
    resetCustomReversePrompt,
    setCustomReversePrompt,
} from "@/lib/reverse-prompt-preference";
import {
    DEFAULT_TASK_COMPLETION_SOUND_PRESET,
    DEFAULT_TASK_COMPLETION_SOUND_VOLUME,
    getTaskCompletionSoundEnabled,
    getTaskCompletionSoundPreset,
    getTaskCompletionSoundVolume,
    hasTaskCompletionSoundPlayed,
    normalizeTaskCompletionSoundPreset,
    normalizeTaskCompletionSoundVolume,
    onTaskCompletionSoundChange,
    playTaskCompletionChime,
    resetTaskCompletionSoundStateForTests,
    setTaskCompletionSoundEnabled,
    setTaskCompletionSoundPreset,
    setTaskCompletionSoundVolume,
    TASK_COMPLETION_CHIME_THROTTLE_MS,
    TASK_COMPLETION_SOUND_ENABLED_KEY,
    TASK_COMPLETION_SOUND_PRESET_KEY,
    TASK_COMPLETION_SOUND_PRESETS,
    TASK_COMPLETION_SOUND_VOLUME_KEY,
    triggerSoundForCompletedAssistantTurn,
    triggerSoundForCompletedTask,
    type MinimalAudioContext,
} from "@/lib/task-completion-sound";
import { setActiveUserScope } from "@/lib/user-scope";
import { buildReversePromptNodePair } from "@/pages/canvas/use-canvas-image-tools";
import { isConfigSection } from "@/pages/settings";
import { CanvasNodeType } from "@/types/canvas";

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

describe("reverse-prompt-preference and buildReversePromptNodePair", () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;

    beforeEach(() => {
        Object.assign(globalThis, {
            window: {
                localStorage: createMemoryStorage(),
                sessionStorage: createMemoryStorage(),
                location: { protocol: "http:" },
            },
        });
        setActiveUserScope("workspace-alpha");
        resetCustomReversePrompt();
    });

    afterEach(() => {
        if (originalWindow === undefined) {
            delete (globalThis as Record<string, unknown>).window;
        } else {
            (globalThis as Record<string, unknown>).window = originalWindow;
        }
    });

    it("falls back to builtin defaults, persists workspace-scoped custom templates, and wires canvas reverse-prompt nodes", () => {
        expect(isConfigSection("prompts")).toBe(true);
        expect(getEffectiveReversePrompt("image")).toBe(IMAGE_PROMPT_REVERSE);
        expect(getEffectiveReversePrompt("video")).toBe(VIDEO_PROMPT_REVERSE);
        expect(hasCustomReversePrompt()).toBe(false);

        const customImage = "请用英文输出高度结构化的商业摄影提示词，包含镜头焦段与布光图。";
        const customVideo = "请按秒级镜头拆解参考视频中的人物走位、运镜轨迹与环境音效。";

        setCustomReversePrompt("image", `  ${customImage}  `);
        setCustomReversePrompt("video", customVideo);

        expect(getEffectiveReversePrompt("image")).toBe(customImage);
        expect(getEffectiveReversePrompt("video")).toBe(customVideo);
        expect(hasCustomReversePrompt("image")).toBe(true);
        expect(hasCustomReversePrompt("video")).toBe(true);
        expect(window.localStorage.getItem(`${CUSTOM_IMAGE_REVERSE_PROMPT_KEY}:user:workspace-alpha`)).toBe(customImage);
        expect(window.localStorage.getItem(`${CUSTOM_VIDEO_REVERSE_PROMPT_KEY}:user:workspace-alpha`)).toBe(customVideo);

        const imageNode = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, {
            content: "data:image/png;base64,AAAA",
            status: "success",
        });
        const videoNode = createCanvasNode(CanvasNodeType.Video, { x: 0, y: 200 }, {
            content: "/api/resources/vid-1/file",
            storageKey: "resource:vid-1",
            status: "success",
        });

        expect(buildReversePromptNodePair(imageNode).textNode.metadata?.content).toBe(customImage);
        expect(buildReversePromptNodePair(videoNode).textNode.metadata?.content).toBe(customVideo);

        // Switching workspace isolates reverse-prompt customizations.
        setActiveUserScope("workspace-beta");
        expect(getEffectiveReversePrompt("image")).toBe(IMAGE_PROMPT_REVERSE);
        expect(getEffectiveReversePrompt("video")).toBe(VIDEO_PROMPT_REVERSE);

        setActiveUserScope("workspace-alpha");
        expect(getEffectiveReversePrompt("image")).toBe(customImage);

        resetCustomReversePrompt();
        expect(hasCustomReversePrompt()).toBe(false);
        expect(buildReversePromptNodePair(imageNode).textNode.metadata?.content).toBe(IMAGE_PROMPT_REVERSE);
        expect(buildReversePromptNodePair(videoNode).textNode.metadata?.content).toBe(VIDEO_PROMPT_REVERSE);
    });
});

describe("task-completion-sound preference and Web Audio chime", () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const scheduledNotes: Array<{ freq: number; start: number; stop: number }> = [];
    const scheduledPeakGains: number[] = [];

    class FakeAudioContext implements MinimalAudioContext {
        currentTime = 1.0;
        state = "running";
        destination = {};
        closed = false;

        createOscillator() {
            const note = { freq: 0, start: -1, stop: -1 };
            scheduledNotes.push(note);
            return {
                type: "sine" as OscillatorType,
                frequency: {
                    value: 440,
                    setValueAtTime: (val: number) => {
                        note.freq = val;
                    },
                },
                connect: () => {},
                start: (when = 0) => {
                    note.start = when;
                },
                stop: (when = 0) => {
                    note.stop = when;
                },
                onended: null as (() => void) | null,
            };
        }

        createGain() {
            return {
                gain: {
                    value: 0,
                    setValueAtTime: () => {},
                    linearRampToValueAtTime: (val: number) => {
                        scheduledPeakGains.push(val);
                    },
                    exponentialRampToValueAtTime: () => {},
                },
                connect: () => {},
            };
        }

        async close() {
            this.closed = true;
        }
    }

    beforeEach(() => {
        scheduledNotes.length = 0;
        scheduledPeakGains.length = 0;
        Object.assign(globalThis, {
            window: {
                localStorage: createMemoryStorage(),
                sessionStorage: createMemoryStorage(),
                location: { protocol: "http:" },
                AudioContext: FakeAudioContext,
            },
        });
        setActiveUserScope("workspace-sound");
        resetTaskCompletionSoundStateForTests();
    });

    afterEach(() => {
        resetTaskCompletionSoundStateForTests();
        if (originalWindow === undefined) {
            delete (globalThis as Record<string, unknown>).window;
        } else {
            (globalThis as Record<string, unknown>).window = originalWindow;
        }
    });

    it("defaults to false, persists per workspace, and notifies listeners", () => {
        expect(getTaskCompletionSoundEnabled()).toBe(false);
        let notifications = 0;
        const unsubscribe = onTaskCompletionSoundChange(() => {
            notifications += 1;
        });

        setTaskCompletionSoundEnabled(true);
        expect(getTaskCompletionSoundEnabled()).toBe(true);
        expect(window.localStorage.getItem(`${TASK_COMPLETION_SOUND_ENABLED_KEY}:user:workspace-sound`)).toBe("true");
        expect(notifications).toBe(1);

        setActiveUserScope("workspace-other");
        expect(getTaskCompletionSoundEnabled()).toBe(false);
        expect(notifications).toBe(2);

        unsubscribe();
    });

    it("plays a 2-note chime, throttles within 1500ms, and catches missing AudioContext safely", () => {
        expect(playTaskCompletionChime({ now: 5000 })).toBe(true);
        expect(scheduledNotes).toHaveLength(2);
        expect(scheduledNotes[0]?.freq).toBeCloseTo(587.33, 1);
        expect(scheduledNotes[1]?.freq).toBe(880);

        // Throttled within 1500ms window
        expect(playTaskCompletionChime({ now: 5000 + TASK_COMPLETION_CHIME_THROTTLE_MS - 100 })).toBe(false);
        expect(scheduledNotes).toHaveLength(2);

        // Allowed once 1500ms has elapsed
        expect(playTaskCompletionChime({ now: 5000 + TASK_COMPLETION_CHIME_THROTTLE_MS })).toBe(true);
        expect(scheduledNotes).toHaveLength(4);

        // Missing AudioContext in headless environments returns false without throwing
        delete (window as unknown as Record<string, unknown>).AudioContext;
        expect(playTaskCompletionChime({ force: true })).toBe(false);
    });

    it("triggers task completion sound only when enabled and deduplicates per taskId", () => {
        expect(triggerSoundForCompletedTask("task-101")).toBe(false);
        expect(hasTaskCompletionSoundPlayed("task-101")).toBe(false);
        expect(scheduledNotes).toHaveLength(0);

        setTaskCompletionSoundEnabled(true);
        expect(triggerSoundForCompletedTask("task-101")).toBe(true);
        expect(hasTaskCompletionSoundPlayed("task-101")).toBe(true);
        expect(scheduledNotes).toHaveLength(2);

        // Same taskId never chimes twice even after throttle window
        resetTaskCompletionSoundStateForTests();
        // Re-seed task-101 and verify deduplication
        expect(triggerSoundForCompletedTask("task-101")).toBe(true);
        expect(triggerSoundForCompletedTask("task-101")).toBe(false);
    });

    it("supports 6 distinct completion sound presets, persists per workspace, and falls back safely", () => {
        expect(TASK_COMPLETION_SOUND_PRESETS).toHaveLength(6);
        expect(getTaskCompletionSoundPreset()).toBe(DEFAULT_TASK_COMPLETION_SOUND_PRESET);
        expect(normalizeTaskCompletionSoundPreset("MARIMBA")).toBe("marimba");
        expect(normalizeTaskCompletionSoundPreset("unknown-sound")).toBe("chime");

        const signatures = new Set<string>();
        for (const preset of TASK_COMPLETION_SOUND_PRESETS) {
            scheduledNotes.length = 0;
            expect(playTaskCompletionChime({ force: true, preset: preset.value })).toBe(true);
            expect(scheduledNotes.length).toBeGreaterThanOrEqual(2);
            signatures.add(scheduledNotes.map((n) => `${Math.round(n.freq)}`).join("-"));
        }
        // Every preset produces a distinct pitch signature
        expect(signatures.size).toBe(TASK_COMPLETION_SOUND_PRESETS.length);

        setTaskCompletionSoundPreset("chord");
        expect(getTaskCompletionSoundPreset()).toBe("chord");
        expect(window.localStorage.getItem(`${TASK_COMPLETION_SOUND_PRESET_KEY}:user:workspace-sound`)).toBe("chord");

        // Previewing with force:true must NOT consume the 1.5s throttle window for real task completions.
        setTaskCompletionSoundEnabled(true);
        expect(playTaskCompletionChime({ force: true, preset: "glass", now: 8500 })).toBe(true);
        scheduledNotes.length = 0;
        expect(triggerSoundForCompletedTask("task-chord-1", { now: 9000 })).toBe(true);
        expect(scheduledNotes).toHaveLength(4);

        setActiveUserScope("workspace-other-preset");
        expect(getTaskCompletionSoundPreset()).toBe("chime");
    });

    it("normalizes and persists local volume (0-100), scales audio gain, mutes at 0, and chimes for completed assistant turns", () => {
        expect(getTaskCompletionSoundVolume()).toBe(DEFAULT_TASK_COMPLETION_SOUND_VOLUME);
        expect(normalizeTaskCompletionSoundVolume(-20)).toBe(0);
        expect(normalizeTaskCompletionSoundVolume(150)).toBe(100);
        expect(normalizeTaskCompletionSoundVolume("45")).toBe(45);
        expect(normalizeTaskCompletionSoundVolume("")).toBe(DEFAULT_TASK_COMPLETION_SOUND_VOLUME);
        expect(normalizeTaskCompletionSoundVolume(undefined)).toBe(DEFAULT_TASK_COMPLETION_SOUND_VOLUME);

        // Gain at volume 40 must be half of gain at default volume 80.
        scheduledPeakGains.length = 0;
        expect(playTaskCompletionChime({ force: true, preset: "chime", volume: 80 })).toBe(true);
        const gainsAt80 = [...scheduledPeakGains];
        scheduledPeakGains.length = 0;
        expect(playTaskCompletionChime({ force: true, preset: "chime", volume: 40 })).toBe(true);
        const gainsAt40 = [...scheduledPeakGains];
        expect(gainsAt80).toHaveLength(2);
        expect(gainsAt40).toHaveLength(2);
        expect(gainsAt40[0]!).toBeCloseTo(gainsAt80[0]! * 0.5, 4);
        expect(gainsAt40[1]!).toBeCloseTo(gainsAt80[1]! * 0.5, 4);

        // Volume 0 persists per workspace and suppresses playback cleanly.
        let notifications = 0;
        const unsub = onTaskCompletionSoundChange(() => { notifications += 1; });
        setTaskCompletionSoundVolume(0);
        expect(getTaskCompletionSoundVolume()).toBe(0);
        expect(window.localStorage.getItem(`${TASK_COMPLETION_SOUND_VOLUME_KEY}:user:workspace-sound`)).toBe("0");
        expect(notifications).toBe(1);
        scheduledNotes.length = 0;
        expect(playTaskCompletionChime({ force: true })).toBe(false);
        expect(scheduledNotes).toHaveLength(0);

        // Restore audible volume and verify assistant turn completion chime & dedupe.
        setTaskCompletionSoundVolume(60);
        expect(getTaskCompletionSoundVolume()).toBe(60);
        expect(triggerSoundForCompletedAssistantTurn("turn-abc", { now: 12000 })).toBe(false); // disabled by default
        setTaskCompletionSoundEnabled(true);
        expect(triggerSoundForCompletedAssistantTurn("turn-abc", { now: 12000 })).toBe(true);
        expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-abc")).toBe(true);
        expect(triggerSoundForCompletedAssistantTurn("turn-abc", { now: 15000 })).toBe(false);
        expect(triggerSoundForCompletedAssistantTurn("turn-def", { now: 15000 })).toBe(true);
        unsub();

        // Workspace isolation keeps other workspaces at default volume.
        setActiveUserScope("workspace-other-volume");
        expect(getTaskCompletionSoundVolume()).toBe(DEFAULT_TASK_COMPLETION_SOUND_VOLUME);
    });
});
