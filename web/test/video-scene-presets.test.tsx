import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VideoSettingsPanel } from "../src/components/video-settings-panel";
import { CanvasVideoSettingsPopover } from "../src/components/canvas/canvas-video-settings-popover";
import { canvasThemes } from "../src/lib/canvas-theme";
import { buildGenerationConfig, videoModelSelectionPatch } from "../src/lib/canvas/canvas-generation-config";
import { buildVideoGenerationMetadata } from "../src/lib/canvas/canvas-project-generation-metadata";
import {
    defaultModelCapabilityConfig,
    resolveVideoScenePreset,
    sanitizeServerVideoCapability,
    type VideoScenePreset,
} from "../src/lib/model-capabilities";
import { assistantOrderTargetLines } from "../src/pages/canvas/canvas-assistant-copy";
import { backendProviderConfig } from "../src/services/api/generation-task";
import { createModelChannel, defaultConfig } from "../src/stores/use-config-store";
import { CanvasNodeType } from "../src/types/canvas";

const SAMPLE_SCENE_PRESETS: VideoScenePreset[] = [
    { id: "auto", label: "智能匹配", shortLabel: "智能增强", description: "根据提示词自动匹配合适场景" },
    { id: "combat", label: "徒手搏击", description: "拳脚格斗与近身对抗" },
    { id: "weapon", label: "兵器武侠", description: "刀剑兵刃与武侠打斗" },
    { id: "gunfu", label: "现代枪战", description: "枪械射击与战术动作" },
    { id: "realism", label: "写实文戏", description: "真人表情与自然质感" },
    { id: "camera", label: "电影运镜", description: "推拉摇移与大幅调度" },
    { id: "anime2d", label: "2D 动漫", description: "手绘赛璐璐动漫风格" },
];

function buildVideoConfig(presets?: VideoScenePreset[], overrides: Partial<typeof defaultConfig> = {}) {
    const model = "minimax-h3-beeftv";
    const capabilityConfig = defaultModelCapabilityConfig("newapi", model);
    capabilityConfig.video!.resolutions = ["768p", "480p", "1080p"];
    capabilityConfig.video!.defaultResolution = "768p";
    capabilityConfig.video!.duration = { selection: "range", min: 5, max: 15, step: 1, default: 5 };
    if (presets) {
        capabilityConfig.video!.scenePresets = presets;
    }
    const channel = createModelChannel({ id: "beeftv", scope: "system", interfaceType: "newapi", models: [model] });
    channel.modelProfiles = [
        {
            model,
            displayName: "MiniMax H3 BeefTV",
            capability: "video",
            protocol: "newapi",
            videoCapabilitiesVersion: "cap-v-scene-1",
            capabilityConfig,
        },
    ];
    return {
        ...defaultConfig,
        channels: [channel],
        model: `beeftv::${model}`,
        videoModel: `beeftv::${model}`,
        vquality: "768p",
        size: "16:9",
        videoSeconds: "5",
        ...overrides,
    };
}

test("sanitizeServerVideoCapability validates and deduplicates scenePresets, allows null, and rejects reserved none", () => {
    const base = {
        references: { promptMaxChars: 0, minImages: 0, maxImages: 9, maxImageBytes: 31457280, maxVideos: 3, maxVideoBytes: 52428800, maxAudios: 3, maxAudioBytes: 15728640 },
        duration: { selection: "range", min: 5, max: 15, step: 1, default: 5 },
        ratios: ["16:9"],
        defaultRatio: "16:9",
        resolutions: ["768p"],
        defaultResolution: "768p",
        generateAudio: { supported: false, default: true },
        watermark: { supported: false, default: false },
        operations: ["text_to_video"],
        defaultOperation: "text_to_video",
    };

    const sanitized = sanitizeServerVideoCapability({
        ...base,
        scenePresets: [...SAMPLE_SCENE_PRESETS, { id: "weapon", label: "重复" }],
    });
    expect(sanitized?.scenePresets).toHaveLength(7);
    expect(resolveVideoScenePreset(sanitized, "weapon")).toBe("weapon");
    expect(resolveVideoScenePreset(sanitized, "unknown")).toBe("none");
    expect(resolveVideoScenePreset(sanitized, "")).toBe("none");

    const sanitizedNull = sanitizeServerVideoCapability({ ...base, scenePresets: null });
    expect(sanitizedNull).not.toBeNull();
    expect(sanitizedNull?.scenePresets).toBeUndefined();

    expect(sanitizeServerVideoCapability({ ...base, scenePresets: [{ id: "none", label: "原味" }] })).toBeNull();
    expect(sanitizeServerVideoCapability({ ...base, scenePresets: [{ id: "bad id!", label: "非法" }] })).toBeNull();
});

