import { resolveReferenceMediaDuration } from "@/lib/reference-media-metadata";
import { canDeriveNodeViaBackend, deriveNodeSeparatedAudioViaBackend } from "@/services/video-resource-derive";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
import { resolveCanvasColorGradeReference } from "@/lib/canvas/canvas-color-grade";
import { resolveCanvasDrawingReference } from "@/lib/canvas/canvas-drawing-reference";
import { compileCharacterReferencePrompt } from "@/lib/canvas/canvas-character-reference";
import {
    compileEntityReferencePrompt,
    entityCardCover,
    entityCardHasVoice,
    entityCardRepresentations,
    entityCardVoiceSampleResourceId,
    entityVoiceHasBinding,
    normalizeEntityCategory,
} from "@/lib/entity-card";
import { audioFileExtension } from "@/lib/character-voice-formats";
import type { ModelReferenceLimits } from "@/lib/model-selection";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import { compileBoundMediaReferences, renderCharacterReferenceBindings } from "@/lib/canvas/generation-reference-contract";
import { normalizeWorkspaceAssetPayload } from "@/lib/workspace-asset-normalize";
import type { Asset, EntityAsset, EntityCategory } from "@/stores/asset-types";
import type { AiConfig } from "@/stores/use-config-store";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import type { NodeGenerationContext, ResolvedCharacterVoice } from "./canvas-node-generation";

type HydratedEntityRepresentation = {
    key: string;
    role: string;
    resourceId?: string;
    storageKey?: string;
    url?: string;
    sourceNodeId: string;
};

type HydratedEntityDetail = {
    assetId: string;
    versionId: string;
    title: string;
    category: EntityCategory;
    promptBlock: string;
    representations: HydratedEntityRepresentation[];
    voice?: ResolvedCharacterVoice;
};

export type ExtractVideoAudioReference = (input: {
    videoRef: ReferenceVideo;
    projectId: string;
    clientOperationId: string;
}) => Promise<ReferenceAudio>;

let registeredVideoAudioExtractor: ExtractVideoAudioReference | null = null;

/** Canvas page registers the audio extractor backed by native Go FFmpeg. */
export function registerVideoAudioReferenceExtractor(extractor: ExtractVideoAudioReference) {
    registeredVideoAudioExtractor = extractor;
}

async function deriveVideoAudioReferenceViaBackend(input: {
    videoRef: ReferenceVideo;
    projectId: string;
    clientOperationId: string;
}): Promise<ReferenceAudio> {
    const { videoRef, projectId, clientOperationId } = input;
    const node: CanvasNodeData = {
        id: videoRef.id || clientOperationId,
        type: CanvasNodeType.Video,
        title: videoRef.name || "视频",
        position: { x: 0, y: 0 },
        width: 360,
        height: 220,
        metadata: {
            storageKey: videoRef.storageKey,
            content: videoRef.url,
            durationMs: videoRef.durationMs,
        },
    };
    if (!canDeriveNodeViaBackend(node)) {
        throw new Error("当前环境不支持自动从视频提取参考音轨，请先将视频提取为音频节点后再引用");
    }
    const derived = await deriveNodeSeparatedAudioViaBackend(node, {
        idempotencyKey: `stem-video-audio:${projectId}:${node.id}:${clientOperationId}`,
        canvasId: projectId,
    });
    if (!derived?.audio) {
        throw new Error("从参考视频提取音轨失败，请重试");
    }
    return {
        id: node.id,
        name: `${node.title || "视频"} · 音轨`,
        type: derived.audio.mimeType || "audio/mpeg",
        url: derived.audio.url,
        storageKey: derived.audio.storageKey,
        durationMs: derived.durationMs || derived.audio.durationMs || videoRef.durationMs,
    };
}

