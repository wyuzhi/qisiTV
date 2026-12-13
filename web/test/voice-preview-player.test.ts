import { afterEach, describe, expect, test } from "bun:test";

import { audioSpeechProfile } from "@/lib/audio-generation";
import { sanitizeMediaCapabilities } from "@/lib/media-capabilities";
import { collectCatalogPresetVoices, resolvedAudioSpeechProfile } from "@/lib/model-selection";
import {
    getPlayingAudioVoiceId,
    isPlayableVoicePreviewUrl,
    previewAudioVoice,
    stopAudioVoicePreview,
} from "@/lib/voice-preview-player";
import { createModelChannel, defaultConfig, type AiConfig } from "@/stores/use-config-store";

class MockAudio {
    static instances: MockAudio[] = [];
    src: string;
    preload = "";
    playbackRate = 1;
    currentTime = 0;
    paused = true;
    playCalls = 0;
    pauseCalls = 0;
    removedSrc = false;
    failPlay = false;
    private listeners = new Map<string, Set<() => void>>();

    constructor(src = "") {
        this.src = src;
        MockAudio.instances.push(this);
    }

    removeAttribute(name: string) {
        if (name === "src") {
            this.src = "";
            this.removedSrc = true;
        }
    }

    addEventListener(type: string, fn: () => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
    }

    removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
    }

    emit(type: string) {
        for (const fn of this.listeners.get(type) ?? []) fn();
    }

    play() {
        this.playCalls += 1;
        if (this.failPlay) {
            this.emit("error");
            return Promise.reject(new Error("network error"));
        }
        this.paused = false;
        return Promise.resolve();
    }

    pause() {
        this.pauseCalls += 1;
        this.paused = true;
    }

    load() {}
}

