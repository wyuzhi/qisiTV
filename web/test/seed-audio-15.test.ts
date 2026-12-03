import { describe, expect, test } from "bun:test";

import { audioSettingsSummary, audioSpeechProfile, normalizeAudioVoiceValue, resolveAudioSpeechSettings } from "@/lib/audio-generation";
import { isDedicatedMediaToolCapability, sanitizeMediaCapabilities, type MediaCapabilities } from "@/lib/media-capabilities";
import { allowedDialogueEnhancementOptions, allowedFormatsFromCapability, findDeclaredMediaTool, formatSeedAudioStemLabel, translationLanguageLabel } from "@/lib/seed-audio-tools";
import { resolveToolbarTools, type ToolContext, type ToolbarHandlers } from "@/lib/canvas/tool-registry";
import "@/lib/canvas/tool-registry/definitions/node-hover-tools";
import { resolveVideoToolbarSections, type ToolbarTool } from "@/components/canvas/canvas-video-toolbar-tools";
import { applyFetchedChannelModelCatalog } from "@/lib/channel-model-catalog";
import { parseBackendGenerationResult } from "@/services/api/generation-task";
import type { GenerationTask } from "@/services/api/task-center";
import { createModelChannel, defaultConfig, modelOptionsFromChannels, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const seedAudio15Cap: MediaCapabilities = {
    audio: {
        operations: ["synthesize"],
        options: ["output_format", "sample_rate", "speed", "pitch", "volume", "instructions"],
        referenceKinds: ["image", "audio"],
        maxOutputs: 1,
        promptMaxChars: 10000,
        controls: {
            output_format: { type: "string", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
            sample_rate: { type: "number", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
            speed: { type: "number", min: 0.5, max: 2.0, default: 1.0 },
            pitch: { type: "number", min: -12, max: 12, default: 0 },
            volume: { type: "number", min: 0.5, max: 2.0, default: 1.0 },
        },
    },
};

const stemCap: MediaCapabilities = {
    audio: {
        operations: ["stem_separation"],
        options: ["output_format", "sample_rate", "enable_safety_checker"],
        referenceKinds: ["audio"],
        maxOutputs: 8,
        controls: {
            output_format: { type: "string", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
            sample_rate: { type: "number", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
        },
    },
};

const dubbingCap: MediaCapabilities = {
    audio: {
        operations: ["video_dubbing"],
        options: ["output_format", "sample_rate", "speed", "pitch", "volume", "enable_safety_checker"],
        referenceKinds: ["video", "audio"],
        maxOutputs: 1,
    },
};

const translationCap: MediaCapabilities = {
    video: {
        operations: ["video_translation"],
        options: ["target_language", "dialogue_enhancement", "glossaries", "subtitle_url", "output_format", "sample_rate"],
        referenceKinds: ["video"],
        maxOutputs: 2,
        controls: {
            target_language: { type: "string", enum: ["en", "ja", "zh"], required: true },
            dialogue_enhancement: { type: "string", enum: ["off", "low", "medium", "high"], default: "off" },
        },
    },
};

describe("Seed Audio 1.5 capability discovery and audio settings", () => {
    test("dedicated media tools are excluded from generic model pickers while synthesize stays visible", () => {
        expect(isDedicatedMediaToolCapability(seedAudio15Cap)).toBe(false);
        expect(isDedicatedMediaToolCapability(stemCap)).toBe(true);
        expect(isDedicatedMediaToolCapability(dubbingCap)).toBe(true);
        expect(isDedicatedMediaToolCapability(translationCap)).toBe(true);
    });

    test("findDeclaredMediaTool resolves tools by capability without model name hardcoding", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.app",
            interfaceType: "openai-audio",
            models: ["opaque-stem-model", "opaque-dub-model", "opaque-trans-model"],
            modelProfiles: [
                { model: "opaque-stem-model", capability: "audio", mediaCapabilitiesVersion: "2026-12-01", mediaCapabilities: stemCap },
                { model: "opaque-dub-model", capability: "audio", mediaCapabilitiesVersion: "2026-12-01", mediaCapabilities: dubbingCap },
                { model: "opaque-trans-model", capability: "video", mediaCapabilitiesVersion: "2026-12-01", mediaCapabilities: translationCap },
            ],
        });
        const config: AiConfig = { ...defaultConfig, channels: [channel] };
        expect(findDeclaredMediaTool(config, "audio", "stem_separation")?.modelOption).toBe("beeftv::opaque-stem-model");
        expect(findDeclaredMediaTool(config, "audio", "video_dubbing")?.modelOption).toBe("beeftv::opaque-dub-model");
        expect(findDeclaredMediaTool(config, "video", "video_translation")?.modelOption).toBe("beeftv::opaque-trans-model");
    });

    test("audioSpeechProfile hides voice selector when capability omits voice and enforces 48kHz for ogg_opus", () => {
        const profile = audioSpeechProfile("seed-audio-1.5", seedAudio15Cap.audio);
        expect(profile.voices).toEqual([]);
        expect(profile.formats.map((f) => f.value)).toEqual(["mp3", "wav", "ogg_opus"]);
        expect(profile.sampleRateOptions).toEqual([8000, 16000, 24000, 32000, 44100, 48000]);

        const resolvedOgg = resolveAudioSpeechSettings("seed-audio-1.5", { audioFormat: "ogg_opus", audioSampleRate: "24000" }, profile);
        expect(resolvedOgg.audioFormat).toBe("ogg_opus");
        expect(resolvedOgg.audioSampleRate).toBe("48000");
        expect(resolvedOgg.audioVoice).toBe("");

        const summary = audioSettingsSummary({ model: "seed-audio-1.5", audioFormat: "ogg_opus", audioSampleRate: "48000" }, profile);
        expect(summary).toContain("OGG Opus");
        expect(summary).toContain("48 kHz");

        const openaiProfile = audioSpeechProfile("gpt-4o-mini-tts");
        expect(openaiProfile.formats.map((f) => f.value)).not.toContain("ogg_opus");
    });

    test("stem labels and translation language labels format cleanly in Chinese", () => {
        expect(formatSeedAudioStemLabel("vocals", "", 0)).toBe("人声");
        expect(formatSeedAudioStemLabel("speaker", "人声", 0)).toBe("人声");
        expect(formatSeedAudioStemLabel("bgm", "背景音乐", 1)).toBe("背景音乐");
        expect(formatSeedAudioStemLabel("sfx", "sfx", 2)).toBe("音效");
        expect(formatSeedAudioStemLabel("bgm", "轻快吉他", 1)).toBe("背景音乐 · 轻快吉他");
        expect(formatSeedAudioStemLabel("sfx", "雷雨声", 2)).toBe("音效 · 雷雨声");
        expect(translationLanguageLabel("en")).toBe("英语 (en)");
        expect(translationLanguageLabel("ja")).toBe("日语 (ja)");
    });
});

describe("Seed Audio 1.5 multi-output result parsing", () => {
    test("parses multi-stem audios[] and maps downloaded task outputs by index", () => {
        const task: GenerationTask = {
            id: "task-stem-1",
            type: "canvas_audio",
            status: "succeeded",
            resultJson: JSON.stringify({
                audio: { url: "https://remote/vocals.mp3", mimeType: "audio/mpeg", stem_type: "vocals" },
                audios: [
                    { url: "https://remote/vocals.mp3", mimeType: "audio/mpeg", stem_type: "vocals", description: "主唱" },
                    { url: "https://remote/bgm.mp3", mimeType: "audio/mpeg", stem_type: "bgm", description: "伴奏" },
                ],
            }),
            outputs: [
                { outputIndex: 0, mediaType: "audio", resourceId: "res-vocals" },
                { outputIndex: 1, mediaType: "audio", resourceId: "res-bgm" },
            ],
        };
        const parsed = parseBackendGenerationResult(task);
        expect(parsed.audios).toHaveLength(2);
        expect(parsed.audios?.[0]?.storageKey).toBe("resource:res-vocals");
        expect(parsed.audios?.[0]?.stem_type).toBe("vocals");
        expect(parsed.audios?.[1]?.storageKey).toBe("resource:res-bgm");
        expect(parsed.audios?.[1]?.stem_type).toBe("bgm");
    });

    test("parses video translation video + companion audio + subtitles metadata", () => {
        const task: GenerationTask = {
            id: "task-trans-1",
            type: "canvas_video",
            status: "succeeded",
            resultJson: JSON.stringify({
                video: { url: "https://remote/out.mp4", mimeType: "video/mp4" },
                audio: { url: "https://remote/dub.wav", mimeType: "audio/wav" },
                metadata: {
                    subtitles: {
                        origin_text: "1\n00:00:00,000 --> 00:00:02,000\n你好\n",
                        translated_text: "1\n00:00:00,000 --> 00:00:02,000\nHello\n",
                        target_lang: "en",
                        format: "srt",
                    },
                },
            }),
            outputs: [
                { outputIndex: 0, mediaType: "video", resourceId: "res-vid" },
                { outputIndex: 1, mediaType: "audio", resourceId: "res-aud" },
            ],
        };
        const parsed = parseBackendGenerationResult(task);
        expect(parsed.video?.storageKey).toBe("resource:res-vid");
        expect(parsed.audio?.storageKey).toBe("resource:res-aud");
        expect(parsed.metadata?.subtitles?.target_lang).toBe("en");
        expect(parsed.metadata?.subtitles?.translated_text).toContain("Hello");
    });

    test("builds dense audios[] without resultJson when multiple audio outputs exist", () => {
        const task: GenerationTask = {
            id: "task-stem-no-json",
            type: "canvas_audio",
            status: "succeeded",
            outputs: [
                { outputIndex: 0, mediaType: "audio", resourceId: "res-stem-0" },
                { outputIndex: 1, mediaType: "audio", resourceId: "res-stem-1" },
            ],
        };
        const parsed = parseBackendGenerationResult(task);
        expect(parsed.audios).toHaveLength(2);
        expect(parsed.audios?.[0]?.storageKey).toBe("resource:res-stem-0");
        expect(parsed.audios?.[1]?.storageKey).toBe("resource:res-stem-1");
    });

    test("manual catalog refresh preserves dedicated Seed Audio 1.5 tools without leaking into audio picker", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV 官方算力",
            baseUrl: "https://beeftv.app",
            interfaceType: "openai",
            credentialRef: "beeftv",
            models: [],
        });
        const refreshed = applyFetchedChannelModelCatalog(channel, {
            models: ["seed-audio-1.5", "seed-audio-1.5-stem-separation", "seed-audio-1.5-video-dubbing", "seed-audio-1.5-video-translation"],
            catalog: [
                { id: "seed-audio-1.5", supportedEndpointTypes: ["managed-media-v1"], mediaCapabilitiesVersion: "managed-media-v1", mediaCapabilities: seedAudio15Cap },
                { id: "seed-audio-1.5-stem-separation", supportedEndpointTypes: ["managed-media-v1"], mediaCapabilitiesVersion: "managed-media-v1", mediaCapabilities: { audio: { operations: ["stem_separation"], options: ["output_format", "sample_rate"], referenceKinds: ["audio"], maxOutputs: 6 } } },
                { id: "seed-audio-1.5-video-dubbing", supportedEndpointTypes: ["managed-media-v1"], mediaCapabilitiesVersion: "managed-media-v1", mediaCapabilities: { audio: { operations: ["video_dubbing"], options: ["output_format", "sample_rate"], referenceKinds: ["video", "audio"], maxOutputs: 1 } } },
                { id: "seed-audio-1.5-video-translation", supportedEndpointTypes: ["managed-media-v1"], mediaCapabilitiesVersion: "managed-media-v1", mediaCapabilities: { video: { operations: ["video_translation"], options: ["target_language", "output_format", "sample_rate"], referenceKinds: ["video", "subtitle"], maxOutputs: 2 } } },
            ],
        });
        const cfg: AiConfig = { ...defaultConfig, channels: [refreshed] };
        const audioOpts = modelOptionsFromChannels(cfg.channels);
        expect(audioOpts).toContain("beeftv::seed-audio-1.5");
        expect(audioOpts).not.toContain("beeftv::seed-audio-1.5-stem-separation");
        expect(audioOpts).not.toContain("beeftv::seed-audio-1.5-video-dubbing");
        expect(audioOpts).not.toContain("beeftv::seed-audio-1.5-video-translation");
        expect(findDeclaredMediaTool(cfg, "video", "video_translation")?.modelId).toBe("seed-audio-1.5-video-translation");
        expect(findDeclaredMediaTool(cfg, "audio", "stem_separation")?.modelId).toBe("seed-audio-1.5-stem-separation");
        expect(findDeclaredMediaTool(cfg, "audio", "video_dubbing")?.modelId).toBe("seed-audio-1.5-video-dubbing");
    });
});

