import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ConfigProvider, theme as antdTheme } from "antd";

import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { ModelCapabilityTemplateBar } from "@/components/model-capability-template-bar";
import { AudioCapabilityEditor } from "@/components/audio-capability-editor";
import { VideoSettingsPanel } from "@/components/video-settings-panel";
import { ChannelModelSettings } from "@/pages/settings/channel-model-settings";
import { canvasThemes } from "@/lib/canvas-theme";
import { IMAGE_RATIOS, imagePresetForRatio } from "@/lib/image-size-presets";
import type { ImageCapabilityConfig, ModelCapabilityConfig, VideoCapabilityConfig } from "@/lib/model-capabilities";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { createModelChannel, defaultConfig, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";

const gpt26Presets = (["1k", "2k", "4k"] as const).flatMap((tier) => IMAGE_RATIOS.map((ratio) => imagePresetForRatio(tier, ratio)));
const seedream55Presets = (["1k", "1.5k", "2k"] as const).flatMap((tier) => IMAGE_RATIOS.map((ratio) => imagePresetForRatio(tier, ratio)));

const gpt26Cap: ImageCapabilityConfig = {
    references: { promptMaxChars: 32000, maxImages: 16, maxImageBytes: 30 * 1024 * 1024, maskSupported: true },
    size: { parameter: "size", values: gpt26Presets.map((p) => p.size), default: "1024x1024", allowCustom: true, presets: gpt26Presets },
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

const seedream55Cap: ImageCapabilityConfig = {
    references: { promptMaxChars: 32000, maxImages: 10, maxImageBytes: 30 * 1024 * 1024, maskSupported: false },
    size: {
        parameter: "size",
        values: ["1.5K", "1K", "2K"],
        default: "2K",
        allowCustom: true,
        minPixels: 921600,
        maxPixels: 4624220,
        presets: seedream55Presets,
    },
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

const seedance25Cap: VideoCapabilityConfig = {
    references: { promptMaxChars: 0, minImages: 0, maxImages: 9, maxImageBytes: 30 * 1024 * 1024, maxVideos: 3, maxVideoBytes: 50 * 1024 * 1024, maxVideoDurationSeconds: 15, maxAudios: 3, maxAudioBytes: 15 * 1024 * 1024, maxAudioDurationSeconds: 15 },
    duration: { selection: "enum", values: [-1, 4, 5, 6, 7, 8, 9, 10, 12, 15], default: 5 },
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"],
    defaultRatio: "16:9",
    resolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    generateAudio: { supported: true, default: true },
    watermark: { supported: true, default: false },
    draft: { supported: true, default: false },
    returnLastFrame: { supported: true, default: false },
    webSearch: { supported: true, default: false },
    operations: ["text_to_video", "image_to_video", "reference_to_video", "extend", "inpaint", "replace_element", "style_transfer"],
    defaultOperation: "text_to_video",
};

const officialChannel = createModelChannel({
    id: "beeftv",
    name: "BeefTV 官方算力",
    pinned: true,
    enabled: true,
    models: ["gpt-image-2.6", "dola-seedream-5-5-261028", "midjourney-v8.2", "moss-image-sft", "doubao-seedance-2-5-pro"],
    modelProfiles: [
        { model: "gpt-image-2.6", displayName: "GPT Image 2.6", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: gpt26Cap } },
        { model: "dola-seedream-5-5-261028", displayName: "Seedream 5.5", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: seedream55Cap } },
        { model: "midjourney-v8.2", displayName: "Midjourney v8.2", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: { ...gpt26Cap, size: { parameter: "size", values: ["1024x1024", "1680x720"], default: "1024x1024", allowCustom: false }, references: { promptMaxChars: 4000, maxImages: 2, maxImageBytes: 20 * 1024 * 1024, maskSupported: false } } } },
        { model: "moss-image-sft", displayName: "MOSS Image", capability: "image", protocol: "openai-image", imageCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, image: { ...gpt26Cap, references: { promptMaxChars: 4000, maxImages: 0, maxImageBytes: 20 * 1024 * 1024, maskSupported: false } } } },
        { model: "doubao-seedance-2-5-pro", displayName: "Seedance 2.5 Pro", capability: "video", protocol: "volcengine-ark-video", videoCapabilitiesVersion: "2026-11", capabilityConfig: { version: 1, video: seedance25Cap } },
    ],
});