describe("voice-preview-player (real audio URLs only)", () => {
    const originalAudio = (globalThis as Record<string, unknown>).Audio;

    afterEach(() => {
        stopAudioVoicePreview();
        MockAudio.instances = [];
        if (originalAudio === undefined) {
            delete (globalThis as Record<string, unknown>).Audio;
        } else {
            (globalThis as Record<string, unknown>).Audio = originalAudio;
        }
    });

    test("accepts only real playable audio URLs and rejects empty or javascript schemes", () => {
        expect(isPlayableVoicePreviewUrl("https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_female_cancan_uranus_bigtts.mp3")).toBe(true);
        expect(isPlayableVoicePreviewUrl("http://127.0.0.1:18300/v1/audio/voice-previews/qwen3-tts/ryan.mp3")).toBe(true);
        expect(isPlayableVoicePreviewUrl("blob:http://127.0.0.1/123")).toBe(true);
        expect(isPlayableVoicePreviewUrl("")).toBe(false);
        expect(isPlayableVoicePreviewUrl("javascript:alert(1)")).toBe(false);
    });

    test("plays real HTMLAudioElement URL, switches cleanly, applies playbackRate, and toggles off", async () => {
        (globalThis as Record<string, unknown>).Audio = MockAudio;

        const statesA: Array<string | null> = [];
        const startedA = await previewAudioVoice(
            "zh_female_cancan_uranus_bigtts",
            "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_female_cancan_uranus_bigtts.mp3",
            (state) => statesA.push(state),
        );
        expect(startedA).toBe(true);
        expect(getPlayingAudioVoiceId()).toBe("zh_female_cancan_uranus_bigtts");
        expect(statesA).toEqual(["zh_female_cancan_uranus_bigtts"]);
        expect(MockAudio.instances).toHaveLength(1);
        expect(MockAudio.instances[0]?.src).toBe("https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_female_cancan_uranus_bigtts.mp3");
        expect(MockAudio.instances[0]?.playbackRate).toBe(1);

        // Switching to another voice stops the previous audio immediately.
        const statesB: Array<string | null> = [];
        const startedB = await previewAudioVoice(
            "zh_male_dayi_uranus_bigtts",
            "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_male_dayi_uranus_bigtts.mp3",
            (state) => statesB.push(state),
            { speed: 1.25 },
        );
        expect(startedB).toBe(true);
        expect(statesA).toEqual(["zh_female_cancan_uranus_bigtts", null]);
        expect(MockAudio.instances[0]?.pauseCalls).toBe(1);
        expect(MockAudio.instances[0]?.removedSrc).toBe(true);
        expect(MockAudio.instances[0]?.src).toBe("");
        expect(MockAudio.instances[1]?.src).toBe("https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_male_dayi_uranus_bigtts.mp3");
        expect(MockAudio.instances[1]?.playbackRate).toBe(1.25);
        expect(getPlayingAudioVoiceId()).toBe("zh_male_dayi_uranus_bigtts");

        // Clicking preview again stops the active voice immediately and notifies the same listener once.
        const onStateB = (state: string | null) => statesB.push(state);
        await previewAudioVoice(
            "zh_male_dayi_uranus_bigtts",
            "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_male_dayi_uranus_bigtts.mp3",
            onStateB,
        );
        expect(getPlayingAudioVoiceId()).toBeNull();
        expect(MockAudio.instances[1]?.pauseCalls).toBe(1);
        expect(MockAudio.instances[1]?.removedSrc).toBe(true);

        // Toggle with identical listener reference must receive exactly [voiceId, null].
        const toggleStates: Array<string | null> = [];
        const toggleListener = (state: string | null) => toggleStates.push(state);
        await previewAudioVoice(
            "ryan",
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3",
            toggleListener,
        );
        const toggled = await previewAudioVoice(
            "ryan",
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3",
            toggleListener,
        );
        expect(toggled).toBe(false);
        expect(toggleStates).toEqual(["ryan", null]);
    });

    test("fires onError at most once when browser emits error event and rejects play() together", async () => {
        class RejectingAudio extends MockAudio {
            constructor(src = "") {
                super(src);
                this.failPlay = true;
            }
        }
        (globalThis as Record<string, unknown>).Audio = RejectingAudio;

        const states: Array<string | null> = [];
        const errors: string[] = [];
        const ok = await previewAudioVoice(
            "vivian",
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/vivian.mp3",
            (state) => states.push(state),
            { onError: (msg) => errors.push(msg) },
        );
        expect(ok).toBe(false);
        expect(getPlayingAudioVoiceId()).toBeNull();
        expect(states).toEqual(["vivian", null]);
        expect(errors).toHaveLength(1);
    });

    test("resets playing state on audio ended and surfaces load error without faking sound", async () => {
        (globalThis as Record<string, unknown>).Audio = MockAudio;

        const states: Array<string | null> = [];
        const errors: string[] = [];
        await previewAudioVoice(
            "ryan",
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3",
            (state) => states.push(state),
            { onError: (msg) => errors.push(msg) },
        );
        MockAudio.instances[0]?.emit("ended");
        expect(getPlayingAudioVoiceId()).toBeNull();
        expect(states).toEqual(["ryan", null]);
        expect(errors).toEqual([]);

        await previewAudioVoice(
            "sohee",
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/sohee.mp3",
            (state) => states.push(state),
            { onError: (msg) => errors.push(msg) },
        );
        MockAudio.instances[1]?.emit("error");
        expect(getPlayingAudioVoiceId()).toBeNull();
        expect(errors).toHaveLength(1);
    });

    test("refuses preview when no real preview URL is supplied", async () => {
        (globalThis as Record<string, unknown>).Audio = MockAudio;
        const states: Array<string | null> = [];
        const ok = await previewAudioVoice("auto", "", (state) => states.push(state));
        expect(ok).toBe(false);
        expect(getPlayingAudioVoiceId()).toBeNull();
        expect(MockAudio.instances).toHaveLength(0);
    });
});