describe("Seed Audio 1.5 node hover toolbar integration", () => {
    function makeCtx(node: CanvasNodeData, handlers: Partial<ToolbarHandlers> = {}): ToolContext {
        return {
            selectedCount: 1,
            selectedNodeTypes: new Set([node.type]),
            selectedVideoCount: node.type === CanvasNodeType.Video ? 1 : 0,
            canvasTool: "move",
            workspaceMode: "professional",
            isProjectLinked: false,
            canUndo: false,
            canRedo: false,
            node,
            nodeMetadata: node.metadata,
            extractingVideoFrames: false,
            extractingAudio: false,
            trimmingVideo: false,
            mergingVideos: false,
            addPanelOpen: false,
            appearancePanelOpen: false,
            settingsPanelOpen: false,
            handlers: handlers as ToolbarHandlers,
        };
    }

    test("audio node exposes stemSeparation in primary toolbar", () => {
        const audioNode: CanvasNodeData = {
            id: "aud-1",
            type: CanvasNodeType.Audio,
            title: "混音",
            position: { x: 0, y: 0 },
            width: 320,
            height: 120,
            metadata: { storageKey: "resource:res-1", content: "/api/resources/res-1/file" },
        };
        let triggered = false;
        const ctx = makeCtx(audioNode, { onNodeStemSeparation: () => { triggered = true; } });
        const tool = resolveToolbarTools("node-hover", ctx, null).find((item) => item.id === "stemSeparation");
        expect(tool).toBeDefined();
        expect(tool?.nodeToolbar?.group).toBe("primary");
        tool?.run(ctx);
        expect(triggered).toBe(true);
    });

    test("video node exposes videoDubbing and videoTranslation inside video processing menu", () => {
        const videoNode: CanvasNodeData = {
            id: "vid-1",
            type: CanvasNodeType.Video,
            title: "片段",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { storageKey: "resource:res-v1", content: "/api/resources/res-v1/file" },
        };
        const clicked: string[] = [];
        const ctx = makeCtx(videoNode, {
            onNodeVideoDubbing: () => clicked.push("dub"),
            onNodeVideoTranslation: () => clicked.push("translate"),
        });
        const registryTools = resolveToolbarTools("node-hover", ctx, null);
        const toolbarTools: ToolbarTool[] = registryTools.map((tool) => ({
            id: tool.id,
            label: typeof tool.displayLabel === "string" ? tool.displayLabel : tool.id,
            icon: null,
            group: "more",
            order: tool.defaultOrder,
            onClick: () => tool.run(ctx),
        }));
        const sections = resolveVideoToolbarSections({
            containerWidth: 1200,
            registryToolbarTools: toolbarTools,
            onExtractVideoFrames: () => {},
        });
        const processingIds = sections.videoProcessingTools.map((t) => t.id);
        expect(processingIds).toContain("videoDubbing");
        expect(processingIds).toContain("videoTranslation");
        sections.videoProcessingTools.find((t) => t.id === "videoDubbing")?.onClick();
        sections.videoProcessingTools.find((t) => t.id === "videoTranslation")?.onClick();
        expect(clicked).toEqual(["dub", "translate"]);
    });
});