const initialConfig: AiConfig = {
    ...defaultConfig,
    channels: [officialChannel],
    model: "beeftv::gpt-image-2.6",
    imageModel: "beeftv::gpt-image-2.6",
    size: "2560x1440",
    quality: "high",
    count: "1",
    outputFormat: "png",
    videoModel: "beeftv::doubao-seedance-2-5-pro",
    vquality: "720p",
    videoSeconds: "5",
    userModelPreferences: {
        pinnedModels: ["beeftv::gpt-image-2.6", "beeftv::dola-seedream-5-5-261028"],
        hiddenModels: ["beeftv::midjourney-v8.2"],
    },
};

function Harness() {
    const params = new URLSearchParams(window.location.search);
    const themeName = params.get("theme") === "light" ? "light" : "dark";
    const view = params.get("view") || "gpt26";
    useThemeStore.setState({ theme: themeName });
    useCanvasThemeStore.setState({ theme: themeName, active: true });
    document.documentElement.classList.toggle("dark", themeName === "dark");

    const storeConfig = useConfigStore((state) => state.config);
    if (!storeConfig.channels.length) {
        useConfigStore.setState({ config: initialConfig });
    }

    const theme = canvasThemes[themeName];
    const [gptConfig, setGptConfig] = useState<AiConfig>({
        ...initialConfig,
        model: "beeftv::gpt-image-2.6",
        imageModel: "beeftv::gpt-image-2.6",
        size: "2560x1440",
        quality: "high",
        outputFormat: params.get("format") || "png",
        imageControls: params.get("format") === "gif" ? { complexity: "high", frame_count: 8, frame_duration_ms: 120 } : { complexity: "medium" },
    });
    const [seedreamConfig, setSeedreamConfig] = useState<AiConfig>({
        ...initialConfig,
        model: "beeftv::dola-seedream-5-5-261028",
        imageModel: "beeftv::dola-seedream-5-5-261028",
        size: "2K",
        seedreamMode: params.get("layers") === "1" ? "layers" : "image",
        imageControls: { "layer_decomposition_options.max_images": 20, "layer_decomposition_options.text_recognition": true },
    });
    const [videoConfig, setVideoConfig] = useState<AiConfig>({
        ...initialConfig,
        model: "beeftv::doubao-seedance-2-5-pro",
        vquality: "720p",
        size: "16:9",
        videoSeconds: "5",
        videoWebSearch: "true",
    });
    const [pickerModel, setPickerModel] = useState("beeftv::gpt-image-2.6");
    const [audioCap, setAudioCap] = useState<ModelCapabilityConfig | undefined>(undefined);
    const liveConfig = storeConfig.channels.length ? storeConfig : initialConfig;

    const surfaceStyle = {
        background: theme.canvas.background,
        color: theme.node.text,
        border: `1px solid ${theme.toolbar.border}`,
        borderRadius: 12,
        padding: 14,
        boxShadow: `0 20px 56px ${theme.spatial.shadow}`,
    } as const;

    if (view === "settings") {
        return (
            <ConfigProvider theme={{ algorithm: themeName === "dark" ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}>
                <div className="app-user-workspace min-h-screen p-6" style={{ background: themeName === "dark" ? "#111214" : "#f5f5f7", color: theme.node.text }}>
                    <div className="mx-auto grid max-w-5xl gap-5 md:grid-cols-2">
                        <section style={surfaceStyle}>
                            <h3 className="mb-3 text-sm font-semibold">官方渠道模型管理（置顶 / 隐藏跨刷新保持）</h3>
                            <ChannelModelSettings compact channel={officialChannel} onChange={() => {}} />
                        </section>
                        <section style={surfaceStyle} className="space-y-4">
                            <h3 className="text-sm font-semibold">BYOK 能力模板 & 音频能力编辑</h3>
                            <ModelCapabilityTemplateBar capability="video" model="kling-v2-pro" onApply={() => {}} />
                            <ModelCapabilityTemplateBar capability="image" model="gpt-image-2.6-flare" onApply={() => {}} />
                            <AudioCapabilityEditor value={audioCap} onChange={setAudioCap} />
                        </section>
                    </div>
                </div>
            </ConfigProvider>
        );
    }

    if (view === "showcase") {
        return (
            <div className="min-h-screen p-6" style={{ background: themeName === "dark" ? "#0e0f11" : "#eef0f3", color: theme.node.text }}>
                <div className="mx-auto flex flex-wrap items-start justify-center gap-6">
                    <div style={{ ...surfaceStyle, width: 356 }} data-testid="seedream55-panel">
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold" style={{ color: theme.node.muted }}>
                            <span>Seedream 5.5 · 1K/1.5K/2K + 条件图层拆分</span>
                        </div>
                        <ImageSettingsPanel
                            showTitle={false}
                            config={seedreamConfig}
                            theme={theme}
                            className="space-y-3"
                            onConfigChange={(key, value) => setSeedreamConfig((old) => ({ ...old, [key]: value }))}
                            onImageControlsChange={(imageControls) => setSeedreamConfig((old) => ({ ...old, imageControls }))}
                        />
                        <output data-testid="seedream55-state" className="sr-only">
                            {JSON.stringify({ size: seedreamConfig.size, seedreamMode: seedreamConfig.seedreamMode })}
                        </output>
                    </div>
                    <div style={{ ...surfaceStyle, width: 356 }}>
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold" style={{ color: theme.node.muted }}>
                            <span>Seedance 2.5 · 联网搜索 & 480P 样片</span>
                        </div>
                        <VideoSettingsPanel
                            showTitle={false}
                            config={videoConfig}
                            theme={theme}
                            className="space-y-3"
                            onConfigChange={(key, value) => setVideoConfig((old) => ({ ...old, [key]: value }))}
                        />
                    </div>
                    <div style={{ ...surfaceStyle, width: 300, minHeight: 340 }}>
                        <div className="mb-2 text-xs font-semibold" style={{ color: theme.node.muted }}>
                            模型选择器（常用置顶 + 不兼容原因）
                        </div>
                        <ModelPicker
                            config={liveConfig}
                            value={pickerModel}
                            onChange={setPickerModel}
                            capability="image"
                            variant="canvas"
                            showConfiguredModelName
                            requirements={{
                                capability: "image",
                                input: { textCount: 0, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 },
                            }}
                        />
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen p-6" style={{ background: themeName === "dark" ? "#0e0f11" : "#eef0f3", color: theme.node.text }}>
            <div className="mx-auto flex flex-wrap items-start justify-center gap-6">
                <div style={{ ...surfaceStyle, width: 356 }} data-testid="gpt26-panel">
                    <div className="mb-2 flex items-center justify-between text-xs font-semibold" style={{ color: theme.node.muted }}>
                        <span>GPT Image 2.6 · 4列紧凑网格 + 自定义像素</span>
                    </div>
                    <ImageSettingsPanel
                        showTitle={false}
                        config={gptConfig}
                        theme={theme}
                        className="space-y-3"
                        onConfigChange={(key, value) => setGptConfig((old) => ({ ...old, [key]: value }))}
                        onImageControlsChange={(imageControls) => setGptConfig((old) => ({ ...old, imageControls }))}
                    />
                    <output data-testid="gpt26-state" className="sr-only">
                        {JSON.stringify({ size: gptConfig.size, outputFormat: gptConfig.outputFormat, imageControls: gptConfig.imageControls })}
                    </output>
                </div>
                <div style={{ ...surfaceStyle, width: 356 }} data-testid="gpt26-gif-panel">
                    <div className="mb-2 flex items-center justify-between text-xs font-semibold" style={{ color: theme.node.muted }}>
                        <span>GPT Image 2.6 · GIF 动图条件参数展开</span>
                    </div>
                    <ImageSettingsPanel
                        showTitle={false}
                        config={{
                            ...gptConfig,
                            outputFormat: "gif",
                            imageControls: { complexity: "high", frame_count: 8, frame_duration_ms: 120 },
                        }}
                        theme={theme}
                        className="space-y-3"
                        onConfigChange={() => {}}
                    />
                </div>
            </div>
        </div>
    );
}

createRoot(document.getElementById("root")!).render(<Harness />);
