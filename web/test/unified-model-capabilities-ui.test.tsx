import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AudioCapabilityEditor } from "../src/components/audio-capability-editor";
import { AudioSettingsPanel } from "../src/components/audio-settings-panel";
import { ImageDeclaredControls, imageDeclaredSummaryParts, isImageControlVisible } from "../src/components/image-declared-controls";
import { ImageSettingsPanel } from "../src/components/image-settings-panel";
import { ModelCapabilityEditor } from "../src/components/model-capability-editor";
import { ModelCapabilityTemplateBar } from "../src/components/model-capability-template-bar";
import { VideoSettingsPanel, videoSizeLabel } from "../src/components/video-settings-panel";
import { canvasThemes } from "../src/lib/canvas-theme";
import { buildGenerationConfig, videoModelSelectionPatch } from "../src/lib/canvas/canvas-generation-config";
import { buildImageGenerationMetadata, buildVideoGenerationMetadata } from "../src/lib/canvas/canvas-project-generation-metadata";
import { mergeManagedBeefTVCatalog } from "../src/lib/managed-beeftv-catalog";
import { sanitizeMediaCapabilities } from "../src/lib/media-capabilities";
import { MODEL_CAPABILITY_TEMPLATES, matchRecommendedTemplate } from "../src/lib/model-capability-templates";
import { defaultImageCapabilityConfig, modelCapabilityConfigFor, sanitizeServerImageCapability, type ImageCapabilityConfig, type VideoCapabilityConfig } from "../src/lib/model-capabilities";
import { IMAGE_RATIOS, imagePresetForRatio, imageSizePresets } from "../src/lib/image-size-presets";
import { resolveImageRequestSize, validateDeclaredImageSize } from "../src/services/api/image-validation";
import { filterVisibleModels, isModelHidden, isModelPinned, withToggledHiddenModel, withToggledPinnedModel } from "../src/lib/user-model-preferences";
import { ChannelModelSettings } from "../src/pages/settings/channel-model-settings";
import { createModelChannel, defaultConfig, type AiConfig } from "../src/stores/use-config-store";

function makeConfig(channel: ReturnType<typeof createModelChannel>, overrides: Partial<AiConfig> = {}): AiConfig {
    return {
        ...defaultConfig,
        channels: [channel],
        ...overrides,
    };
}