test("VideoSettingsPanel renders server-driven scene enhancement chips cleanly, truncates long labels, and hides when undeclared", () => {
    const htmlWithout = renderToStaticMarkup(
        <VideoSettingsPanel config={buildVideoConfig(undefined)} theme={canvasThemes.light} onConfigChange={() => {}} />,
    );
    expect(htmlWithout).not.toContain("场景增强");

    const htmlDefault = renderToStaticMarkup(
        <VideoSettingsPanel config={buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "none" })} theme={canvasThemes.light} onConfigChange={() => {}} />,
    );
    expect(htmlDefault).toContain("场景增强");
    expect(htmlDefault).toContain("原味");
    expect(htmlDefault).toContain("智能匹配");
    expect(htmlDefault).toContain("兵器武侠");
    expect(htmlDefault).toContain("2D 动漫");
    expect(htmlDefault).toMatch(/<button\b[^>]*aria-pressed="true"[^>]*>原味<\/button>/);
    expect(htmlDefault.toLowerCase()).not.toContain("lora");
    expect(htmlDefault).not.toContain("BUNNY");
    expect(htmlDefault).not.toContain("r34l1sm");

    const htmlWeapon = renderToStaticMarkup(
        <VideoSettingsPanel config={buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "weapon" })} theme={canvasThemes.dark} onConfigChange={() => {}} />,
    );
    expect(htmlWeapon).toMatch(/<button\b[^>]*aria-pressed="true"[^>]*>兵器武侠<\/button>/);
    expect(htmlWeapon).toContain("刀剑兵刃与武侠打斗");
    expect(htmlWeapon).toContain("title=\"兵器武侠：刀剑兵刃与武侠打斗\"");
    expect(htmlWeapon).toContain("min-w-0");
    expect(htmlWeapon).toContain("truncate");
});

test("CanvasVideoSettingsPopover summary appends active preset short label and model switch resets preset", () => {
    const htmlNone = renderToStaticMarkup(
        <CanvasVideoSettingsPopover config={buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "none" })} onConfigChange={() => {}} />,
    );
    expect(htmlNone).toContain("768P · 16:9 · 5s");
    expect(htmlNone).not.toContain("智能增强");

    const htmlAuto = renderToStaticMarkup(
        <CanvasVideoSettingsPopover config={buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "auto" })} onConfigChange={() => {}} />,
    );
    expect(htmlAuto).toContain("768P · 16:9 · 5s · 智能增强");

    const htmlWeapon = renderToStaticMarkup(
        <CanvasVideoSettingsPopover config={buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "weapon" })} onConfigChange={() => {}} />,
    );
    expect(htmlWeapon).toContain("768P · 16:9 · 5s · 兵器武侠");

    const cfg = buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "weapon" });
    const patch = videoModelSelectionPatch(cfg, "beeftv::minimax-h3-beeftv");
    expect(patch.videoScenePreset).toBe("none");
});

test("generation config, video metadata, and backendProviderConfig strip stale or unsupported presets", () => {
    const unsupportedCfg = buildVideoConfig(undefined, { videoScenePreset: "weapon" });
    const node = {
        id: "v1",
        type: CanvasNodeType.VIDEO,
        x: 0,
        y: 0,
        width: 320,
        height: 240,
        metadata: { model: "beeftv::minimax-h3-beeftv", videoScenePreset: "weapon" },
    };

    const resolvedUnsupported = buildGenerationConfig(unsupportedCfg, node, "video");
    expect(resolvedUnsupported.videoScenePreset).toBe("none");
    expect(backendProviderConfig(unsupportedCfg).videoScenePreset).toBeUndefined();
    expect(buildVideoGenerationMetadata(node, { referenceImages: [], referenceVideos: [], referenceAudios: [] }, resolvedUnsupported).videoScenePreset).toBeUndefined();

    const supportedCfg = buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "weapon" });
    expect(backendProviderConfig(supportedCfg).videoScenePreset).toBe("weapon");
    expect(buildVideoGenerationMetadata(node, { referenceImages: [], referenceVideos: [], referenceAudios: [] }, supportedCfg).videoScenePreset).toBe("weapon");

    // Explicit config "none" overrides stale node metadata.
    const explicitNoneCfg = buildVideoConfig(SAMPLE_SCENE_PRESETS, { videoScenePreset: "none" });
    expect(buildVideoGenerationMetadata(node, { referenceImages: [], referenceVideos: [], referenceAudios: [] }, explicitNoneCfg).videoScenePreset).toBeUndefined();
});

test("assistant proposal copy formats server scene preset labels and hides none", () => {
    const cfg = buildVideoConfig(SAMPLE_SCENE_PRESETS);
    const lines = assistantOrderTargetLines(
        {
            proposalId: "p1",
            kind: "video",
            model: "MiniMax H3 BeefTV",
            modelKey: "beeftv::minimax-h3-beeftv",
            nodeIds: ["n1", "n2"],
            targets: [
                {
                    nodeId: "n1",
                    title: "镜头 1",
                    kind: "video",
                    model: "MiniMax H3 BeefTV",
                    modelKey: "beeftv::minimax-h3-beeftv",
                    prompt: "竹林剑客",
                    parameters: { vquality: "768p", videoScenePreset: "weapon" },
                },
                {
                    nodeId: "n2",
                    title: "镜头 2",
                    kind: "video",
                    model: "MiniMax H3 BeefTV",
                    modelKey: "beeftv::minimax-h3-beeftv",
                    prompt: "静物特写",
                    parameters: { vquality: "768p", videoScenePreset: "none" },
                },
            ],
        },
        true,
        cfg,
    );
    expect(lines[0]).toContain("场景增强：兵器武侠");
    expect(lines[0]).not.toContain("weapon");
    expect(lines[1]).not.toContain("场景增强");
    expect(lines[1]).not.toContain("none");
});
