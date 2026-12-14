import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { findPendingUpstreamMediaInput } from "@/components/canvas/canvas-node-generation";
import {
    AUDIO_GENERATION_PARAM_KEYS,
    applyAudioCharacterVoiceAndRefs,
    audioEmotionLabel,
    audioSettingsSummary,
    audioSpeechProfile,
    normalizeAudioEmotionValue,
    normalizeAudioLanguageValue,
    normalizeAudioVoiceValue,
    shouldPrependAudioCharacterBindings,
    volumeSliderToValue,
    volumeValueToSlider,
} from "@/lib/audio-generation";
import { resolveEffectiveAudioNodeState } from "@/lib/audio-mode-bundle";
import { buildGenerationConfig } from "@/lib/canvas/canvas-generation-config";
import { NODE_MODEL_GENERATION_PARAMS } from "@/lib/canvas/canvas-node-metadata-contract";
import { buildAudioGenerationMetadata } from "@/lib/canvas/canvas-project-generation-metadata";
import { canvasThemes } from "@/lib/canvas-theme";
import type { MediaCapability } from "@/lib/media-capabilities";
import { modelCompatibilityError, modelRequestOptions } from "@/lib/model-selection";
import { getCanvasAudioPlaybackSnapshot, resetCanvasAudioNode } from "@/services/canvas-audio-playback";
import { projectGenerationTaskResult } from "@/services/project-asset-sync";
import { createModelChannel, defaultConfig, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

const minimaxDeclared: MediaCapability = {
    operations: ["synthesize"],
    options: ["voice", "speed", "pitch", "volume", "emotion"],
    referenceKinds: [],
    maxOutputs: 1,
    outputFormats: ["mp3"],
    promptMaxChars: 10000,
    controls: {
        voice: {
            type: "string",
            enum: ["male-qn-qingse", "female-shaonv"],
            labels: { "male-qn-qingse": "青涩青年", "female-shaonv": "少女" },
            default: "male-qn-qingse",
            required: true,
        },
        speed: { type: "number", min: 0.5, max: 2, default: 1 },
        pitch: { type: "number", min: -12, max: 12, default: 0 },
        volume: { type: "number", min: 0.1, max: 10, default: 1 },
        emotion: {
            type: "string",
            enum: ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm"],
            labels: {
                happy: "开心",
                sad: "难过",
                angry: "生气",
                fearful: "恐惧",
                disgusted: "厌恶",
                surprised: "惊讶",
                calm: "平静",
            },
        },
    },
};

const qwen3Declared: MediaCapability = {
    operations: ["synthesize"],
    options: ["voice", "speed", "instructions", "ref_text", "language"],
    referenceKinds: ["audio"],
    maxOutputs: 1,
    outputFormats: ["mp3"],
    promptMaxChars: 4000,
    controls: {
        voice: {
            type: "string",
            enum: ["auto", "vivian", "serena", "uncle_fu"],
            labels: { auto: "自动（三秒零样本克隆 / 默认）", vivian: "Vivian", serena: "Serena", uncle_fu: "Uncle Fu" },
            default: "vivian",
        },
        speed: { type: "number", min: 0.5, max: 2, default: 1 },
        instructions: { type: "string", maxChars: 500 },
        ref_text: { type: "string", maxChars: 500 },
        language: {
            type: "string",
            enum: ["Chinese", "English", "Japanese", "German"],
            labels: { Chinese: "中文", English: "English", Japanese: "日语", German: "德语" },
        },
        audio_urls: { type: "array", max: 1 },
    },
};

const seedAudio15Declared: MediaCapability = {
    operations: ["synthesize"],
    options: ["output_format", "sample_rate", "speed", "pitch", "volume", "instructions"],
    referenceKinds: ["image", "audio"],
    maxOutputs: 1,
    outputFormats: ["mp3", "wav", "ogg_opus"],
    controls: {
        output_format: { type: "string", enum: ["mp3", "wav", "ogg_opus"], labels: { mp3: "MP3", wav: "WAV", ogg_opus: "OGG Opus" }, default: "mp3" },
        sample_rate: { type: "number", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
        speed: { type: "number", min: 0.5, max: 2, default: 1 },
        pitch: { type: "number", min: -12, max: 12, default: 0 },
        volume: { type: "number", min: 0.5, max: 2, default: 1 },
        instructions: { type: "string" },
        audio_urls: { type: "array", max: 6 },
    },
};

function makeAudioConfig(model: string, declared: MediaCapability, extra: Partial<AiConfig> = {}): AiConfig {
    const channel = createModelChannel({
        id: "beeftv",
        name: "BeefTV 官方算力",
        scope: "system",
        models: [model],
        modelProfiles: [
            {
                model,
                capability: "audio",
                protocol: "openai-audio",
                mediaCapabilitiesVersion: "media-v1",
                mediaCapabilities: { audio: declared },
            },
        ],
    });
    return {
        ...defaultConfig,
        channels: [channel],
        model: `beeftv::${model}`,
        audioModel: `beeftv::${model}`,
        ...extra,
    };
}

describe("TTS full overhaul contracts", () => {
    test("rejects stale preset voices across Qwen3, MiniMax, and Seed Audio families", () => {
        const minimaxProfile = audioSpeechProfile("beeftv::minimax-speech-2.8-hd", minimaxDeclared);
        const qwenProfile = audioSpeechProfile("beeftv::qwen3-tts-beeftv", qwen3Declared);

        expect(normalizeAudioVoiceValue("vivian", "beeftv::minimax-speech-2.8-hd", minimaxProfile)).toBe("male-qn-qingse");
        expect(normalizeAudioVoiceValue("uncle_fu", "beeftv::minimax-speech-2.8-hd", minimaxProfile)).toBe("male-qn-qingse");
        expect(normalizeAudioVoiceValue("male-qn-qingse", "beeftv::qwen3-tts-beeftv", qwenProfile)).toBe("vivian");
        expect(normalizeAudioVoiceValue("zh_female_cancan_uranus_bigtts", "beeftv::qwen3-tts-beeftv", qwenProfile)).toBe("vivian");
        expect(normalizeAudioVoiceValue("auto", "beeftv::qwen3-tts-beeftv", qwenProfile)).toBe("auto");
    });

    test("resolves MiniMax emotions, Qwen3 server languages, and centered volume mapping", () => {
        const minimaxProfile = audioSpeechProfile("beeftv::minimax-speech-2.8-hd", minimaxDeclared);
        expect(minimaxProfile.showEmotion).toBe(true);
        expect(minimaxProfile.emotions?.length).toBe(7);
        expect(normalizeAudioEmotionValue("calm", minimaxProfile)).toBe("calm");
        expect(normalizeAudioEmotionValue("fluent", minimaxProfile)).toBe("");
        expect(normalizeAudioEmotionValue("whisper", minimaxProfile)).toBe("");
        expect(normalizeAudioEmotionValue("invalid-mood", minimaxProfile)).toBe("");
        expect(audioEmotionLabel("happy", minimaxProfile)).toBe("开心");
        expect(audioSettingsSummary({ model: "beeftv::minimax-speech-2.8-hd", audioVoice: "female-shaonv", audioEmotion: "happy", audioSpeed: "1" }, minimaxProfile)).toBe("少女 · 开心 · MP3 · 1x");

        const qwenProfile = audioSpeechProfile("beeftv::qwen3-tts-beeftv", qwen3Declared);
        expect(qwenProfile.languages?.map((item) => item.value)).toEqual(["Chinese", "English", "Japanese", "German"]);
        expect(normalizeAudioLanguageValue("german", qwenProfile)).toBe("German");
        expect(normalizeAudioLanguageValue("Klingon", qwenProfile)).toBe("");

        // Asymmetric MiniMax volume [0.1, 10.0]: 1.0 maps cleanly to 50% slider midpoint with no 50->51 dead zone.
        expect(volumeValueToSlider(1, 0.1, 10)).toBe(50);
        expect(volumeSliderToValue(50, 0.1, 10)).toBe("1");
        expect(Number(volumeSliderToValue(51, 0.1, 10))).toBeGreaterThan(1);
        expect(volumeSliderToValue(0, 0.1, 10)).toBe("0.1");
        expect(volumeSliderToValue(100, 0.1, 10)).toBe("10");
        expect(volumeValueToSlider(1, 0.5, 2)).toBe(50);
        expect(volumeSliderToValue(50, 0.5, 2)).toBe("1");
    });

    test("auto-picks a reference-compatible audio model and auto voice on fresh ref-connected audio nodes", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV 官方算力",
            scope: "system",
            models: ["minimax-speech-2.8-hd", "qwen3-tts-beeftv"],
            modelProfiles: [
                {
                    model: "minimax-speech-2.8-hd",
                    capability: "audio",
                    protocol: "openai-audio",
                    mediaCapabilitiesVersion: "media-v1",
                    mediaCapabilities: { audio: minimaxDeclared },
                },
                {
                    model: "qwen3-tts-beeftv",
                    capability: "audio",
                    protocol: "openai-audio",
                    mediaCapabilitiesVersion: "media-v1",
                    mediaCapabilities: { audio: qwen3Declared },
                },
            ],
        });
        const cfg: AiConfig = {
            ...defaultConfig,
            channels: [channel],
            model: "beeftv::minimax-speech-2.8-hd",
            audioModel: "beeftv::minimax-speech-2.8-hd",
            audioVoice: "female-shaonv",
        };
        const freshAudioNode: CanvasNodeData = {
            id: "audio-ref-clone",
            type: CanvasNodeType.Audio,
            title: "引用音频节点",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: {},
        };
        const resolved = buildGenerationConfig(cfg, freshAudioNode, "audio", {
            capability: "audio",
            input: { textCount: 0, imageCount: 0, videoCount: 0, audioCount: 1, characterCount: 0 },
        });
        expect(resolved.model).toBe("beeftv::qwen3-tts-beeftv");
        expect(resolved.audioVoice).toBe("auto");
    });

    test("applies character voice cross-model fallback without deadlocking and prevents @角色1 leak on single-speaker TTS", () => {
        const minimaxProfile = audioSpeechProfile("beeftv::minimax-speech-2.8-hd", minimaxDeclared);
        const qwenProfile = audioSpeechProfile("beeftv::qwen3-tts-beeftv", qwen3Declared);
        const seed15Profile = audioSpeechProfile("beeftv::seed-audio-1.5", seedAudio15Declared);

        // Incompatible Seed Audio preset on MiniMax falls back to current node voice with non-blocking notice.
        const fallback = applyAudioCharacterVoiceAndRefs({
            profile: minimaxProfile,
            currentVoice: "female-shaonv",
            currentInstructions: "",
            referenceAudioCount: 0,
            characterCount: 1,
            characterVoice: {
                characterName: "林晚",
                voiceKey: "zh_female_cancan_uranus_bigtts",
                instructions: "清冷低沉",
            },
        });
        expect(fallback.audioVoice).toBe("female-shaonv");
        expect(fallback.audioInstructions).toBe("");
        expect(fallback.notice).toContain("林晚");

        // Character voice sample injected on Qwen3-TTS automatically switches voice to "auto" for zero-shot cloning.
        const cloned = applyAudioCharacterVoiceAndRefs({
            profile: qwenProfile,
            currentVoice: "vivian",
            currentInstructions: "",
            referenceAudioCount: 1,
            characterCount: 1,
            characterVoice: {
                characterName: "陈默",
                voiceKey: "male-qn-qingse",
                sampleResourceId: "res-voice-1",
            },
            characterVoiceSampleInjected: true,
        });
        expect(cloned.audioVoice).toBe("auto");
        expect(cloned.notice).toBeUndefined();

        // Never prepend @角色1 header for single character or single-ref audio models (Qwen3-TTS).
        expect(shouldPrependAudioCharacterBindings(seed15Profile, [{ audioIds: ["a1"] }])).toBe(false);
        expect(shouldPrependAudioCharacterBindings(qwenProfile, [{ audioIds: ["a1"] }, { audioIds: ["a2"] }])).toBe(false);
        expect(shouldPrependAudioCharacterBindings(seed15Profile, [{ audioIds: ["a1"] }, { audioIds: ["a2"] }])).toBe(true);
    });

    test("enforces audio_urls.max while not falsely blocking MiniMax on character voice samples in both modelCompatibilityError and resolveEffectiveAudioNodeState", () => {
        const minimaxConfig = makeAudioConfig("minimax-speech-2.8-hd", minimaxDeclared);
        const voiceSampledCharInput = {
            textCount: 1,
            imageCount: 0,
            videoCount: 0,
            audioCount: 0,
            characterCount: 1,
            characterVoiceAudioCount: 1,
        };
        expect(
            modelCompatibilityError(minimaxConfig, "beeftv::minimax-speech-2.8-hd", {
                capability: "audio",
                input: voiceSampledCharInput,
            }),
        ).toBe("");
        expect(
            resolveEffectiveAudioNodeState({
                config: minimaxConfig,
                modelOption: "beeftv::minimax-speech-2.8-hd",
                inputSummary: voiceSampledCharInput,
            }).compatibilityError,
        ).toBe("");

        const qwenConfig = makeAudioConfig("qwen3-tts-beeftv", qwen3Declared);
        expect(
            modelCompatibilityError(qwenConfig, "beeftv::qwen3-tts-beeftv", {
                capability: "audio",
                input: { textCount: 1, imageCount: 0, videoCount: 0, audioCount: 2, characterCount: 0 },
            }),
        ).toContain("最多支持 1 个参考音频");
    });

    test("single-source audio metadata, contract params, playback reset, and audio previewKind projection stay consistent", () => {
        for (const key of AUDIO_GENERATION_PARAM_KEYS) {
            expect((NODE_MODEL_GENERATION_PARAMS as readonly string[]).includes(key)).toBe(true);
        }
        const cfg = makeAudioConfig("qwen3-tts-beeftv", qwen3Declared, {
            audioVoice: "vivian",
            audioEmotion: "happy",
            audioSampleRate: "48000",
            audioRefText: "参考原文",
            audioLanguage: "German",
            audioInstructions: "温柔低沉",
        });
        const meta = buildAudioGenerationMetadata(cfg);
        expect(meta.audioEmotion).toBe("happy");
        expect(meta.audioRefText).toBe("参考原文");
        expect(meta.audioLanguage).toBe("German");

        const reqOpts = modelRequestOptions(cfg, "audio");
        expect(reqOpts).toMatchObject({
            audioVoice: "vivian",
            audioEmotion: "happy",
            audioSampleRate: "48000",
            audioRefText: "参考原文",
            audioLanguage: "German",
            audioInstructions: "温柔低沉",
        });

        resetCanvasAudioNode("audio-reset-test");
        expect(getCanvasAudioPlaybackSnapshot("audio-reset-test")).toMatchObject({
            phase: "idle",
            currentTimeMs: 0,
            durationMs: 0,
        });

        const projected = projectGenerationTaskResult({
            id: "task-audio-preview",
            type: "audio",
            status: "succeeded",
            prompt: "hello",
            previewUrl: "https://beeftv.cn/sample.mp3",
            previewKind: "audio",
            attempts: 1,
            createdAt: "2026-12-13T00:00:00Z",
            updatedAt: "2026-12-13T00:00:00Z",
        });
        expect(projected.outputs).toEqual([{ outputIndex: 0, mediaType: "audio" }]);
    });

    test("blocks Audio node preflight when an upstream Audio reference is still loading", () => {
        const upstreamAudio: CanvasNodeData = {
            id: "audio-src",
            type: CanvasNodeType.Audio,
            title: "原始配音",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { status: "loading" },
        };
        const targetAudio: CanvasNodeData = {
            id: "audio-dst",
            type: CanvasNodeType.Audio,
            title: "克隆配音",
            position: { x: 400, y: 0 },
            width: 320,
            height: 180,
            metadata: {},
        };
        const edges: CanvasConnection[] = [{ id: "e1", fromNodeId: "audio-src", toNodeId: "audio-dst" }];
        const pending = findPendingUpstreamMediaInput(targetAudio.id, [upstreamAudio, targetAudio], edges);
        expect(pending?.id).toBe("audio-src");
    });

    test("renders MiniMax emotion pills, Qwen3 auto-clone banner, and collapsed 高级输出 disclosure cleanly", () => {
        const minimaxHtml = renderToStaticMarkup(
            <AudioSettingsPanel
                config={makeAudioConfig("minimax-speech-2.8-hd", minimaxDeclared, { audioVolume: "1" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(minimaxHtml).toContain("情绪");
        expect(minimaxHtml).toContain("开心");
        expect(minimaxHtml).toContain("平静");
        expect(minimaxHtml).not.toContain("轻声");
        expect(minimaxHtml).toContain('value="50"');
        expect(minimaxHtml).not.toContain("声音指令");

        const qwenHtml = renderToStaticMarkup(
            <AudioSettingsPanel
                config={makeAudioConfig("qwen3-tts-beeftv", qwen3Declared, { audioVoice: "auto" })}
                theme={canvasThemes.light}
                hasReferenceAudio
                onConfigChange={() => {}}
            />,
        );
        expect(qwenHtml).toContain("已连入参考音频，将自动克隆其音色");
        expect(qwenHtml).toContain("高级输出");
        expect(qwenHtml).toContain('aria-expanded="false"');

        const seed15Html = renderToStaticMarkup(
            <AudioSettingsPanel
                config={makeAudioConfig("seed-audio-1.5", seedAudio15Declared)}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(seed15Html).toContain("高级输出");
        expect(seed15Html).toContain("MP3 · 44.1 kHz");
        expect(seed15Html).not.toContain("OGG Opus 固定 48 kHz");
    });
});