describe("统一模型能力与画布交互 UI", () => {
    test.each(["dola-seedream-5-5-261028", "dola-seedream-5-0-flash-260628"])("%s 保留四个基础项和画布批量张数", (model) => {
        const image = { ...defaultImageCapabilityConfig("openai-image", model), maxOutputs: 1 };
        const channel = createModelChannel({
            id: "beeftv",
            models: [model],
            modelProfiles: [{ model, capability: "image", protocol: "openai-image", capabilityConfig: { version: 1, image } }],
        });
        const modelKey = `beeftv::${model}`;
        const config = makeConfig(channel, { model: modelKey, imageModel: modelKey, canvasImageCount: "3" });
        const generation = buildGenerationConfig(config, undefined, "image");
        expect(generation.count).toBe("3");
        const html = renderToStaticMarkup(
            <ImageSettingsPanel config={generation} theme={canvasThemes.dark} onConfigChange={() => {}} />,
        );
        for (const label of ["分辨率", "宽高比", "生成张数", "图片格式"]) expect(html).toContain(label);
        expect(html).toContain("自定义生成张数");
        expect(html).toContain("PNG");
        expect(html).toContain("JPEG");
        expect(html).not.toContain("关联组图上限");
        expect(modelCapabilityConfigFor(config, modelKey).image?.maxOutputs).toBe(1);
    });

    test("只接受单张的新渠道模型仍显示四个基础项，自动规格保持只读", () => {
        const model = "new-image-model";
        const profile: ImageCapabilityConfig = {
            ...defaultImageCapabilityConfig("openai-image", model),
            size: { parameter: "none", values: [], default: "auto", allowCustom: false },
            outputFormat: { supported: false },
            maxOutputs: 1,
        };
        const channel = createModelChannel({
            id: "byok",
            models: [model],
            modelProfiles: [{ model, capability: "image", protocol: "openai-image", capabilityConfig: { version: 1, image: profile } }],
        });
        const modelKey = `byok::${model}`;
        const config = makeConfig(channel, { model: modelKey, imageModel: modelKey, canvasImageCount: "5" });
        const generation = buildGenerationConfig(config, undefined, "image");
        expect(generation.count).toBe("5");
        const html = renderToStaticMarkup(
            <ImageSettingsPanel config={generation} theme={canvasThemes.dark} onConfigChange={() => {}} />,
        );
        for (const label of ["分辨率", "宽高比", "生成张数", "图片格式"]) expect(html).toContain(label);
        expect(html.match(/由模型决定/g)).toHaveLength(3);
        expect(html).not.toContain("image-size-tiers");
        expect(html).not.toContain(">PNG<");
        expect(modelCapabilityConfigFor(config, modelKey).image?.maxOutputs).toBe(1);
    });

    test("GPT Image 2.6 渲染多档位、PNG/JPEG/GIF/SVG、条件控件与自定义尺寸", () => {
        const presets = (["1k", "2k", "4k"] as const).flatMap((tier) => IMAGE_RATIOS.map((ratio) => imagePresetForRatio(tier, ratio)));
        const imageCap: ImageCapabilityConfig = {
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
        };
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV 官方算力",
            models: ["gpt-image-2.6"],
            modelProfiles: [{ model: "gpt-image-2.6", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: imageCap } }],
        });

        const pngHtml = renderToStaticMarkup(
            <ImageSettingsPanel
                config={makeConfig(channel, { model: "beeftv::gpt-image-2.6", imageModel: "beeftv::gpt-image-2.6", size: "1024x1024", quality: "medium", outputFormat: "png" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(pngHtml).toContain("1K");
        expect(pngHtml).toContain("2K");
        expect(pngHtml).toContain("4K");
        expect(pngHtml).toContain("PNG");
        expect(pngHtml).toContain("GIF");
        expect(pngHtml).toContain("SVG");
        expect(pngHtml).toContain("画面复杂度");
        expect(pngHtml).toContain("自定义比例 / 尺寸");
        expect(pngHtml).not.toContain("GIF 帧数");
        expect(pngHtml).not.toContain("SVG 推理强度");

        const gifConfig = makeConfig(channel, {
            model: "beeftv::gpt-image-2.6",
            imageModel: "beeftv::gpt-image-2.6",
            size: "1024x1024",
            outputFormat: "gif",
            imageControls: { complexity: "high", frame_count: 8 },
        });
        const gifHtml = renderToStaticMarkup(<ImageSettingsPanel config={gifConfig} theme={canvasThemes.dark} onConfigChange={() => {}} />);
        expect(gifHtml).toContain("GIF 帧数");
        expect(gifHtml).toContain("单帧时长 (ms)");
        expect(gifHtml).not.toContain("SVG 推理强度");
        expect(imageDeclaredSummaryParts(imageCap, gifConfig, "")).toEqual(["GIF", "复杂度高"]);

        const svgHtml = renderToStaticMarkup(
            <ImageSettingsPanel
                config={makeConfig(channel, { model: "beeftv::gpt-image-2.6", imageModel: "beeftv::gpt-image-2.6", size: "1024x1024", outputFormat: "svg" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(svgHtml).toContain("SVG 推理强度");
        expect(svgHtml).not.toContain("GIF 帧数");

        const transparentHtml = renderToStaticMarkup(
            <ImageSettingsPanel
                config={makeConfig(channel, { model: "beeftv::gpt-image-2.6", imageModel: "beeftv::gpt-image-2.6", size: "1024x1024", transparentBackground: "true", outputFormat: "png" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(transparentHtml).toMatch(/disabled=""[^>]*>JPEG/);
        expect(transparentHtml).toMatch(/disabled=""[^>]*>SVG/);

        for (const staleOpaque of ["jpeg", "svg"] as const) {
            const staleConfig = makeConfig(channel, {
                model: "beeftv::gpt-image-2.6",
                imageModel: "beeftv::gpt-image-2.6",
                size: "1024x1024",
                transparentBackground: "true",
                outputFormat: staleOpaque,
            });
            const staleHtml = renderToStaticMarkup(
                <ImageSettingsPanel config={staleConfig} theme={canvasThemes.dark} onConfigChange={() => {}} />,
            );
            expect(staleHtml).toMatch(/aria-pressed="true"[^>]*>PNG/);
            expect(staleHtml).toMatch(/disabled=""[^>]*aria-pressed="false"[^>]*>JPEG/);
            expect(staleHtml).toMatch(/disabled=""[^>]*aria-pressed="false"[^>]*>SVG/);
            expect(staleHtml).not.toContain("SVG 推理强度");
            expect(imageDeclaredSummaryParts(imageCap, staleConfig, "")).toEqual([]);
        }
    });

    test("Seedream 5.5 渲染 1K/1.5K/2K 并在开启图层拆分时显示条件参数", () => {
        const presets = (["1k", "1.5k", "2k"] as const).flatMap((tier) => IMAGE_RATIOS.map((ratio) => imagePresetForRatio(tier, ratio)));
        const seedreamCap: ImageCapabilityConfig = {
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
        };
        const channel = createModelChannel({
            id: "beeftv",
            models: ["dola-seedream-5-5-261028"],
            modelProfiles: [{ model: "dola-seedream-5-5-261028", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: seedreamCap } }],
        });

        const normalHtml = renderToStaticMarkup(
            <ImageSettingsPanel
                config={makeConfig(channel, { model: "beeftv::dola-seedream-5-5-261028", imageModel: "beeftv::dola-seedream-5-5-261028", size: "2K", seedreamMode: "image" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(normalHtml).toContain("1.5K");
        expect(normalHtml).toContain("自适应");
        expect(normalHtml).toContain("自定义比例 / 尺寸");
        expect(normalHtml).not.toContain("最大图层数");

        const layersHtml = renderToStaticMarkup(
            <ImageSettingsPanel
                config={makeConfig(channel, { model: "beeftv::dola-seedream-5-5-261028", imageModel: "beeftv::dola-seedream-5-5-261028", size: "2K", seedreamMode: "layers" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(layersHtml).toContain("最大图层数");
        expect(layersHtml).toContain("文字识别拆分");
    });

    test("多项通用扩展参数自动折叠为 Krea 风格摘要行", () => {
        const hyCap: ImageCapabilityConfig = {
            references: { promptMaxChars: 8000, maxImages: 4, maxImageBytes: 20 * 1024 * 1024, maskSupported: false },
            size: {
                parameter: "size",
                values: ["1024x1024", "576x1344"],
                default: "1024x1024",
                allowCustom: false,
                presets: [
                    { tier: "1k", ratio: "1:1", width: 1024, height: 1024, size: "1024x1024" },
                    { tier: "1k", ratio: "9:21", width: 576, height: 1344, size: "576x1344" },
                ],
            },
            quality: { supported: false, values: [], default: "auto" },
            transparentBackground: { supported: false, default: false },
            responseFormat: { supported: false },
            outputFormat: { supported: false },
            controls: {
                revise: { type: "boolean", default: true },
                footnote: { type: "string", max_chars: 16 },
                seed: { type: "integer", min: 0, max: 2147483647 },
            },
            maxOutputs: 1,
        };
        const html = renderToStaticMarkup(
            <ImageDeclaredControls
                profile={hyCap}
                config={defaultConfig}
                seedream=""
                onControlsChange={() => {}}
            />,
        );
        expect(html).toContain("更多参数");
        expect(html).toContain("提示词自动润色 开");
        expect(isImageControlVisible({ type: "integer", visible_when: { output_format: "gif" } }, { output_format: "gif" })).toBe(true);
        expect(isImageControlVisible({ type: "integer", visible_when: { output_format: "gif" } }, { output_format: "png" })).toBe(false);
    });

    test("Seedance 2.5 视频面板展示联网搜索开关、参考素材提示与任意比例标签", () => {
        const videoCap: VideoCapabilityConfig = {
            references: { promptMaxChars: 0, minImages: 0, maxImages: 9, maxImageBytes: 30 * 1024 * 1024, maxVideos: 3, maxVideoBytes: 50 * 1024 * 1024, maxVideoDurationSeconds: 15, maxAudios: 3, maxAudioBytes: 15 * 1024 * 1024, maxAudioDurationSeconds: 15 },
            duration: { selection: "enum", values: [-1, 5, 10], default: 5 },
            ratios: ["16:9", "9:16", "3:2", "2:3", "adaptive"],
            defaultRatio: "16:9",
            resolutions: ["480p", "720p", "1080p"],
            defaultResolution: "720p",
            generateAudio: { supported: true, default: true },
            watermark: { supported: true, default: false },
            webSearch: { supported: true, default: false },
            operations: ["text_to_video", "image_to_video", "reference_to_video"],
            defaultOperation: "text_to_video",
        };
        const channel = createModelChannel({
            id: "beeftv",
            models: ["doubao-seedance-2-5-pro"],
            modelProfiles: [{ model: "doubao-seedance-2-5-pro", capability: "video", protocol: "volcengine-ark-video", videoCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, video: videoCap } }],
        });
        const html = renderToStaticMarkup(
            <VideoSettingsPanel
                config={makeConfig(channel, { model: "beeftv::doubao-seedance-2-5-pro", videoWebSearch: "true", size: "3:2" })}
                hasReferenceMedia
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(html).toContain("联网搜索");
        expect(html).toContain("联网搜索仅在纯文生视频时生效");
        expect(videoSizeLabel("3:2")).toBe("3:2");
        expect(videoSizeLabel("2:3")).toBe("2:3");
        expect(videoSizeLabel("9:21")).toBe("9:21");
    });

    test("音频设置面板按 BYOK capabilityConfig.audio 动态渲染音色、格式与音乐模式", () => {
        const ttsChannel = createModelChannel({
            id: "custom-audio",
            models: ["my-custom-tts", "my-custom-music"],
            modelProfiles: [
                {
                    model: "my-custom-tts",
                    capability: "audio",
                    protocol: "openai-audio-speech",
                    capabilityConfig: {
                        version: 1,
                        audio: {
                            operations: ["synthesize"],
                            voices: ["studio_host", "warm_narrator"],
                            defaultVoice: "studio_host",
                            formats: ["mp3", "flac"],
                            defaultFormat: "flac",
                            speedMin: 0.5,
                            speedMax: 2,
                            supportsPitch: true,
                            supportsVolume: true,
                            supportsInstructions: true,
                        },
                    },
                },
                {
                    model: "my-custom-music",
                    capability: "audio",
                    protocol: "openai-audio-speech",
                    capabilityConfig: {
                        version: 1,
                        audio: {
                            operations: ["generate"],
                            voices: [],
                            formats: ["mp3"],
                            defaultFormat: "mp3",
                        },
                    },
                },
            ],
        });

        const ttsHtml = renderToStaticMarkup(
            <AudioSettingsPanel
                config={makeConfig(ttsChannel, { model: "custom-audio::my-custom-tts", audioModel: "custom-audio::my-custom-tts", audioFormat: "flac" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(ttsHtml).toContain("studio_host");
        expect(ttsHtml).toContain("warm_narrator");
        expect(ttsHtml).toContain("高级输出");
        expect(ttsHtml).toContain("FLAC");
        expect(ttsHtml).toContain("声调");
        expect(ttsHtml).toContain("音量");
        expect(ttsHtml).toContain("声音指令");

        const musicHtml = renderToStaticMarkup(
            <AudioSettingsPanel
                config={makeConfig(ttsChannel, { model: "custom-audio::my-custom-music", audioModel: "custom-audio::my-custom-music" })}
                theme={canvasThemes.dark}
                onConfigChange={() => {}}
            />,
        );
        expect(musicHtml).not.toContain("音色");
        expect(musicHtml).not.toContain("语速");
        expect(musicHtml).toContain("MP3");
    });

    test("用户隐藏与置顶偏好在官方目录刷新后保持不丢失", () => {
        const pinnedKey = "beeftv::gpt-image-2.6";
        const hiddenKey = "beeftv::legacy-model";
        let prefs = withToggledPinnedModel(undefined, pinnedKey);
        prefs = withToggledHiddenModel(prefs, hiddenKey);
        const beforeConfig = makeConfig(
            createModelChannel({ id: "beeftv", name: "BeefTV 官方算力", pinned: true, models: ["gpt-image-2.6", "legacy-model"] }),
            { userModelPreferences: prefs },
        );

        const refreshed = mergeManagedBeefTVCatalog(
            beforeConfig,
            makeConfig(
                createModelChannel({
                    id: "beeftv",
                    name: "BeefTV 官方算力",
                    pinned: true,
                    models: ["gpt-image-2.6", "legacy-model", "dola-seedream-5-5-261028"],
                    modelProfiles: [
                        { model: "gpt-image-2.6", capability: "image", protocol: "openai-image" },
                        { model: "legacy-model", capability: "image", protocol: "openai-image" },
                        { model: "dola-seedream-5-5-261028", capability: "image", protocol: "openai-image" },
                    ],
                }),
            ),
        );

        expect(isModelPinned(refreshed, pinnedKey)).toBe(true);
        expect(isModelHidden(refreshed, hiddenKey)).toBe(true);
        expect(filterVisibleModels(refreshed, [pinnedKey, hiddenKey, "beeftv::dola-seedream-5-5-261028"])).toEqual([
            pinnedKey,
            "beeftv::dola-seedream-5-5-261028",
        ]);
        expect(filterVisibleModels(refreshed, [pinnedKey, hiddenKey], hiddenKey)).toEqual([pinnedKey, hiddenKey]);
    });

    test("BYOK 能力模板匹配、音频/文本编辑器与官方渠道置顶隐藏入口正常工作", () => {
        expect(matchRecommendedTemplate("image", "gpt-image-2.6-flare")?.id).toBe("img-gpt-26");
        expect(matchRecommendedTemplate("image", "dola-seedream-5-5-261028")?.id).toBe("img-seedream-55");
        expect(matchRecommendedTemplate("video", "my-custom-video-model")?.id).toBe("vid-generic-safe");
        expect(matchRecommendedTemplate("video", "doubao-seedance-2-5-pro")?.id).toBe("vid-seedance-25");
        expect(matchRecommendedTemplate("audio", "minimax-music-2.5")?.id).toBe("aud-minimax-music");

        const barHtml = renderToStaticMarkup(<ModelCapabilityTemplateBar capability="video" model="kling-v2" onApply={() => {}} />);
        expect(barHtml).toContain("一键套用能力模板");
        expect(barHtml).toContain("Kling / Veo / Vidu");

        const audioEditorHtml = renderToStaticMarkup(<AudioCapabilityEditor onChange={() => {}} />);
        expect(audioEditorHtml).toContain("音频能力参数");
        expect(audioEditorHtml).toContain("语音合成 (TTS)");
        expect(audioEditorHtml).toContain("声调调节");

        const videoEditorHtml = renderToStaticMarkup(<ModelCapabilityEditor capability="video" />);
        expect(videoEditorHtml).toContain("联网搜索");

        const textEditorHtml = renderToStaticMarkup(<ModelCapabilityEditor capability="text" />);
        expect(textEditorHtml).toContain("文本理解能力");

        const officialChannel = createModelChannel({
            id: "beeftv",
            name: "BeefTV 官方算力",
            pinned: true,
            models: ["gpt-image-2.6", "midjourney-v8.2"],
            modelProfiles: [
                { model: "gpt-image-2.6", displayName: "GPT Image 2.6", capability: "image", protocol: "openai-image" },
                { model: "midjourney-v8.2", displayName: "Midjourney v8.2", capability: "image", protocol: "openai-image" },
            ],
        });
        const settingsHtml = renderToStaticMarkup(<ChannelModelSettings compact channel={officialChannel} onChange={() => {}} />);
        expect(settingsHtml).toContain("置顶或隐藏仅影响创作选择器");
        expect(settingsHtml).toContain('aria-label="置顶 gpt-image-2.6"');
        expect(settingsHtml).toContain('aria-label="隐藏模型 gpt-image-2.6"');
    });

    test("画布音频 buildGenerationConfig 保留 BYOK 自定义音色、格式、声调、音量与指令", () => {
        const ttsChannel = createModelChannel({
            id: "custom-audio",
            models: ["my-custom-tts"],
            modelProfiles: [
                {
                    model: "my-custom-tts",
                    capability: "audio",
                    protocol: "openai-audio-speech",
                    capabilityConfig: {
                        version: 1,
                        audio: {
                            operations: ["synthesize"],
                            voices: ["studio_host", "warm_narrator"],
                            defaultVoice: "studio_host",
                            formats: ["mp3", "flac"],
                            defaultFormat: "flac",
                            speedMin: 0.5,
                            speedMax: 2,
                            supportsPitch: true,
                            supportsVolume: true,
                            supportsInstructions: true,
                        },
                    },
                },
            ],
        });
        const cfg = makeConfig(ttsChannel, {
            audioModel: "custom-audio::my-custom-tts",
            audioVoice: "warm_narrator",
            audioFormat: "flac",
            audioSpeed: "1.5",
            audioPitch: "3",
            audioVolume: "1.4",
            audioInstructions: "沉稳播音腔",
        });
        const built = buildGenerationConfig(cfg, undefined, "audio");
        expect(built.audioVoice).toBe("warm_narrator");
        expect(built.audioFormat).toBe("flac");
        expect(built.audioSpeed).toBe("1.5");
        expect(built.audioPitch).toBe("3");
        expect(built.audioVolume).toBe("1.4");
        expect(built.audioInstructions).toBe("沉稳播音腔");
    });

    test("声明式图片尺寸包络、畸形 controls 净化、hy-image-v3 9:21 与子节点元数据透传", () => {
        expect(() => validateDeclaredImageSize(4096, 4096)).not.toThrow();
        expect(() => validateDeclaredImageSize(512, 512)).not.toThrow();
        expect(() => validateDeclaredImageSize(2048, 512)).not.toThrow();

        const seedream4kCap: ImageCapabilityConfig = {
            references: { promptMaxChars: 32000, maxImages: 10, maxImageBytes: 30 * 1024 * 1024, maskSupported: false },
            size: {
                parameter: "size",
                values: ["4096x4096", "512x512", "2048x512"],
                default: "4096x4096",
                allowCustom: true,
                presets: [
                    { tier: "4k", ratio: "1:1", size: "4096x4096", width: 4096, height: 4096 },
                    { tier: "0.5k", ratio: "1:1", size: "512x512", width: 512, height: 512 },
                    { tier: "1k", ratio: "4:1", size: "2048x512", width: 2048, height: 512 },
                ],
            },
            quality: { supported: false, values: [], default: "auto" },
            transparentBackground: { supported: false, default: false },
            responseFormat: { supported: true },
            outputFormat: { supported: true, values: ["png", "jpeg"], default: "png" },
            maxOutputs: 4,
        };
        expect(resolveImageRequestSize(seedream4kCap, undefined, "4096x4096")?.value).toBe("4096x4096");
        expect(resolveImageRequestSize(seedream4kCap, undefined, "512x512")?.value).toBe("512x512");
        expect(resolveImageRequestSize(seedream4kCap, undefined, "2048x512")?.value).toBe("2048x512");

        const sanitizedImage = sanitizeServerImageCapability({
            ...seedream4kCap,
            controls: {
                complexity: { type: "string", enum: "not-an-array", visible_when: "bad" },
                valid_flag: { type: "boolean", default: true },
            },
        });
        expect(sanitizedImage?.controls?.complexity?.enum).toBeUndefined();
        expect(sanitizedImage?.controls?.complexity?.visible_when).toBeUndefined();
        expect(sanitizedImage?.controls?.valid_flag?.default).toBe(true);

        const sanitizedMedia = sanitizeMediaCapabilities({
            audio: {
                operations: ["synthesize"],
                options: ["voice"],
                referenceKinds: [],
                maxOutputs: 1,
                controls: {
                    voice: { type: "string", enum: "bad" },
                },
            },
        });
        expect(sanitizedMedia?.audio?.controls?.voice?.enum).toBeUndefined();

        const hyCap = defaultImageCapabilityConfig("openai-image", "hy-image-v3");
        const hyPresets = imageSizePresets(hyCap);
        expect(hyPresets.find((preset) => preset.ratio === "9:21")?.size).toBe("576x1344");

        const imgMeta = buildImageGenerationMetadata("generate", { ...defaultConfig, outputFormat: "svg", imageControls: { complexity: "high" } }, 1, []);
        expect(imgMeta.outputFormat).toBe("svg");
        expect(imgMeta.imageControls).toEqual({ complexity: "high" });

        const vidMeta = buildVideoGenerationMetadata(undefined, undefined, { ...defaultConfig, videoWebSearch: "true" });
        expect(vidMeta.videoWebSearch).toBe("true");
        expect(videoModelSelectionPatch(defaultConfig, "seedance-2.5").videoWebSearch).toBe("false");

        expect(MODEL_CAPABILITY_TEMPLATES.find((tpl) => tpl.id === "img-gpt-26")?.keywords).toEqual(["gpt-image-2.6", "image2.6"]);

        const adaptiveChannel = createModelChannel({
            id: "beeftv",
            baseUrl: "https://beeftv.cn/v1",
            models: ["dola-seedream-5-5-261028", "gpt-image-2.6-fixed-2k", "gpt-image-2.6"],
            modelProfiles: [
                {
                    model: "dola-seedream-5-5-261028",
                    capability: "image",
                    protocol: "openai-image",
                    imageCapabilitiesVersion: "v-test",
                    capabilityConfig: {
                        version: 1,
                        image: {
                            ...defaultImageCapabilityConfig("openai-image", "dola-seedream-5-5-261028"),
                            size: { parameter: "size", values: ["1K", "1.5K", "2K"], default: "2K", allowCustom: true },
                        },
                    },
                },
                {
                    model: "gpt-image-2.6-fixed-2k",
                    capability: "image",
                    protocol: "openai-image",
                    imageCapabilitiesVersion: "v-test",
                    capabilityConfig: {
                        version: 1,
                        image: {
                            ...defaultImageCapabilityConfig("openai-image", "gpt-image-2.6"),
                            size: {
                                parameter: "size",
                                values: ["2048x2048"],
                                default: "2048x2048",
                                allowCustom: true,
                                presets: [{ tier: "2k", ratio: "1:1", size: "2048x2048", width: 2048, height: 2048 }],
                            },
                        },
                    },
                },
                {
                    model: "gpt-image-2.6",
                    capability: "image",
                    protocol: "openai-image",
                    imageCapabilitiesVersion: "v-test",
                    capabilityConfig: {
                        version: 1,
                        image: {
                            ...defaultImageCapabilityConfig("openai-image", "gpt-image-2.6"),
                            size: {
                                parameter: "size",
                                values: ["1024x1024", "2048x2048"],
                                default: "1024x1024",
                                allowCustom: true,
                                presets: [
                                    { tier: "1k", ratio: "1:1", size: "1024x1024", width: 1024, height: 1024 },
                                    { tier: "2k", ratio: "1:1", size: "2048x2048", width: 2048, height: 2048 },
                                ],
                            },
                        },
                    },
                },
            ],
        });
        const adaptiveCfg = makeConfig(adaptiveChannel);
        expect(modelCapabilityConfigFor(adaptiveCfg, "beeftv::dola-seedream-5-5-261028").image?.size.values).not.toContain("auto");
        expect(modelCapabilityConfigFor(adaptiveCfg, "beeftv::gpt-image-2.6-fixed-2k").image?.size.values).not.toContain("auto");
        expect(modelCapabilityConfigFor(adaptiveCfg, "beeftv::gpt-image-2.6").image?.size.values).toContain("auto");
    });
});