describe("media_capabilities voice preview_urls and catalog preset collection", () => {
    test("sanitizes preview_urls, keeps auto without previewUrl, and deduplicates sibling models", () => {
        const sanitized = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice", "speed"],
                reference_kinds: ["audio"],
                max_outputs: 1,
                controls: {
                    voice: {
                        type: "string",
                        enum: ["auto", "zh_female_cancan_uranus_bigtts", "zh_male_dayi_uranus_bigtts"],
                        labels: {
                            auto: "自动（全能参考）",
                            zh_female_cancan_uranus_bigtts: "灿灿女声",
                            zh_male_dayi_uranus_bigtts: "磁性大壹",
                        },
                        preview_urls: {
                            zh_female_cancan_uranus_bigtts: "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_female_cancan_uranus_bigtts.mp3",
                            zh_male_dayi_uranus_bigtts: "/v1/audio/voice-previews/seed-audio/zh_male_dayi_uranus_bigtts.mp3",
                            evil: "javascript:alert(1)",
                        },
                        default: "auto",
                    },
                },
            },
        });
        expect(sanitized?.audio?.controls?.voice?.preview_urls?.evil).toBeUndefined();

        const directProfile = audioSpeechProfile("seed-audio-1.0", sanitized?.audio);
        expect(directProfile.voices.find((v) => v.value === "auto")?.previewUrl).toBeUndefined();
        expect(directProfile.voices.find((v) => v.value === "zh_female_cancan_uranus_bigtts")?.previewUrl).toBe(
            "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_female_cancan_uranus_bigtts.mp3",
        );

        const mmMedia = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice"],
                reference_kinds: [],
                max_outputs: 1,
                controls: {
                    voice: {
                        type: "string",
                        enum: ["male-qn-qingse", "female-shaonv"],
                        labels: { "male-qn-qingse": "青涩青年", "female-shaonv": "少女" },
                        preview_urls: {
                            "male-qn-qingse": "https://beeftv.cn/v1/audio/voice-previews/minimax-speech/male-qn-qingse.mp3",
                            "female-shaonv": "https://beeftv.cn/v1/audio/voice-previews/minimax-speech/female-shaonv.mp3",
                        },
                    },
                },
            },
        });

        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.cn/v1",
            interfaceType: "openai-audio",
            models: ["seed-audio-1.0", "minimax-speech-2.8-hd", "minimax-speech-2.8-turbo"],
            modelProfiles: [
                { model: "seed-audio-1.0", displayName: "Seed Audio 1.0", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: sanitized },
                { model: "minimax-speech-2.8-hd", displayName: "MiniMax Speech 2.8 HD", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: mmMedia },
                { model: "minimax-speech-2.8-turbo", displayName: "MiniMax Speech 2.8 Turbo", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: mmMedia },
            ],
        });
        const config: AiConfig = { ...defaultConfig, channels: [channel] };

        const resolvedSeed = resolvedAudioSpeechProfile(config, "beeftv::seed-audio-1.0");
        expect(resolvedSeed.voices.find((v) => v.value === "zh_male_dayi_uranus_bigtts")?.previewUrl).toBe(
            "https://beeftv.cn/v1/audio/voice-previews/seed-audio/zh_male_dayi_uranus_bigtts.mp3",
        );

        const groups = collectCatalogPresetVoices(config);
        expect(groups).toHaveLength(2);
        expect(groups[0]?.options.map((o) => o.voiceKey)).toEqual(["zh_female_cancan_uranus_bigtts", "zh_male_dayi_uranus_bigtts"]);
        expect(groups[1]?.label).toBe("MiniMax Speech 2.8 HD / MiniMax Speech 2.8 Turbo");
        expect(groups[1]?.options.map((o) => o.voiceKey)).toEqual(["male-qn-qingse", "female-shaonv"]);
    });

    test("merges preview URLs strictly by voice key across partially overlapping models and custom audio overrides", () => {
        const capA = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice"],
                reference_kinds: [],
                max_outputs: 1,
                controls: { voice: { type: "string", enum: ["v_a", "v_b"], labels: { v_a: "A", v_b: "B" } } },
            },
        });
        const capB = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice"],
                reference_kinds: [],
                max_outputs: 1,
                controls: { voice: { type: "string", enum: ["v_b", "v_c"], labels: { v_b: "B", v_c: "C" } } },
            },
        });
        const capC = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice"],
                reference_kinds: [],
                max_outputs: 1,
                controls: {
                    voice: {
                        type: "string",
                        enum: ["v_b", "v_c"],
                        labels: { v_b: "B", v_c: "C" },
                        preview_urls: { v_b: "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3" },
                    },
                },
            },
        });

        const channel = createModelChannel({
            id: "overlap",
            name: "Overlap",
            baseUrl: "https://beeftv.cn/v1",
            interfaceType: "openai-audio",
            models: ["m-a", "m-b", "m-c"],
            modelProfiles: [
                { model: "m-a", displayName: "Model A", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: capA },
                { model: "m-b", displayName: "Model B", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: capB },
                { model: "m-c", displayName: "Model C", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: capC },
            ],
        });
        const groups = collectCatalogPresetVoices({ ...defaultConfig, channels: [channel] });
        const allOptions = groups.flatMap((g) => g.options);
        expect(allOptions.find((o) => o.voiceKey === "v_b")?.previewUrl).toBe(
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3",
        );
        expect(allOptions.find((o) => o.voiceKey === "v_c")?.previewUrl).toBeUndefined();

        // Custom audio voice overrides preserve declared preview URLs for matching voice keys.
        const customProfile = audioSpeechProfile("m-c", capC?.audio, {
            operations: ["synthesize"],
            voices: ["v_b", "v_custom"],
            defaultVoice: "v_b",
            formats: ["mp3"],
            defaultFormat: "mp3",
            speedMin: 0.5,
            speedMax: 2,
            supportsPitch: false,
            supportsVolume: false,
            supportsInstructions: false,
        });
        expect(customProfile.voices.find((v) => v.value === "v_b")?.previewUrl).toBe(
            "https://beeftv.cn/v1/audio/voice-previews/qwen3-tts/ryan.mp3",
        );
        expect(customProfile.voices.find((v) => v.value === "v_custom")?.previewUrl).toBeUndefined();
    });
});
