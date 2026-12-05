import { describe, expect, test } from "bun:test";
import { entityCardAiGenerateRoleAndLabel } from "../src/components/assets/entity-card-ai-generate-popover";
import { resolveCanvasNodeGenerationPreview } from "../src/components/canvas/canvas-node-generation";
import { hydrateNodeGenerationContext } from "../src/components/canvas/canvas-node-generation-hydrate";
import { audioModelReferenceLimits, resolveEffectiveAudioNodeState } from "../src/lib/audio-mode-bundle";
import { renderAudioCharacterVoiceBindings } from "../src/lib/canvas/generation-reference-contract";
import { buildEntityCardDraftFromNode, buildEntityCardGeneratePrompt, ENTITY_REPRESENTATION_ROLES } from "../src/lib/entity-card";
import { modelCompatibilityError } from "../src/lib/model-selection";
import { prepareAudioRetryConfig } from "../src/pages/canvas/canvas-generation-retry-plan";
import { useAssetStore } from "../src/stores/use-asset-store";
import type { EntityAsset } from "../src/stores/asset-types";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function makeSeedAudioConfig() {
    return {
        model: "beeftv::seed-audio-1.5",
        audioModel: "beeftv::seed-audio-1.5",
        channels: [
            {
                id: "beeftv",
                name: "BeefTV",
                enabled: true,
                models: ["seed-audio-1.5"],
                modelProfiles: [
                    {
                        model: "seed-audio-1.5",
                        capability: "audio",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: {
                            audio: {
                                operations: ["synthesize", "video_dubbing"],
                                options: [],
                                referenceKinds: ["audio", "video", "image"],
                                maxOutputs: 1,
                                controls: { audio_urls: { max: 4 } },
                            },
                        },
                    },
                ],
            },
        ],
    } as unknown as Parameters<typeof audioModelReferenceLimits>[0];
}

function makeVoiceCharacterEntity(id: string, title: string, sampleUrl?: string): EntityAsset {
    return {
        id,
        kind: "entity",
        category: "character",
        title,
        coverUrl: "/api/resources/res-portrait/file",
        tags: [],
        data: {
            definition: { role: "角色", appearance: "齐肩黑发" },
            representations: [
                {
                    id: `rep-${id}`,
                    role: "primary",
                    url: "/api/resources/res-portrait/file",
                    storageKey: "resource:res-portrait",
                    resourceId: "res-portrait",
                },
            ],
            ...(sampleUrl
                ? {
                      voice: {
                          voiceName: `${title}原声`,
                          sampleUrl,
                          sampleMimeType: "audio/mpeg",
                          sampleDurationMs: 5200,
                      },
                  }
                : {}),
        },
        createdAt: "2026-12-05T00:00:00Z",
        updatedAt: "2026-12-05T00:00:00Z",
    };
}