export async function hydrateNodeGenerationContext(
    context: NodeGenerationContext,
    projectId: string,
    domainProjectId?: string,
    mode?: CanvasGenerationMode,
    includeCharacterVoiceSamples = false,
    includeCharacterPrompt = true,
    referenceLimits?: ModelReferenceLimits,
    knownAssets?: Asset[],
    extractVideoAudio?: ExtractVideoAudioReference,
) {
    if (context.referenceAudios.some((audio) => Boolean(audio.extractFromVideo))) {
        const extractor = extractVideoAudio ?? registeredVideoAudioExtractor ?? deriveVideoAudioReferenceViaBackend;
        const referenceAudios = await Promise.all(
            context.referenceAudios.map(async (audio) => {
                if (!audio.extractFromVideo) return audio;
                const sourceFingerprint = audio.extractFromVideo.storageKey || audio.extractFromVideo.url || `${Date.now()}`;
                const extracted = await extractor({
                    videoRef: audio.extractFromVideo,
                    projectId,
                    clientOperationId: `video-audio-ref-${audio.id}-${sourceFingerprint.slice(-24)}`,
                });
                return {
                    ...extracted,
                    id: audio.id,
                    sourceNodeId: audio.sourceNodeId,
                };
            }),
        );
        context = { ...context, referenceAudios };
    }
    if (mode === "video" || mode === "audio") {
        const [referenceVideos, referenceAudios] = await Promise.all([
            Promise.all(context.referenceVideos.map((video) => (video.providerAsset ? video : resolveReferenceMediaDuration(video)))),
            Promise.all(context.referenceAudios.map((audio) => (audio.providerAsset ? audio : resolveReferenceMediaDuration(audio)))),
        ]);
        context = { ...context, referenceVideos, referenceAudios };
    }
    let referenceImages = await Promise.all(
        context.referenceImages.map(async (image) => {
            if (image.source?.kind === "drawing") return resolveCanvasDrawingReference(projectId, image);
            if (image.source?.kind === "colorgrade") return resolveCanvasColorGradeReference(image);
            // Backend task preparation consumes these references directly. Reading
            // their preview blob here would make submission wait for the UI cache.
            if (image.providerAsset || resourceIdFromStorageKey(image.storageKey) || /^https?:\/\//i.test(image.url || image.dataUrl)) return image;
            const { imageToDataUrl } = await import("@/services/image-storage");
            return { ...image, dataUrl: await imageToDataUrl(image) };
        }),
    );
    if (!context.characterReferences.length) return { ...context, referenceImages };

    const { getResource, resourceFileUrl, resourceStorageKey } = await import("@/services/api/resources");
    const details = await Promise.all(
        context.characterReferences.map((reference) => resolveEntityDetail(reference, domainProjectId, knownAssets)),
    );

    // 没有可信的能力声明时不知道上游能收几张图：只带每个主体的一张主参考图，补充视图交给用户自己连线，
    // 避免自动塞进用户没选过的素材把请求撑爆。有声明时才按剩余容量补充多视角参考图。
    const remainingBudget = referenceLimits ? Math.max(0, referenceLimits.maxImages - referenceImages.length) : 0;
    const selected = details.flatMap((detail) => {
        const representation = preferredEntityRepresentation(detail.representations);
        return representation ? [representation] : [];
    });
    const usedKeys = new Set(selected.map((item) => item.key));
    const supplements = details.flatMap((detail) =>
        detail.representations.filter((item) => {
            if (usedKeys.has(item.key)) return false;
            if (detail.category === "character" && !["front", "side", "back", "turnaround_sheet", "primary", "outfit", "expression"].includes(item.role)) {
                return false;
            }
            usedKeys.add(item.key);
            return true;
        }),
    );

    const entityBlocks = details.map((detail) => detail.promptBlock);
    const resolvedCharacterVersions = details.map((detail) => ({ assetId: detail.assetId, versionId: detail.versionId }));
    const resolvedCharacterVoices = details.flatMap((detail) => (detail.voice ? [detail.voice] : []));

    const usedAudioKeys = new Set<string>(
        context.referenceAudios
            .map((audio) => resourceIdFromStorageKey(audio.storageKey) || audio.url || "")
            .filter(Boolean),
    );
    const voiceSamples: ResolvedCharacterVoice[] = [];
    // 视频模型与支持参考音频的配音模型（如 Seed Audio 1.5）均可直接消费角色卡绑定的声音样本。
    if ((mode === "video" || mode === "audio") && includeCharacterVoiceSamples) {
        resolvedCharacterVoices.forEach((voice) => {
            const sampleKey = voice.sampleResourceId || voice.sampleUrl?.trim() || "";
            if (!sampleKey || usedAudioKeys.has(sampleKey)) return;
            usedAudioKeys.add(sampleKey);
            voiceSamples.push(voice);
        });
    }
    const maxAudios = referenceLimits?.maxAudios ?? 3;
    if (voiceSamples.length > 0 && context.referenceAudios.length + voiceSamples.length > maxAudios) {
        throw new Error(`当前模型参考音频容量不足：已连接 ${context.referenceAudios.length} 个音频，角色声音样本还需要 ${voiceSamples.length} 个名额`);
    }
    const characterVoiceAudios: ReferenceAudio[] = await Promise.all(
        voiceSamples.map(async (voice): Promise<ReferenceAudio> => {
            const sourceNodeId = context.characterReferences.find((reference) => reference.assetId === voice.assetId)?.nodeId;
            if (voice.sampleResourceId) {
                const resource = await getResource(voice.sampleResourceId);
                const extension = audioFileExtension(resource.mimeType, resource.objectKey);
                return resolveReferenceMediaDuration({
                    id: `character-voice-${voice.assetId}`,
                    sourceNodeId,
                    name: `${voice.characterName}-声音样本.${extension}`,
                    type: resource.mimeType || "audio/mpeg",
                    url: resourceFileUrl(voice.sampleResourceId),
                    storageKey: resourceStorageKey(voice.sampleResourceId),
                    durationMs: resource.durationMs,
                    bytes: resource.size,
                } satisfies ReferenceAudio);
            }
            const sampleUrl = voice.sampleUrl!.trim();
            const extension = audioFileExtension("", sampleUrl);
            return resolveReferenceMediaDuration({
                id: `character-voice-${voice.assetId}`,
                sourceNodeId,
                name: `${voice.characterName}-声音样本.${extension}`,
                type: "audio/mpeg",
                url: sampleUrl,
            } satisfies ReferenceAudio);
        }),
    );
    const referenceAudios = [...context.referenceAudios, ...characterVoiceAudios];

    // 音频模式下，只要角色卡已绑定声音样本或预设 voiceKey，或当前模型本身不支持参考图，就跳过角色肖像图回退。
    const audioAllowsEntityImages = !referenceLimits || referenceLimits.maxImages > 0;
    const shouldIncludeEntityImages =
        mode !== "audio" ||
        (audioAllowsEntityImages &&
            !resolvedCharacterVoices.some((voice) => Boolean(voice.voiceKey)) &&
            characterVoiceAudios.length === 0 &&
            context.referenceImages.length === 0 &&
            referenceAudios.length === 0);
    if (shouldIncludeEntityImages) {
        const maxEntityImages = mode === "audio" ? 1 : selected.length + Math.max(0, remainingBudget - selected.length);
        const entityImages = [...selected, ...supplements.slice(0, Math.max(0, remainingBudget - selected.length))]
            .slice(0, maxEntityImages)
            .map((representation, index) => {
                const storageKey = representation.storageKey || (representation.resourceId ? resourceStorageKey(representation.resourceId) : undefined);
                const dataUrl = storageKey ? "" : (representation.url || "");
                return {
                    id: `character-reference-${index + 1}`,
                    sourceNodeId: representation.sourceNodeId,
                    name: `character-reference-${index + 1}.png`,
                    type: "image/png",
                    dataUrl,
                    ...(representation.url ? { url: representation.url } : {}),
                    ...(storageKey ? { storageKey } : {}),
                } satisfies ReferenceImage;
            });
        referenceImages = [...referenceImages, ...entityImages];
    }
    const voiceBlocks = mode === "video" ? resolvedCharacterVoices.map(compileResolvedVoicePrompt) : [];

    // 角色/主体图可能被普通图片和其他主体的主图隔开；声音样本也可能已作为普通音频连接。
    // 必须从最终发送数组取编号，不能用主体序号推算图片/音频序号。
    const includeAudioBindings = mode === "video" || (mode === "audio" && characterVoiceAudios.length > 0);
    const characterBindings = details.map((detail, index) => {
        const reference = context.characterReferences[index]!;
        const imageIds = referenceImages.filter((image) => image.sourceNodeId === reference.nodeId).map((image) => image.id);
        const sampleResourceId = detail.voice?.sampleResourceId;
        const sampleUrl = detail.voice?.sampleUrl?.trim();
        const audioIds = includeAudioBindings && (sampleResourceId || sampleUrl)
            ? referenceAudios
                  .filter((audio) =>
                      sampleResourceId
                          ? resourceIdFromStorageKey(audio.storageKey) === sampleResourceId
                          : Boolean(sampleUrl && audio.url === sampleUrl),
                  )
                  .map((audio) => audio.id)
            : [];
        return { role: index + 1, name: detail.title, entityCategory: detail.category, imageIds, audioIds };
    });

    return {
        ...context,
        // promptOnly 不追加主体设定，但已发送媒体的身份绑定不能被一起丢弃。
        prompt: [context.prompt.trim(), ...(includeCharacterPrompt ? [...entityBlocks, ...voiceBlocks] : [])].filter(Boolean).join("\n\n"),
        characterReferenceBindings: includeAudioBindings ? characterBindings : undefined,
        referenceImages,
        referenceAudios,
        resolvedCharacterVersions,
        resolvedCharacterVoices,
        imageCount: referenceImages.length,
        audioCount: referenceAudios.length,
    };
}

async function resolveEntityDetail(
    reference: { nodeId: string; assetId: string; requestedVersionId?: string },
    domainProjectId?: string,
    knownAssets?: Asset[],
): Promise<HydratedEntityDetail> {
    const unified = await loadUnifiedEntityAsset(reference.assetId, knownAssets);
    const isUnifiedEntity = Boolean(unified && !unified.primaryVersionId);
    const hasUnifiedContent = Boolean(
        unified && isUnifiedEntity && (
            !domainProjectId
            || entityCardRepresentations(unified).length > 0
            || Boolean(entityCardCover(unified))
            || entityCardHasVoice(unified)
            || normalizeEntityCategory(unified.category) !== "character"
        ),
    );
    if (unified && hasUnifiedContent) {
        return hydratedDetailFromEntityAsset(unified, reference.nodeId);
    }

    if (domainProjectId) {
        try {
            const { getProjectCharacter } = await import("@/services/api/projects");
            const detail = await getProjectCharacter(domainProjectId, reference.assetId);
            const voice = detail.character.voice
                ? (() => {
                      const language = stringField(detail.character.definition.voiceLanguage) || stringField(detail.character.voice.profile.language);
                      const voiceAge = stringField(detail.character.definition.voiceAge);
                      const timbre = stringField(detail.character.definition.voiceTimbre) || stringField(detail.character.voice.profile.timbre);
                      const deliveryInstructions = stringField(detail.character.voice.instructions);
                      const sampleResourceId = stringField(detail.character.voice.profile.sampleResourceId);
                      return {
                          assetId: detail.asset.id,
                          versionId: detail.character.versionId,
                          characterName: detail.asset.title,
                          voiceKey: stringField(detail.character.voice.profile.voiceKey),
                          sampleResourceId: sampleResourceId || undefined,
                          language: language || undefined,
                          voiceAge: voiceAge || undefined,
                          timbre: timbre || undefined,
                          deliveryInstructions: deliveryInstructions || undefined,
                          instructions: [language && `语言与口音：${language}`, voiceAge && `声音年龄感：${voiceAge}`, timbre && `音色气质：${timbre}`, deliveryInstructions].filter(Boolean).join("；"),
                      } satisfies ResolvedCharacterVoice;
                  })()
                : undefined;
            return {
                assetId: detail.asset.id,
                versionId: detail.character.versionId,
                title: detail.asset.title,
                category: "character",
                promptBlock: compileCharacterReferencePrompt(detail.asset.title, detail.character.definition),
                representations: detail.character.representations.map((item) => ({
                    key: `res:${item.resourceId}`,
                    role: item.role,
                    resourceId: item.resourceId,
                    sourceNodeId: reference.nodeId,
                })),
                voice,
            };
        } catch (error) {
            // 独立主体卡（含无图草稿卡或跨项目卡）不在当前项目角色关联表中时，回退使用统一主体卡自身数据。
            if (unified && isUnifiedEntity) {
                return hydratedDetailFromEntityAsset(unified, reference.nodeId);
            }
            throw error;
        }
    }

    if (unified) {
        return hydratedDetailFromEntityAsset(unified, reference.nodeId);
    }
    throw new Error(`找不到主体卡 ${reference.assetId}，请确认该主体卡未被删除`);
}

async function loadUnifiedEntityAsset(assetId: string, knownAssets?: Asset[]): Promise<EntityAsset | null> {
    const fromKnown = knownAssets?.find((item): item is EntityAsset => item.id === assetId && item.kind === "entity");
    if (fromKnown) return fromKnown;
    try {
        const { useAssetStore } = await import("@/stores/use-asset-store");
        const fromStore = useAssetStore.getState().assets.find((item): item is EntityAsset => item.id === assetId && item.kind === "entity");
        if (fromStore) return fromStore;
    } catch {
        // Ignore store access issues in minimal test environments.
    }
    try {
        const { getWorkspaceAsset } = await import("@/services/api/workspace-data");
        const res = await getWorkspaceAsset(assetId);
        const normalized = normalizeWorkspaceAssetPayload(res.asset);
        return normalized.kind === "entity" ? normalized : null;
    } catch {
        return null;
    }
}

function hydratedDetailFromEntityAsset(entity: EntityAsset, sourceNodeId: string): HydratedEntityDetail {
    const category = normalizeEntityCategory(entity.category);
    const reps = entityCardRepresentations(entity).map((rep, index): HydratedEntityRepresentation => {
        const resourceId = rep.resourceId?.trim() || resourceIdFromStorageKey(rep.storageKey) || undefined;
        return {
            key: resourceId ? `res:${resourceId}` : `url:${rep.url || index}`,
            role: rep.role || "primary",
            resourceId,
            storageKey: rep.storageKey,
            url: rep.url,
            sourceNodeId,
        };
    });
    const voiceBinding = category === "character" ? entity.data.voice : undefined;
    const sampleResourceId = entityCardVoiceSampleResourceId(voiceBinding);
    const sampleUrl = !sampleResourceId ? stringField(voiceBinding?.sampleUrl) : "";
    const voiceKey = stringField(voiceBinding?.voiceKey);
    const language = stringField(voiceBinding?.language) || stringField(entity.data.definition.voiceLanguage);
    const voiceAge = stringField(voiceBinding?.voiceAge) || stringField(entity.data.definition.voiceAge);
    const timbre = stringField(voiceBinding?.timbre) || stringField(entity.data.definition.voiceTimbre);
    const deliveryInstructions = stringField(voiceBinding?.instructions);
    // 与 UI 保持同一绑定谓词：只有绑定了真实音色键或参考音频样本时才作为角色声音注入。
    const hasVoice = entityVoiceHasBinding(voiceBinding);
    const versionId = entity.primaryVersionId || entity.updatedAt || "unified-v1";
    const voice: ResolvedCharacterVoice | undefined = hasVoice
        ? {
              assetId: entity.id,
              versionId,
              characterName: entity.title,
              voiceKey,
              sampleResourceId,
              ...(sampleUrl ? { sampleUrl } : {}),
              language: language || undefined,
              voiceAge: voiceAge || undefined,
              timbre: timbre || undefined,
              deliveryInstructions: deliveryInstructions || undefined,
              instructions: [
                  language && `语言与口音：${language}`,
                  voiceAge && `声音年龄感：${voiceAge}`,
                  timbre && `音色气质：${timbre}`,
                  deliveryInstructions,
              ]
                  .filter(Boolean)
                  .join("；"),
          }
        : undefined;

    return {
        assetId: entity.id,
        versionId,
        title: entity.title,
        category,
        promptBlock: compileEntityReferencePrompt(entity),
        representations: reps,
        voice,
    };
}

function supportsOmniVideoReferences(config: AiConfig | undefined, operation?: string): boolean {
    if (!config) return false;
    const videoCapability = modelCapabilityConfigFor(config, config.model).video;
    return operation === "reference_to_video"
        && Boolean(videoCapability?.operations.includes("reference_to_video") && ((videoCapability.references.maxVideos ?? 0) > 0 || (videoCapability.references.maxAudios ?? 0) > 0));
}

/** Resolve bound references against the connected shelf order so @图片N always matches the shelf. */
export function compileNodeGenerationReferences<T extends NodeGenerationContext>(context: T, config: AiConfig, operation?: string): T {
    const omniVideoReferences = supportsOmniVideoReferences(config, operation);
    const compiled = compileBoundMediaReferences(context);
    return omniVideoReferences && context.characterReferenceBindings?.length
        ? { ...compiled, prompt: `${renderCharacterReferenceBindings(context.characterReferenceBindings, compiled)}\n\n${compiled.prompt}` }
        : compiled;
}

function preferredEntityRepresentation(representations: HydratedEntityRepresentation[]) {
    return ["turnaround_sheet", "primary", "front", "side", "back", "angle"].map((role) => representations.find((item) => item.role === role)).find(Boolean) || representations[0];
}

function compileResolvedVoicePrompt(voice: ResolvedCharacterVoice) {
    return [
        `【角色声音：${voice.characterName}】`,
        voice.language && `语言与口音：${voice.language}`,
        voice.voiceAge && `声音年龄感：${voice.voiceAge}`,
        voice.timbre && `音色气质：${voice.timbre}`,
        voice.deliveryInstructions && `表演与朗读要求：${voice.deliveryInstructions}`,
    ].filter(Boolean).join("\n");
}

function stringField(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}