describe("Server-declared media_capabilities single source of truth", () => {
    test("opaque TTS model renders controls, voice labels, and ranges purely from server media_capabilities", () => {
        const sanitized = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice", "speed", "pitch", "volume", "instructions"],
                reference_kinds: ["image", "audio"],
                max_outputs: 1,
                output_formats: ["mp3", "flac"],
                controls: {
                    voice: {
                        type: "string",
                        enum: ["custom_narrator_v9", "custom_hero_v9"],
                        labels: { custom_narrator_v9: "旁白大师 V9", custom_hero_v9: "热血主角 V9" },
                        default: "custom_narrator_v9",
                        required: true,
                    },
                    speed: { type: "number", min: 0.75, max: 1.5, default: 1.0 },
                    pitch: { type: "number", min: -6, max: 6, default: 0 },
                    volume: { type: "number", min: 0.1, max: 5.0, default: 1.0 },
                    instructions: { type: "string" },
                },
            },
        });
        expect(sanitized?.audio?.outputFormats).toEqual(["mp3", "flac"]);
        const profile = audioSpeechProfile("beeftv::opaque-future-tts-v9", sanitized?.audio);
        expect(profile.declared).toBe(true);
        expect(profile.showVoice).toBe(true);
        expect(profile.voices).toEqual([
            { value: "custom_narrator_v9", label: "旁白大师 V9" },
            { value: "custom_hero_v9", label: "热血主角 V9" },
        ]);
        expect(profile.formats.map((f) => f.value)).toEqual(["mp3", "flac"]);
        expect(profile.speedMin).toBe(0.75);
        expect(profile.speedMax).toBe(1.5);
        expect(profile.pitchMin).toBe(-6);
        expect(profile.pitchMax).toBe(6);
        expect(profile.volumeMin).toBe(0.1);
        expect(profile.volumeMax).toBe(5);
        expect(profile.supportsMediaReferences).toBe(true);

        // Switching from another family's built-in voice resets cleanly to server default,
        // while keeping custom cloned IDs intact.
        expect(normalizeAudioVoiceValue("alloy", "beeftv::opaque-future-tts-v9", profile)).toBe("custom_narrator_v9");
        expect(normalizeAudioVoiceValue("male-qn-qingse", "beeftv::opaque-future-tts-v9", profile)).toBe("custom_narrator_v9");
        expect(normalizeAudioVoiceValue("user-cloned-voice-42", "beeftv::opaque-future-tts-v9", profile)).toBe("user-cloned-voice-42");

        const settings = resolveAudioSpeechSettings("beeftv::opaque-future-tts-v9", { audioVoice: "custom_hero_v9", audioPitch: "10", audioVolume: "4" }, profile);
        expect(settings.audioPitch).toBe("6");
        expect(settings.audioVolume).toBe("4");
        expect(audioSettingsSummary({ model: "beeftv::opaque-future-tts-v9", ...settings }, profile)).toContain("热血主角 V9");
    });

    test("opaque music model reflects bitrate and output_formats purely from server declaration", () => {
        const sanitized = sanitizeMediaCapabilities({
            audio: {
                operations: ["generate"],
                options: ["lyrics", "sample_rate", "bitrate"],
                reference_kinds: [],
                max_outputs: 1,
                output_formats: ["mp3"],
                controls: {
                    sample_rate: { type: "number", enum: [24000, 44100], default: 44100 },
                    bitrate: { type: "number", enum: [128000, 256000], default: 256000 },
                },
            },
        });
        const profile = audioSpeechProfile("beeftv::opaque-music-v9", sanitized?.audio);
        expect(profile.showVoice).toBe(false);
        expect(profile.showSpeed).toBe(false);
        expect(profile.defaultBitrate).toBe(256000);
        expect(audioSettingsSummary({ model: "beeftv::opaque-music-v9", audioFormat: "mp3", audioSampleRate: "44100" }, profile)).toBe("MP3 · 44.1 kHz · 256 kbps");
    });

    test("tool helpers prefer server-declared control labels for new formats, levels, and languages", () => {
        const cap = sanitizeMediaCapabilities({
            video: {
                operations: ["video_translation"],
                options: ["target_language", "dialogue_enhancement", "output_format"],
                reference_kinds: ["video"],
                max_outputs: 2,
                controls: {
                    target_language: { type: "string", enum: ["yue", "zh"], labels: { yue: "粤语 (yue)", zh: "普通话 (zh)" }, required: true },
                    dialogue_enhancement: { type: "string", enum: ["off", "high"], labels: { off: "不增强", high: "强力降噪" }, default: "off" },
                    output_format: { type: "string", enum: ["ogg_opus"], labels: { ogg_opus: "Opus 封装" }, default: "ogg_opus" },
                },
            },
        })?.video;
        expect(translationLanguageLabel("yue", cap)).toBe("粤语 (yue)");
        expect(translationLanguageLabel("zh", cap)).toBe("普通话 (zh)");
        expect(allowedDialogueEnhancementOptions(cap)).toEqual([
            { value: "off", label: "不增强" },
            { value: "high", label: "强力降噪" },
        ]);
        expect(allowedFormatsFromCapability(cap)).toEqual([{ value: "ogg_opus", label: "Opus 封装" }]);
    });

    test("declared bigtts/ICL voice lists preserve custom ICL_* and *_bigtts IDs while non-bigtts models reject them", () => {
        const seed10Cap = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice", "speed", "pitch", "volume", "instructions"],
                reference_kinds: ["image", "audio"],
                max_outputs: 1,
                output_formats: ["mp3"],
                controls: {
                    voice: {
                        type: "string",
                        enum: ["auto", "zh_female_cancan_uranus_bigtts"],
                        labels: { auto: "自动（全能参考）", zh_female_cancan_uranus_bigtts: "灿灿女声" },
                        default: "auto",
                    },
                },
            },
        })?.audio;
        const seed10Profile = audioSpeechProfile("beeftv::seed-audio-1.0", seed10Cap);
        expect(normalizeAudioVoiceValue("ICL_uranus_en_female_charlie_tob", "beeftv::seed-audio-1.0", seed10Profile)).toBe("ICL_uranus_en_female_charlie_tob");
        expect(normalizeAudioVoiceValue("zh_male_custom_uranus_bigtts", "beeftv::seed-audio-1.0", seed10Profile)).toBe("zh_male_custom_uranus_bigtts");
        expect(normalizeAudioVoiceValue("male-qn-qingse", "beeftv::seed-audio-1.0", seed10Profile)).toBe("auto");

        const speechCap = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice", "speed"],
                reference_kinds: [],
                max_outputs: 1,
                output_formats: ["mp3"],
                controls: {
                    voice: {
                        type: "string",
                        enum: ["male-qn-qingse", "female-shaonv"],
                        labels: { "male-qn-qingse": "青涩青年", "female-shaonv": "少女" },
                        default: "male-qn-qingse",
                        required: true,
                    },
                },
            },
        })?.audio;
        const speechProfile = audioSpeechProfile("beeftv::minimax-speech-2.8-hd", speechCap);
        expect(normalizeAudioVoiceValue("ICL_uranus_en_female_charlie_tob", "beeftv::minimax-speech-2.8-hd", speechProfile)).toBe("male-qn-qingse");
        expect(normalizeAudioVoiceValue("zh_female_cancan_uranus_bigtts", "beeftv::minimax-speech-2.8-hd", speechProfile)).toBe("male-qn-qingse");
        expect(normalizeAudioVoiceValue("cloned-voice-abc", "beeftv::minimax-speech-2.8-hd", speechProfile)).toBe("cloned-voice-abc");
    });

    test("multi-capability model combining generic audio synthesize with upscale stays visible and future enhancement levels pass through", () => {
        const combined = sanitizeMediaCapabilities({
            audio: { operations: ["synthesize"], options: ["voice"], reference_kinds: [], max_outputs: 1 },
            upscale: { operations: ["upscale"], options: ["upscale_factor"], reference_kinds: ["image"], max_outputs: 1 },
        });
        expect(isDedicatedMediaToolCapability(combined)).toBe(false);

        const futureTrans = sanitizeMediaCapabilities({
            video: {
                operations: ["video_translation"],
                options: ["target_language", "dialogue_enhancement"],
                reference_kinds: ["video"],
                max_outputs: 2,
                output_formats: ["mp4"],
                controls: {
                    dialogue_enhancement: { type: "string", enum: ["off", "ultra"], labels: { off: "关闭", ultra: "极致降噪" }, default: "ultra" },
                },
            },
        })?.video;
        expect(allowedDialogueEnhancementOptions(futureTrans)).toEqual([
            { value: "off", label: "关闭" },
            { value: "ultra", label: "极致降噪" },
        ]);
        // Video output_formats ("mp4") must never leak into companion audio format selector
        expect(allowedFormatsFromCapability(futureTrans).map((f) => f.value)).toEqual(["mp3", "wav", "ogg_opus"]);
    });
});