describe("P1-A 主体卡与角色音色注入", () => {
    test("从画布图片节点提取主体卡初始草稿并过滤通用节点标题", () => {
        const genericNode: CanvasNodeData = {
            id: "img-1",
            type: CanvasNodeType.Image,
            title: "图片节点 1",
            position: { x: 0, y: 0 },
            width: 320,
            height: 480,
            metadata: {
                prompt: "26岁短发女性，穿米白色风衣，雨夜冷色调写实人像",
                content: "/api/resources/res-1/file",
                storageKey: "resource:res-1",
                naturalWidth: 1024,
                naturalHeight: 1536,
            },
        };
        const charDraft = buildEntityCardDraftFromNode(genericNode, "character");
        expect(charDraft.title).toBe("");
        expect(charDraft.definition?.appearance).toContain("米白色风衣");
        expect(charDraft.definition?.consistencyPrompt).toContain("米白色风衣");
        expect(charDraft.representation?.storageKey).toBe("resource:res-1");
        expect(charDraft.representation?.role).toBe("primary");

        const namedPropNode: CanvasNodeData = { ...genericNode, title: "旧黄铜怀表" };
        const propDraft = buildEntityCardDraftFromNode(namedPropNode, "prop");
        expect(propDraft.title).toBe("旧黄铜怀表");
        expect(propDraft.definition?.description).toContain("米白色风衣");
    });

    test("AI 出图预设为不同主体类别生成合法的 role 和提示词", () => {
        const portrait = buildEntityCardGeneratePrompt("character", "林晚", { appearance: "齐肩黑发" }, "portrait");
        const turnaround = buildEntityCardGeneratePrompt("character", "林晚", { appearance: "齐肩黑发" }, "turnaround");
        expect(portrait).toContain("9:16");
        expect(portrait).toContain("定妆主图");
        expect(turnaround).toContain("16:9");
        expect(turnaround).toContain("三视图");
        expect(turnaround).toContain("林晚");

        for (const cat of ["character", "environment", "prop"] as const) {
            const allowedRoles = ENTITY_REPRESENTATION_ROLES[cat].map((item) => item.value);
            const p = entityCardAiGenerateRoleAndLabel(cat, "portrait");
            const t = entityCardAiGenerateRoleAndLabel(cat, "turnaround");
            expect(allowedRoles).toContain(p.role);
            expect(allowedRoles).toContain(t.role);
        }
    });

    test("audio 模式支持角色卡绑定音频参考样本，自动注入 referenceAudios 并跳过人像图回退", async () => {
        const entity = makeVoiceCharacterEntity("entity-linwan", "林晚", "https://example.test/linwan-voice.mp3");
        const prevAssets = useAssetStore.getState().assets;
        useAssetStore.setState({ assets: [entity] });
        try {
            const hydrated = await hydrateNodeGenerationContext(
                {
                    prompt: "林晚轻声说：这杯拿铁已经凉了。",
                    referenceImages: [],
                    referenceVideos: [],
                    referenceAudios: [],
                    characterReferences: [{ nodeId: "char-node-1", assetId: entity.id }],
                    resolvedCharacterVersions: [],
                    resolvedCharacterVoices: [],
                    textCount: 0,
                    imageCount: 0,
                    videoCount: 0,
                    audioCount: 0,
                },
                "proj-audio",
                undefined,
                "audio",
                true,
                true,
                { maxImages: 2, maxVideos: 1, maxAudios: 4 },
                [entity],
            );

            expect(hydrated.referenceAudios).toHaveLength(1);
            expect(hydrated.referenceAudios[0].url).toBe("https://example.test/linwan-voice.mp3");
            expect(hydrated.referenceImages).toHaveLength(0);
            expect(hydrated.characterReferenceBindings).toHaveLength(1);
            expect(hydrated.characterReferenceBindings?.[0].audioIds).toEqual(["character-voice-entity-linwan"]);

            const bindingText = renderAudioCharacterVoiceBindings(hydrated.characterReferenceBindings || [], hydrated);
            expect(bindingText).toContain("林晚");
            expect(bindingText).toContain("@音频1");
        } finally {
            useAssetStore.setState({ assets: prevAssets });
        }
    });

    test("画布实时预览、模型选择与重试端到端放行已绑音色角色卡，拦截无音色角色卡（不被无关直连音频掩盖）", () => {
        const fakeConfig = makeSeedAudioConfig();
        const limits = audioModelReferenceLimits(fakeConfig, "beeftv::seed-audio-1.5");
        expect(limits).toEqual({ maxImages: 1, maxVideos: 1, maxAudios: 4 });

        const char1 = makeVoiceCharacterEntity("entity-a", "林晚", "https://example.test/a.mp3");
        const char2 = makeVoiceCharacterEntity("entity-b", "陆沉", "https://example.test/b.mp3");
        const voiceless = makeVoiceCharacterEntity("entity-silent", "无音色路人");

        const mkCharNode = (id: string, entity: EntityAsset): CanvasNodeData => ({
            id,
            type: CanvasNodeType.Text,
            title: entity.title,
            position: { x: 0, y: 0 },
            width: 280,
            height: 320,
            metadata: {
                workflowKind: "character",
                characterAssetId: entity.id,
                characterName: entity.title,
                characterVoiceStatus: entity.data.voice ? "ready" : "missing",
            },
        });
        const videoNode: CanvasNodeData = {
            id: "vid-1",
            type: CanvasNodeType.Video,
            title: "视频1",
            position: { x: 0, y: 0 },
            width: 320,
            height: 220,
            metadata: { content: "https://example.test/v.mp4", storageKey: "resource:vid-1", durationMs: 5000 },
        };
        const directAudioNode: CanvasNodeData = {
            id: "aud-direct",
            type: CanvasNodeType.Audio,
            title: "背景音",
            position: { x: 0, y: 0 },
            width: 320,
            height: 120,
            metadata: { content: "https://example.test/bgm.mp3", storageKey: "resource:aud-bgm", durationMs: 5000 },
        };
        const targetAudioNode: CanvasNodeData = {
            id: "target-audio",
            type: CanvasNodeType.Audio,
            title: "双人配音",
            position: { x: 400, y: 0 },
            width: 320,
            height: 160,
            metadata: { model: "beeftv::seed-audio-1.5", prompt: "双人对话台词" },
        };

        // 1) Live preview: 1 video + 1 voice-bound Character Card -> video_dubbing is valid!
        const c1Node = mkCharNode("c-1", char1);
        const videoPreview = resolveCanvasNodeGenerationPreview(
            targetAudioNode,
            "audio",
            "林晚配音台词",
            [videoNode, c1Node, targetAudioNode],
            [
                { id: "e1", fromNodeId: videoNode.id, toNodeId: targetAudioNode.id },
                { id: "e2", fromNodeId: c1Node.id, toNodeId: targetAudioNode.id },
            ],
            [char1],
        );
        expect(videoPreview.inputSummary.characterVoiceAudioCount).toBe(1);
        const videoDubState = resolveEffectiveAudioNodeState({
            config: fakeConfig,
            modelOption: "beeftv::seed-audio-1.5",
            inputSummary: videoPreview.inputSummary,
        });
        expect(videoDubState.effectiveOperation).toBe("video_dubbing");
        expect(videoDubState.compatibilityError).toBe("");

        // 2) Live preview + ModelPicker: 2 voice-bound Character Cards -> multi-speaker dubbing is valid!
        const c2Node = mkCharNode("c-2", char2);
        const multiPreview = resolveCanvasNodeGenerationPreview(
            targetAudioNode,
            "audio",
            "双人对话台词",
            [c1Node, c2Node, targetAudioNode],
            [
                { id: "e1", fromNodeId: c1Node.id, toNodeId: targetAudioNode.id },
                { id: "e2", fromNodeId: c2Node.id, toNodeId: targetAudioNode.id },
            ],
            [char1, char2],
        );
        expect(multiPreview.inputSummary.characterVoiceAudioCount).toBe(2);
        expect(
            resolveEffectiveAudioNodeState({
                config: fakeConfig,
                modelOption: "beeftv::seed-audio-1.5",
                inputSummary: multiPreview.inputSummary,
            }).compatibilityError,
        ).toBe("");
        expect(modelCompatibilityError(fakeConfig, "beeftv::seed-audio-1.5", { capability: "audio", input: multiPreview.inputSummary })).toBe("");

        // 3) Unrelated direct audio node must NOT mask a voiceless Character Card in video_dubbing!
        const silentNode = mkCharNode("c-silent", voiceless);
        const maskedPreview = resolveCanvasNodeGenerationPreview(
            targetAudioNode,
            "audio",
            "台词",
            [videoNode, directAudioNode, silentNode, targetAudioNode],
            [
                { id: "e1", fromNodeId: videoNode.id, toNodeId: targetAudioNode.id },
                { id: "e2", fromNodeId: directAudioNode.id, toNodeId: targetAudioNode.id },
                { id: "e3", fromNodeId: silentNode.id, toNodeId: targetAudioNode.id },
            ],
            [voiceless],
        );
        expect(maskedPreview.inputSummary.characterVoiceAudioCount).toBe(0);
        expect(
            resolveEffectiveAudioNodeState({
                config: fakeConfig,
                modelOption: "beeftv::seed-audio-1.5",
                inputSummary: maskedPreview.inputSummary,
            }).compatibilityError,
        ).toContain("未绑定声音样本的角色卡");

        // 4) prepareAudioRetryConfig allows multi-speaker hydrated Character Cards when all bound to audio samples!
        const retryPlan = prepareAudioRetryConfig({
            effectiveConfig: fakeConfig,
            generationSourceNode: targetAudioNode,
            generationConfig: fakeConfig as never,
            context: {
                prompt: "双人对话",
                referenceImages: [],
                referenceVideos: [],
                referenceAudios: [
                    { id: "character-voice-entity-a", name: "a.mp3", type: "audio/mpeg", url: "https://example.test/a.mp3" },
                    { id: "character-voice-entity-b", name: "b.mp3", type: "audio/mpeg", url: "https://example.test/b.mp3" },
                ],
                characterReferences: [
                    { nodeId: "c-1", assetId: char1.id },
                    { nodeId: "c-2", assetId: char2.id },
                ],
                characterReferenceBindings: [
                    { role: 1, name: "林晚", entityCategory: "character", imageIds: [], audioIds: ["character-voice-entity-a"] },
                    { role: 2, name: "陆沉", entityCategory: "character", imageIds: [], audioIds: ["character-voice-entity-b"] },
                ],
                resolvedCharacterVersions: [],
                resolvedCharacterVoices: [],
                textCount: 0,
                imageCount: 0,
                videoCount: 0,
                audioCount: 2,
            },
        });
        expect("error" in retryPlan).toBe(false);
    });
});
