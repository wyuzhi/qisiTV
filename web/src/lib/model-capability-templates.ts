import type { ModelCapability } from "@/stores/use-config-store";
import type { ModelCapabilityConfig } from "@/lib/model-capabilities";
import { IMAGE_RATIOS, imagePresetForRatio } from "@/lib/image-size-presets";

export type ModelCapabilityTemplate = {
    id: string;
    label: string;
    capability: ModelCapability;
    description: string;
    keywords: string[];
    build: () => ModelCapabilityConfig;
};

const ALL_3_TIER_RATIOS = IMAGE_RATIOS;

function standard3TierPresets() {
    return (["1k", "2k", "4k"] as const).flatMap((tier) => ALL_3_TIER_RATIOS.map((ratio) => imagePresetForRatio(tier, ratio)));
}

function presetsForTiers(tiers: ReadonlyArray<"1k" | "1.5k" | "2k" | "3k" | "4k">, ratios: string[] = IMAGE_RATIOS) {
    return tiers.flatMap((tier) => ratios.map((ratio) => imagePresetForRatio(tier, ratio)));
}

export const MODEL_CAPABILITY_TEMPLATES: ModelCapabilityTemplate[] = [
    // Image templates
    {
        id: "img-gpt-26",
        label: "GPT Image 2.6（多格式 GIF/SVG + 复杂度）",
        capability: "image",
        description: "1K/2K/4K 完整比例、透明背景、PNG/JPEG/GIF/SVG 与复杂度控制",
        keywords: ["gpt-image-2.6", "image2.6"],
        build: () => {
            const presets = standard3TierPresets();
            return {
                version: 1,
                image: {
                    references: { promptMaxChars: 32000, maxImages: 16, maxImageBytes: 30 * 1024 * 1024, maskSupported: true },
                    size: { parameter: "size", values: presets.map((p) => p.size), default: "1024x1024", allowCustom: true, presets },
                    quality: { supported: true, values: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
                    transparentBackground: { supported: true, default: false },
                    responseFormat: { supported: true },
                    outputFormat: { supported: true, values: ["png", "jpeg", "gif", "svg"], default: "png" },
                    controls: {
                        complexity: { type: "string", enum: ["low", "medium", "high"], default: "medium" },
                        frame_count: { type: "integer", min: 2, max: 16, step: 1, visible_when: { output_format: "gif" } },
                        frame_duration_ms: { type: "integer", min: 10, max: 10000, step: 10, visible_when: { output_format: "gif" } },
                        "svg.reasoning.effort": { type: "string", enum: ["low", "medium", "high"], default: "medium", visible_when: { output_format: "svg" } },
                    },
                    maxOutputs: 8,
                },
            };
        },
    },
    {
        id: "img-gpt-25",
        label: "GPT Image 2.5 / OpenAI Images 兼容",
        capability: "image",
        description: "1K/2K/4K 完整比例、蒙版编辑、透明背景、PNG/JPEG",
        keywords: ["gpt-image", "dall-e", "openai"],
        build: () => {
            const presets = standard3TierPresets();
            return {
                version: 1,
                image: {
                    references: { promptMaxChars: 32000, maxImages: 16, maxImageBytes: 30 * 1024 * 1024, maskSupported: true },
                    size: { parameter: "size", values: presets.map((p) => p.size), default: "1024x1024", allowCustom: true, presets },
                    quality: { supported: true, values: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
                    transparentBackground: { supported: true, default: false },
                    responseFormat: { supported: true },
                    outputFormat: { supported: true, values: ["png", "jpeg"], default: "png" },
                    maxOutputs: 8,
                },
            };
        },
    },
    {
        id: "img-seedream-55",
        label: "Seedream 5.5 / 5.0（1K/1.5K/2K + 图层拆分）",
        capability: "image",
        description: "1K/1.5K/2K 与自定义尺寸、透明背景、图层拆分、AI 水印",
        keywords: ["seedream", "doubao-seedream", "dola-seedream"],
        build: () => {
            const presets = presetsForTiers(["1k", "1.5k", "2k"]);
            return {
                version: 1,
                image: {
                    references: { promptMaxChars: 32000, maxImages: 10, maxImageBytes: 30 * 1024 * 1024, maskSupported: false },
                    size: { parameter: "size", values: ["1K", "1.5K", "2K"], default: "2K", allowCustom: true, presets },
                    quality: { supported: false, values: [], default: "standard" },
                    transparentBackground: { supported: true, default: false },
                    sequentialGeneration: { supported: false, default: false },
                    responseFormat: { supported: true },
                    outputFormat: { supported: true, values: ["png", "jpeg"], default: "png" },
                    controls: {
                        layer_decomposition: { type: "boolean", default: false },
                        "layer_decomposition_options.max_images": { type: "integer", min: 2, max: 100, step: 1, default: 30, visible_when: { layer_decomposition: true } },
                        "layer_decomposition_options.text_recognition": { type: "boolean", default: true, visible_when: { layer_decomposition: true } },
                        watermark: { type: "boolean", default: false },
                        "optimize_prompt_options.mode": { type: "string", enum: ["standard"], default: "standard" },
                    },
                    maxOutputs: 1,
                },
            };
        },
    },
    {
        id: "img-gemini-nano-banana",
        label: "Nano Banana / Gemini Image（比例 + 1K/2K/4K）",
        capability: "image",
        description: "通过 aspect_ratio 发送比例，适合 Gemini / Nano Banana 系列",
        keywords: ["nano-banana", "gemini", "imagen"],
        build: () => {
            const presets = standard3TierPresets();
            return {
                version: 1,
                image: {
                    references: { promptMaxChars: 32000, maxImages: 14, maxImageBytes: 30 * 1024 * 1024, maskSupported: false },
                    size: { parameter: "aspect_ratio", values: ["auto", ...ALL_3_TIER_RATIOS], default: "1:1", allowCustom: false, presets },
                    quality: { supported: true, values: ["1k", "2k", "4k"], default: "2k" },
                    transparentBackground: { supported: false, default: false },
                    responseFormat: { supported: false },
                    outputFormat: { supported: false },
                    maxOutputs: 4,
                },
            };
        },
    },
    {
        id: "img-flux-qwen-generic",
        label: "Flux / Qwen Image / 通用生图（安全基础模板）",
        capability: "image",
        description: "基础 1K/2K 比例、最多 4 张参考图、允许自定义 W×H，不发送多余字段",
        keywords: ["flux", "qwen", "ideogram", "recraft", "sdxl"],
        build: () => {
            const presets = presetsForTiers(["1k", "2k"]);
            return {
                version: 1,
                image: {
                    references: { promptMaxChars: 8000, maxImages: 4, maxImageBytes: 20 * 1024 * 1024, maskSupported: false },
                    size: { parameter: "size", values: presets.map((p) => p.size), default: "1024x1024", allowCustom: true, presets },
                    quality: { supported: false, values: [], default: "auto" },
                    transparentBackground: { supported: false, default: false },
                    responseFormat: { supported: true },
                    outputFormat: { supported: false },
                    maxOutputs: 4,
                },
            };
        },
    },

    // Video templates
    {
        id: "vid-generic-safe",
        label: "通用安全视频（文生/图生，不附带专属字段）",
        capability: "video",
        description: "适合中转站或未知第三方视频模型：4-10s、720p/1080p、16:9/9:16/1:1",
        keywords: ["video", "sora", "runway", "luma", "pika"],
        build: () => ({
            version: 1,
            video: {
                references: { promptMaxChars: 0, minImages: 0, maxImages: 2, maxImageBytes: 20 * 1024 * 1024, maxVideos: 0, maxVideoBytes: 0, maxVideoDurationSeconds: 0, maxAudios: 0, maxAudioBytes: 0, maxAudioDurationSeconds: 0 },
                duration: { selection: "enum", values: [5, 10], default: 5 },
                ratios: ["16:9", "9:16", "1:1"],
                defaultRatio: "16:9",
                resolutions: ["720p", "1080p"],
                defaultResolution: "720p",
                generateAudio: { supported: false, default: false },
                watermark: { supported: false, default: false },
                operations: ["text_to_video", "image_to_video"],
                defaultOperation: "text_to_video",
            },
        }),
    },
    {
        id: "vid-seedance-25",
        label: "Seedance 2.0 / 2.5（全能参考 + 样片/尾帧/联网）",
        capability: "video",
        description: "支持 9 图 + 3 视频 + 3 音频全能参考、4-15s、480p/720p/1080p、联网搜索与样片",
        keywords: ["seedance", "doubao-seedance", "dreamina"],
        build: () => ({
            version: 1,
            video: {
                references: { promptMaxChars: 0, minImages: 0, maxImages: 9, maxImageBytes: 30 * 1024 * 1024, maxVideos: 3, maxVideoBytes: 50 * 1024 * 1024, maxVideoDurationSeconds: 15, maxAudios: 3, maxAudioBytes: 15 * 1024 * 1024, maxAudioDurationSeconds: 15 },
                duration: { selection: "enum", values: [-1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], default: 5 },
                ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"],
                defaultRatio: "16:9",
                resolutions: ["480p", "720p", "1080p"],
                defaultResolution: "720p",
                generateAudio: { supported: true, default: true },
                watermark: { supported: true, default: false },
                draft: { supported: true, default: false },
                returnLastFrame: { supported: true, default: false },
                webSearch: { supported: true, default: false },
                operations: ["text_to_video", "image_to_video", "reference_to_video", "extend", "inpaint", "replace_element", "style_transfer", "draft_to_final"],
                defaultOperation: "text_to_video",
                taskTypeConstraints: true,
            },
        }),
    },
    {
        id: "vid-kling-veo-vidu",
        label: "Kling / Veo / Vidu（5-10s + 同步音频）",
        capability: "video",
        description: "文生/图生视频、首尾帧最多 2 张图、720p/1080p、同步音频",
        keywords: ["kling", "veo", "vidu", "wan", "hailuo", "minimax"],
        build: () => ({
            version: 1,
            video: {
                references: { promptMaxChars: 0, minImages: 0, maxImages: 2, maxImageBytes: 20 * 1024 * 1024, maxVideos: 0, maxVideoBytes: 0, maxVideoDurationSeconds: 0, maxAudios: 0, maxAudioBytes: 0, maxAudioDurationSeconds: 0 },
                duration: { selection: "range", min: 5, max: 10, step: 1, default: 5 },
                ratios: ["16:9", "9:16", "1:1"],
                defaultRatio: "16:9",
                resolutions: ["720p", "1080p"],
                defaultResolution: "1080p",
                generateAudio: { supported: true, default: true },
                watermark: { supported: false, default: false },
                operations: ["text_to_video", "image_to_video"],
                defaultOperation: "text_to_video",
            },
        }),
    },

    // Text templates
    {
        id: "txt-vision-reasoning",
        label: "多模态推理对话（支持图片 + 思考模式）",
        capability: "text",
        description: "流式输出、思考开关、支持最多 10 张图片输入",
        keywords: ["gpt-5", "claude", "gemini", "deepseek", "qwen", "grok"],
        build: () => ({
            version: 1,
            text: {
                streaming: true,
                thinking: true,
                references: { promptMaxChars: 128000, maxImages: 10, maxImageBytes: 20 * 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 },
            },
        }),
    },
    {
        id: "txt-plain-chat",
        label: "纯文本对话（仅文本输入）",
        capability: "text",
        description: "不发送图片/视频附件，适合纯文本推理或轻量模型",
        keywords: ["chat", "text", "llama", "mistral"],
        build: () => ({
            version: 1,
            text: {
                streaming: true,
                thinking: false,
                references: { promptMaxChars: 64000, maxImages: 0, maxImageBytes: 0, maxVideos: 0, maxVideoBytes: 0 },
            },
        }),
    },

    // Audio templates
    {
        id: "aud-openai-tts",
        label: "OpenAI Speech / 兼容 TTS",
        capability: "audio",
        description: "标准音色、MP3/WAV/Opus/FLAC、0.25x-4x 语速与配音指令",
        keywords: ["tts", "speech", "audio"],
        build: () => ({
            version: 1,
            audio: {
                operations: ["synthesize"],
                voices: ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"],
                defaultVoice: "alloy",
                formats: ["mp3", "wav", "opus", "aac", "flac", "pcm"],
                defaultFormat: "mp3",
                speedMin: 0.25,
                speedMax: 4,
                supportsInstructions: true,
            },
        }),
    },
    {
        id: "aud-minimax-music",
        label: "音乐生成模型（歌词 + 纯音乐）",
        capability: "audio",
        description: "音乐生成，MP3 输出，无需音色与语速",
        keywords: ["music", "suno", "udio"],
        build: () => ({
            version: 1,
            audio: {
                operations: ["generate"],
                voices: [],
                formats: ["mp3"],
                defaultFormat: "mp3",
                speedMin: 1,
                speedMax: 1,
            },
        }),
    },
];

export function templatesForCapability(capability: ModelCapability): ModelCapabilityTemplate[] {
    return MODEL_CAPABILITY_TEMPLATES.filter((item) => item.capability === capability);
}

export function matchRecommendedTemplate(capability: ModelCapability, modelName: string): ModelCapabilityTemplate | undefined {
    const normalized = modelName.trim().toLowerCase();
    const candidates = templatesForCapability(capability);
    return candidates.find((item) => item.keywords.some((kw) => normalized.includes(kw))) || candidates[0];
}
