import type { AiTextMessage } from "@/services/api/image";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasConnection, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
import { canvasGenerationMentionMatches, canonicalizeCanvasMediaSlotKind, hasCanvasMentionBoundary as hasMentionBoundary, getGenerationResourceNodes, getContextResourceNodes, getMentionResourceNodes, referencedExternalAssetIdsInPrompt } from "@/lib/canvas/canvas-resource-references";
import { getExternalAssetSnapshot } from "@/hooks/use-external-asset-sources";
import type { ProviderExternalAssetRef } from "@/lib/provider-external-assets";
import { buildTextRewritePrompt } from "@/lib/prompts";
import { canvasNodeVideoPreviewUrl, canvasVideoAssetPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import { isNeutralColorGrade } from "@/lib/canvas/canvas-color-grade";
import { getNodeResourceKind } from "@/lib/canvas/node-registry";
import { nodeReferenceImage } from "@/lib/canvas/canvas-project-generation";
import type { ModelInputSummary } from "@/lib/model-selection";
import { countCharacterCardVoiceSamples, normalizeEntityCategory } from "@/lib/entity-card";
import type { Asset, EntityCategory } from "@/stores/use-asset-store";
import { assertCanvasImageReferenceTable, findCanvasImageReferenceTableError, type CanvasImageTableReference } from "@/lib/canvas/canvas-reference-table";
import { findBoundMediaImageTableError, type BoundMediaMention, type CharacterReferenceBinding } from "@/lib/canvas/generation-reference-contract";
import { hasConnectedExplicitVideoFrame } from "@/lib/canvas/video-reference-mode";

export { compileNodeGenerationReferences, hydrateNodeGenerationContext } from "./canvas-node-generation-hydrate";

export type CharacterGenerationReference = {
    nodeId: string;
    assetId: string;
    requestedVersionId?: string;
};

export type ResolvedCharacterVoice = {
    assetId: string;
    versionId: string;
    characterName: string;
    voiceKey: string;
    sampleResourceId?: string;
    sampleUrl?: string;
    language?: string;
    voiceAge?: string;
    timbre?: string;
    deliveryInstructions?: string;
    instructions: string;
};

export type NodeGenerationContext = {
    prompt: string;
    characterReferenceBindings?: CharacterReferenceBinding[];
    boundMediaMentions?: BoundMediaMention[];
    imageReferenceTableReferences?: CanvasImageTableReference[];
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    characterReferences: CharacterGenerationReference[];
    resolvedCharacterVersions: Array<{ assetId: string; versionId: string }>;
    resolvedCharacterVoices: ResolvedCharacterVoice[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

export type NodeGenerationInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio" | "character";
    slotKind?: "video";
    entityCategory?: EntityCategory;
    sourceKind?: "drawing";
    title: string;
    previewUrl?: string;
    alwaysIncludeText?: boolean;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
    character?: CharacterGenerationReference;
};

export type CanvasNodeGenerationPreview = {
    inputSummary: ModelInputSummary;
    preflightError: string;
    providerExternalReferences: Array<{ label: string; providerAsset: ProviderExternalAssetRef }>;
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
};

export function resolveCanvasNodeGenerationPreview(
    node: CanvasNodeData,
    mode: CanvasGenerationMode,
    prompt: string,
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    assets: Asset[],
): CanvasNodeGenerationPreview {
    const graphNodes = nodes.some((item) => item.id === node.id) ? nodes : [node, ...nodes];
    const editingTextNode = node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim());
    const effectivePrompt = editingTextNode ? buildTextRewritePrompt(node.metadata!.content!.trim(), prompt) : prompt;
    const promptOnly = mode === "video";
    const preserveMediaBindings = mode === "video";
    const { context, tableReferences, sourceNode, skipAssertions } = computeNodeGenerationContext(
        node.id,
        graphNodes,
        connections,
        effectivePrompt,
        assets,
        promptOnly,
        preserveMediaBindings,
    );
    const characterVoiceAudioCount = countCharacterCardVoiceSamples(context.characterReferences, assets, graphNodes);
    const inputSummary: ModelInputSummary = {
        textCount: (prompt.trim() ? 1 : 0) + context.textCount,
        imageCount: context.imageCount,
        videoCount: context.videoCount,
        audioCount: context.audioCount,
        characterCount: context.characterReferences.length,
        characterVoiceAudioCount,
    };
    const providerExternalReferences = [
        ...context.referenceImages.flatMap((item) => (item.providerAsset ? [{ label: item.name, providerAsset: item.providerAsset }] : [])),
        ...context.referenceVideos.flatMap((item) => (item.providerAsset ? [{ label: item.name, providerAsset: item.providerAsset }] : [])),
        ...context.referenceAudios.flatMap((item) => (item.providerAsset ? [{ label: item.name, providerAsset: item.providerAsset }] : [])),
    ];
    let preflightError = formatPendingMediaConversionError(node.id, graphNodes, connections) || formatPendingUpstreamMediaError(node.id, graphNodes, connections);
    if (!preflightError && !skipAssertions) {
        preflightError = formatMissingExplicitVideoFrameError(sourceNode, context, graphNodes, connections);
    }
    if (!preflightError && !skipAssertions) {
        if (!preserveMediaBindings && (sourceNode?.type === CanvasNodeType.Image || sourceNode?.type === CanvasNodeType.Video)) {
            preflightError = findCanvasImageReferenceTableError(context.prompt, tableReferences);
        } else if (preserveMediaBindings && sourceNode) {
            preflightError = findBoundMediaImageTableError(context);
        }
    }
    return {
        inputSummary,
        preflightError,
        providerExternalReferences,
        referenceVideos: context.referenceVideos,
        referenceAudios: context.referenceAudios,
    };
}

export function buildNodeGenerationContext(
    nodeId: string,
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    prompt: string,
    assets: Asset[],
    promptOnly = false,
    options: { preserveMediaBindings?: boolean } = {},
): NodeGenerationContext {
    const pendingError = formatPendingMediaConversionError(nodeId, nodes, connections) || formatPendingUpstreamMediaError(nodeId, nodes, connections);
    if (pendingError) throw new Error(pendingError);
    const { context, mentionInputs, tableReferences, sourceNode, skipAssertions } = computeNodeGenerationContext(
        nodeId,
        nodes,
        connections,
        prompt,
        assets,
        promptOnly,
        Boolean(options.preserveMediaBindings),
    );
    if (!skipAssertions) {
        const missingFrameError = formatMissingExplicitVideoFrameError(sourceNode, context, nodes, connections);
        if (missingFrameError) throw new Error(missingFrameError);
        assertResolvableGenerationMentions(prompt, mentionInputs);
    }
    if (!skipAssertions && !options.preserveMediaBindings && (sourceNode?.type === CanvasNodeType.Image || sourceNode?.type === CanvasNodeType.Video)) {
        assertCanvasImageReferenceTable(context.prompt, tableReferences);
    }
    return context;
}

import { mediaConversionSourceFingerprint } from "@/lib/canvas/media-conversion-fingerprint";
export { mediaConversionSourceFingerprint };

/**
 * 遍历节点上游的所有连接节点（按拓扑遍历，不要求上游已完成或有 content）：
 * - 直接入边 `upstream -> node`
 * - 共享配置节点拓扑 `node -> Config <- upstream`（与 getGenerationResourceNodes 同源）
 * - 穿透 `Config` 和 `ColorGrade` 中间节点（如 `Image -> ColorGrade -> Video`、`Image -> Config -> Video`）
 */
function collectConnectedUpstreamNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasNodeData[] {
    const nodesById = new Map(nodes.map((item) => [item.id, item]));
    const queue: string[] = [];
    for (const connection of connections) {
        if (connection.toNodeId === nodeId) {
            queue.push(connection.fromNodeId);
        } else if (connection.fromNodeId === nodeId && nodesById.get(connection.toNodeId)?.type === CanvasNodeType.Config) {
            queue.push(connection.toNodeId);
        }
    }
    const visited = new Set<string>([nodeId]);
    const upstream: CanvasNodeData[] = [];
    while (queue.length) {
        const sourceId = queue.shift()!;
        if (visited.has(sourceId)) continue;
        visited.add(sourceId);
        const source = nodesById.get(sourceId);
        if (!source) continue;
        upstream.push(source);
        if (source.type === CanvasNodeType.Config || source.type === CanvasNodeType.ColorGrade) {
            for (const connection of connections) {
                if (connection.toNodeId === source.id && !visited.has(connection.fromNodeId)) {
                    queue.push(connection.fromNodeId);
                }
            }
        }
    }
    return upstream;
}

/**
 * 图片/视频/配置生成节点的上游素材（图片、视频、音频，含经由 Config / ColorGrade 透传）仍在生成中时，
 * 它的结果还没写进节点，此刻提交会把该参考悄悄丢掉：首尾帧视频会退化成文生视频，白白扣费还画风漂移。
 * 因此在提交前拦住，等上游完成后再生成。
 */
export function findPendingUpstreamMediaInput(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const target = nodes.find((item) => item.id === nodeId);
    if (target?.type !== CanvasNodeType.Video && target?.type !== CanvasNodeType.Image && target?.type !== CanvasNodeType.Config) return null;
    const mediaTypes = new Set<string>([CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio]);
    for (const source of collectConnectedUpstreamNodes(nodeId, nodes, connections)) {
        if (mediaTypes.has(source.type) && source.metadata?.status === "loading") return source;
    }
    return null;
}

function formatPendingUpstreamMediaError(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): string {
    const pending = findPendingUpstreamMediaInput(nodeId, nodes, connections);
    if (!pending) return "";
    return `上游「${pending.title || pending.id}」仍在生成，完成后再生成，否则该参考素材会被漏掉`;
}

/**
 * 用户明确处于「首尾帧模式」（image_to_video）或绑定了当前仍在连接中的首尾帧节点，但没有就绪参考图片时，
 * 绝不静默降级为文生视频，避免未同步完的图片导致白扣费与画风漂移。
 * 若节点已连入角色卡/参考视频/音频，或显式设置了其他视频模式（如 text_to_video / reference_to_video / extend），则放行。
 */
function formatMissingExplicitVideoFrameError(
    sourceNode: CanvasNodeData | undefined,
    context: NodeGenerationContext,
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
): string {
    if (sourceNode?.type !== CanvasNodeType.Video) return "";
    if (context.imageCount > 0) return "";
    if (context.characterReferences.length > 0 || context.videoCount > 0 || context.audioCount > 0) return "";
    const explicitOp = sourceNode.metadata?.videoEditOperation?.trim();
    if (explicitOp && explicitOp !== "image_to_video") return "";
    const connectedUpstreamIds = new Set(collectConnectedUpstreamNodes(sourceNode.id, nodes, connections).map((item) => item.id));
    const explicitFrameMode = explicitOp === "image_to_video"
        || hasConnectedExplicitVideoFrame(sourceNode.metadata, connectedUpstreamIds);
    if (!explicitFrameMode) return "";
    return "当前处于首尾帧模式，请先连接首帧图片或等待上游图片就绪后再生成";
}

function formatPendingMediaConversionError(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): string {
    const pendingConversion = findPendingMediaConversionInput(nodeId, nodes, connections);
    if (!pendingConversion) return "";
    const status = pendingConversion.metadata?.mediaConversion?.status;
    const reason = status === "stale" ? "输入或方式已变化" : status === "processing" ? "仍在处理中" : "尚未完成本地转换";
    return `转换节点「${pendingConversion.title || pendingConversion.id}」${reason}，完成后才能执行下游生成`;
}

function computeNodeGenerationContext(
    nodeId: string,
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    prompt: string,
    assets: Asset[],
    promptOnly: boolean,
    preserveMediaBindings: boolean,
) {
    const connectedInputs = withArkAssetReferenceInputs(buildNodeGenerationInputs(nodeId, nodes, connections), nodes, assets);
    const sourceNode = nodes.find((node) => node.id === nodeId);
    if (sourceNode?.metadata?.videoEditOperation === "draft_to_final" || Boolean(sourceNode?.metadata?.videoDraftTaskId?.trim())) {
        return {
            context: {
                prompt: "",
                referenceImages: [],
                referenceVideos: [],
                referenceAudios: [],
                characterReferences: [],
                resolvedCharacterVersions: [],
                resolvedCharacterVoices: [],
                textCount: 0,
                imageCount: 0,
                videoCount: 0,
                audioCount: 0,
            } satisfies NodeGenerationContext,
            mentionInputs: [] as NodeGenerationInput[],
            tableReferences: [] as CanvasImageTableReference[],
            sourceNode,
            skipAssertions: true,
        };
    }
    // 显式 @ 引用必须与提示词面板展示的资源集合一致；默认自动输入仍只取入边，
    // 避免已有图片在没有 @图片N 时被悄悄当作自身参考图。
    const mentionInputs = nodeGenerationMentionInputs(nodeId, nodes, connections, assets, prompt);
    const storyboardInputs = getConnectedStoryboardRows(nodeId, nodes, connections);
    const hasExplicitResourceMention = hasResolvableGenerationMention(prompt, mentionInputs);
    const hasConnectedMedia = connectedInputs.some((input) => input.type === "image" || input.type === "video" || input.type === "audio" || input.type === "character");
    if ((promptOnly && hasConnectedMedia) || (Boolean(sourceNode?.metadata?.composerContent?.trim()) && sourceNode?.type === CanvasNodeType.Config) || hasExplicitResourceMention) {
        const includeConnectedMedia = (promptOnly || sourceNode?.type === CanvasNodeType.Config) && hasConnectedMedia;
        const preserveConnectedVideos = sourceNode?.type === CanvasNodeType.Audio;
        const context = buildComposerGenerationContext(
            mentionInputs,
            prompt,
            // 自动带入全部连线媒体时，视频节点的历史首尾帧字段不能再额外追加参考图。
            includeConnectedMedia ? [] : [sourceNode?.metadata?.videoStartFrameNodeId, sourceNode?.metadata?.videoEndFrameNodeId].filter((id): id is string => Boolean(id)),
            promptOnly,
            includeConnectedMedia,
            connectedInputs,
            preserveMediaBindings,
            preserveConnectedVideos,
        );
        const tableReferences = generationImageTableReferences(context.referenceImages, mentionInputs);
        if (preserveMediaBindings) context.imageReferenceTableReferences = tableReferences;
        return { context, mentionInputs, tableReferences, sourceNode, skipAssertions: false };
    }

    const isStoryboardMedia = sourceNode?.type === CanvasNodeType.Image || sourceNode?.type === CanvasNodeType.Video;
    const basePrompt = isStoryboardMedia && storyboardInputs.length ? removeTrailingInputBlocks(prompt, storyboardInputs) : prompt;
    const textInputs = connectedInputs.filter((input) => input.type === "text");
    const characterReferences = connectedInputs.map((input) => input.character).filter((item): item is CharacterGenerationReference => Boolean(item));
    const upstreamText = textInputs
        .map((input) => input.text)
        .filter(Boolean)
        .join("\n\n");
    const referenceImages = connectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = connectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = connectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    const composedPrompt = promptOnly ? prompt : upstreamText ? `${basePrompt}\n\n${upstreamText}` : basePrompt;
    const tableReferences = generationImageTableReferences(referenceImages, connectedInputs);
    return {
        context: {
            prompt: composedPrompt,
            referenceImages,
            referenceVideos,
            referenceAudios,
            characterReferences,
            resolvedCharacterVersions: [],
            resolvedCharacterVoices: [],
            textCount: textInputs.length,
            imageCount: referenceImages.length,
            videoCount: referenceVideos.length,
            audioCount: referenceAudios.length,
            ...(preserveMediaBindings ? { imageReferenceTableReferences: tableReferences } : {}),
        } satisfies NodeGenerationContext,
        mentionInputs,
        tableReferences,
        sourceNode,
        skipAssertions: false,
    };
}

/**
 * 转换节点允许提前连到下游，但只有与当前唯一媒体输入匹配的已物化结果才能进入生成请求。
 * 沿上游链路检查也覆盖“生成节点 -> 配置节点 -> 转换节点”的接法。
 */
export function findPendingMediaConversionInput(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    const queue = connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId);
    const visited = new Set<string>();
    while (queue.length) {
        const sourceId = queue.shift()!;
        if (visited.has(sourceId)) continue;
        visited.add(sourceId);
        const source = nodesById.get(sourceId);
        if (!source) continue;
        if (source.type === CanvasNodeType.MediaConversion) {
            const state = source.metadata?.mediaConversion;
            const sourceInputs = connections
                .filter((connection) => connection.toNodeId === source.id)
                .map((connection) => nodesById.get(connection.fromNodeId))
                .filter((input): input is CanvasNodeData => Boolean(input && (input.type === CanvasNodeType.Image || input.type === CanvasNodeType.Video)));
            const sourceInput = sourceInputs[0];
            const ready = state?.status === "completed"
                && Boolean(state.resultStorageKey)
                && sourceInputs.length === 1
                && Boolean(sourceInput)
                && state.sourceNodeId === sourceInput?.id
                && state.sourceFingerprint === mediaConversionSourceFingerprint(sourceInput!);
            if (!ready) return source;
        }
        connections.filter((connection) => connection.toNodeId === sourceId).forEach((connection) => queue.push(connection.fromNodeId));
    }
    return null;
}

function removeTrailingInputBlocks(prompt: string, inputs: NodeGenerationInput[]) {
    let next = prompt.trim();
    let removed = true;
    while (removed) {
        removed = false;
        for (const input of inputs) {
            const block = input.text?.trim();
            if (!block || !next.endsWith(block)) continue;
            const prefix = next.slice(0, next.length - block.length);
            if (!prefix.trim() || !/\n\s*\n$/.test(prefix)) continue;
            next = prefix.trimEnd();
            removed = true;
            break;
        }
    }
    return next;
}

function buildComposerGenerationContext(
    inputs: NodeGenerationInput[],
    prompt: string,
    videoFrameNodeIds: string[] = [],
    promptOnly = false,
    includeConnectedMedia = false,
    workflowMediaInputs: NodeGenerationInput[] = [],
    preserveMediaBindings = false,
    preserveConnectedVideos = false,
): NodeGenerationContext {
    const normalizedPrompt = preserveMediaBindings ? prompt : normalizeGenerationNodeMentionTokens(prompt, inputs);
    const slotInputByToken = new Map(generationSlotEntries(inputs).map(({ token, input }) => [token, input]));
    const assetInputById = new Map(inputs.filter((input) => input.nodeId.startsWith("asset:")).map((input) => [input.nodeId.slice("asset:".length), input]));
    const externalInputById = new Map(inputs.filter((input) => input.nodeId.startsWith("external:")).map((input) => [input.nodeId.slice("external:".length), input]));
    const nodeInputById = new Map(inputs.filter((input) => !input.nodeId.startsWith("asset:") && !input.nodeId.startsWith("external:")).map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, drawing: 0, video: 0, audio: 0, text: 0, character: 0 };
    let hasToken = false;
    let lastIndex = 0;
    let nextPrompt = "";
    const boundMediaMentions = new Map<string, BoundMediaMention>();

    if (includeConnectedMedia) {
        // 先固定“图片1/视频1”等提示词标签的顺序，和工作流槽位保持一致；
        // 用户先 @ 第二张图时，提示词也不会把它误标成第一张。
        workflowMediaInputs.forEach((input) => {
            if (input.type === "text" || labelByNodeId.has(input.nodeId)) return;
            const labelKind = input.sourceKind === "drawing" ? "drawing" : input.type;
            labelByNodeId.set(input.nodeId, generationLabel(labelKind, counts[labelKind]++, input.entityCategory));
        });
    }

    for (const match of canvasGenerationMentionMatches(normalizedPrompt)) {
        if (match.index === undefined) continue;
        nextPrompt += normalizedPrompt.slice(lastIndex, match.index);
        const input = resolveGenerationMention(normalizedPrompt, match, slotInputByToken, nodeInputById, assetInputById, externalInputById);
        if (input) {
            hasToken = true;
            let label = labelByNodeId.get(input.nodeId);
            if (!label) {
                const labelKind = input.sourceKind === "drawing" ? "drawing" : input.type;
                label = generationLabel(labelKind, counts[labelKind]++, input.entityCategory);
                labelByNodeId.set(input.nodeId, label);
                if (input.type === "text") textBlocks.push(`【${label}】\n${input.text || ""}`);
                else selectedInputs.push(input);
            }
            const media = input.image || input.video || input.audio;
            if (preserveMediaBindings && match[1] && media && (input.type === "image" || input.type === "video" || input.type === "audio")) {
                boundMediaMentions.set(match[0], { token: match[0], kind: input.type, referenceId: media.id });
                nextPrompt += match[0];
            } else nextPrompt += input.type === "text" ? `【${label}】` : `@${label}`;
        } else nextPrompt += match[0];
        lastIndex = match.index + match[0].length;
    }

    nextPrompt += normalizedPrompt.slice(lastIndex);
    // 显式 @文本 引用是用户写进输入框的内容，必须内联真实文本；promptOnly 只拦自动上游文本。
    if (textBlocks.length) nextPrompt = `${nextPrompt.trim()}\n\n${textBlocks.join("\n\n")}`;
    if (preserveMediaBindings) {
        // Explicitly quoted text can itself contain selected media tokens.
        for (const match of nextPrompt.matchAll(/@\[(node|asset|external):([^\]]+)\]/gu)) {
            const input = match[1] === "node"
                ? nodeInputById.get(match[2]!)
                : match[1] === "asset"
                  ? assetInputById.get(match[2]!)
                  : externalInputById.get(match[2]!);
            const media = input?.image || input?.video || input?.audio;
            if (!input || !media || (input.type !== "image" && input.type !== "video" && input.type !== "audio")) continue;
            boundMediaMentions.set(match[0], { token: match[0], kind: input.type, referenceId: media.id });
            if (!selectedInputs.some((selected) => selected.nodeId === input.nodeId)) selectedInputs.push(input);
        }
    }
    if (includeConnectedMedia) {
        // 配置节点不能因为提示词里没有逐个 @ 就丢失已连接媒体。
        // 先按连线顺序放入媒体，避免用户在提示词里 @图片2 后改变参考素材的顺序；
        // 素材库中的显式 @ 引用仍保留在后面，不会被自动模式吞掉。
        const explicitInputs = selectedInputs.splice(0);
        const selectedNodeIds = new Set<string>();
        workflowMediaInputs.forEach((input) => {
            if (input.type === "text" || selectedNodeIds.has(input.nodeId)) return;
            selectedInputs.push(input);
            selectedNodeIds.add(input.nodeId);
        });
        explicitInputs.forEach((input) => {
            if (selectedNodeIds.has(input.nodeId)) return;
            selectedInputs.push(input);
            selectedNodeIds.add(input.nodeId);
        });
    } else if (preserveConnectedVideos) {
        // 音频节点连入的视频属于结构化目标素材（视频配音 / 声音分离 / 视频翻译），
        // 不能因提示词中显式 @音频N 指定参考音色而被过滤丢弃。
        const selectedNodeIds = new Set(selectedInputs.map((input) => input.nodeId));
        workflowMediaInputs.forEach((input) => {
            if (input.type !== "video" || !input.video || selectedNodeIds.has(input.nodeId)) return;
            selectedInputs.push(input);
            selectedNodeIds.add(input.nodeId);
        });
    }
    // 首尾帧是结构化生成参数，不受提示词中的 @ 引用筛选影响。
    const selectedNodeIds = new Set(selectedInputs.map((input) => input.nodeId));
    videoFrameNodeIds.forEach((nodeId) => {
        const input = nodeInputById.get(nodeId);
        if (!input?.image || selectedNodeIds.has(nodeId)) return;
        selectedInputs.push(input);
        selectedNodeIds.add(nodeId);
    });
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));
    const characterReferences = selectedInputs.map((input) => input.character).filter((item): item is CharacterGenerationReference => Boolean(item));

    if (!hasToken && !textBlocks.length && !selectedInputs.length) {
        return {
            prompt,
            referenceImages: [],
            referenceVideos: [],
            referenceAudios: [],
            characterReferences: [],
            resolvedCharacterVersions: [],
            resolvedCharacterVoices: [],
            textCount: 0,
            imageCount: 0,
            videoCount: 0,
            audioCount: 0,
        };
    }

    return {
        prompt: nextPrompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        characterReferences,
        resolvedCharacterVersions: [],
        resolvedCharacterVoices: [],
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
        ...(preserveMediaBindings ? {
            boundMediaMentions: [...boundMediaMentions.values()],
        } : {}),
    };
}

function generationSlotKind(input: NodeGenerationInput): "image" | "drawing" | "video" | "audio" | "text" | "character" {
    return input.slotKind ?? (input.sourceKind === "drawing" ? "drawing" : input.type);
}

export function generationInputMentionLabel(input: NodeGenerationInput, inputs: NodeGenerationInput[]) {
    const entry = generationSlotEntries(inputs).find((item) => item.input.nodeId === input.nodeId);
    return entry?.label || generationLabel(generationSlotKind(input), 0, input.entityCategory);
}

export function normalizeGenerationNodeMentionTokens(prompt: string, inputs: NodeGenerationInput[]) {
    const labelByNodeId = new Map(generationSlotEntries(inputs).map(({ input, label }) => [input.nodeId, label]));
    return prompt.replace(/@\[node:([^\]]+)\]/g, (token, nodeId: string, offset: number, source: string) => {
        const label = labelByNodeId.get(nodeId);
        if (!label) return token;
        const end = offset + token.length;
        return hasMentionBoundary(source, end) ? `@${label}` : `@${label} `;
    });
}

function hasResolvableGenerationMention(prompt: string, inputs: NodeGenerationInput[]) {
    return inspectGenerationMentions(prompt, inputs).hasResolved;
}

/** The prompt UI and the submit path share resource eligibility, not preview availability. */
export function inspectNodeGenerationMentions(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string, assets: Asset[]) {
    return inspectGenerationMentions(prompt, nodeGenerationMentionInputs(nodeId, nodes, connections, assets, prompt));
}

function nodeGenerationMentionInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], assets: Asset[], prompt = "") {
    const sourceNode = nodes.find((node) => node.id === nodeId);
    const portraitTextureInput = sourceNode?.type === CanvasNodeType.Image && sourceNode.metadata?.content && sourceNode.metadata?.portraitTexture
        ? (() => {
              const image = readReferenceImage(sourceNode, nodes, connections);
              return image ? [{ nodeId: sourceNode.id, type: "image" as const, title: sourceNode.title, image }] : [];
          })()
        : [];
    return withArkAssetReferenceInputs(
        mergeGenerationInputs(
            buildNodeMentionGenerationInputs(nodeId, nodes, connections),
            portraitTextureInput,
            buildAssetGenerationInputs(assets),
            buildExternalAssetGenerationInputs(sourceNode, prompt),
        ),
        nodes,
        assets,
    );
}

function assertResolvableGenerationMentions(prompt: string, inputs: NodeGenerationInput[]) {
    const { unresolved } = inspectGenerationMentions(prompt, inputs);
    if (!unresolved.length) return;
    throw new Error(`提示词中的 ${unresolved.join("、")} 没有对应的画布资源，请重新选择引用后再生成`);
}

function inspectGenerationMentions(prompt: string, inputs: NodeGenerationInput[]) {
    const normalizedPrompt = normalizeGenerationNodeMentionTokens(prompt, inputs);
    const slotInputByToken = new Map(generationSlotEntries(inputs).map(({ token, input }) => [token, input]));
    const nodeInputById = new Map(inputs.filter((input) => !input.nodeId.startsWith("asset:") && !input.nodeId.startsWith("external:")).map((input) => [input.nodeId, input]));
    const assetInputById = new Map(inputs.filter((input) => input.nodeId.startsWith("asset:")).map((input) => [input.nodeId.slice("asset:".length), input]));
    const externalInputById = new Map(inputs.filter((input) => input.nodeId.startsWith("external:")).map((input) => [input.nodeId.slice("external:".length), input]));
    const unresolved = new Set<string>();
    let hasResolved = false;
    for (const match of canvasGenerationMentionMatches(normalizedPrompt)) {
        if (match[3]) {
            const end = (match.index || 0) + match[0].length;
            if (!hasMentionBoundary(normalizedPrompt, end)) continue;
        }
        if (resolveGenerationMention(normalizedPrompt, match, slotInputByToken, nodeInputById, assetInputById, externalInputById)) hasResolved = true;
        else unresolved.add(match[0]);
    }
    return { hasResolved, unresolved: [...unresolved] };
}

function generationSlotEntries(inputs: NodeGenerationInput[]) {
    const counts = { image: 0, drawing: 0, video: 0, audio: 0, text: 0, character: 0 };
    return inputs.flatMap((input) => {
        if (input.nodeId.startsWith("asset:") || input.nodeId.startsWith("external:")) return [];
        const kind = generationSlotKind(input);
        const label = generationLabel(kind, counts[kind]++, input.entityCategory);
        return [{ input, label, token: `@${label}` }];
    });
}

function resolveGenerationMention(
    prompt: string,
    match: RegExpMatchArray,
    slotInputByToken: Map<string, NodeGenerationInput>,
    nodeInputById: Map<string, NodeGenerationInput>,
    assetInputById: Map<string, NodeGenerationInput>,
    externalInputById: Map<string, NodeGenerationInput>,
) {
    if (match[3]) {
        const end = (match.index || 0) + match[0].length;
        return hasMentionBoundary(prompt, end) ? slotInputByToken.get(`@${canonicalizeCanvasMediaSlotKind(match[3])}${match[4]}`) : undefined;
    }
    if (match[1] === "node") return nodeInputById.get(match[2]);
    if (match[1] === "asset") return assetInputById.get(match[2]);
    if (match[1] === "external") return externalInputById.get(match[2]);
    return undefined;
}

function generationImageTableReferences(images: ReferenceImage[], inputs: NodeGenerationInput[]) {
    const inputsByImageId = new Map(inputs.filter((input) => input.image).map((input) => [input.image!.id, input]));
    const counts = { image: 0, drawing: 0 };
    return images.map((image) => {
        const input = inputsByImageId.get(image.id);
        const kind = input?.sourceKind === "drawing" ? "drawing" : "image";
        return { id: image.id, title: input?.title || image.name, label: generationLabel(kind, counts[kind]++) };
    });
}

function videoAudioOnlyNodeIdSet(nodeId: string, nodes: CanvasNodeData[]): Set<string> | undefined {
    const sourceNode = nodes.find((node) => node.id === nodeId);
    const ids = sourceNode?.type === CanvasNodeType.Video ? sourceNode.metadata?.videoAudioOnlyNodeIds : undefined;
    return ids?.length ? new Set(ids) : undefined;
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): NodeGenerationInput[] {
    return buildGenerationInputs(getGenerationResourceNodes(nodeId, nodes, connections), nodes, connections, videoAudioOnlyNodeIdSet(nodeId, nodes));
}

function buildNodeMentionGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): NodeGenerationInput[] {
    return buildGenerationInputs(getMentionResourceNodes(nodeId, nodes, connections), nodes, connections, videoAudioOnlyNodeIdSet(nodeId, nodes));
}

function buildGenerationInputs(
    resourceNodes: CanvasNodeData[],
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    audioOnlyVideoNodeIds?: Set<string>,
): NodeGenerationInput[] {
    return resourceNodes.flatMap((node): NodeGenerationInput[] => {
        const character = readCharacterReference(node);
        if (character) return [{ nodeId: node.id, type: "character" as const, entityCategory: node.metadata?.entityCategory, title: node.title, character }];
        const image = readReferenceImage(node, nodes, connections);
        // sourceKind 只是「标签用绘图N而不是参考图N」的覆盖开关，不是来源全集。
        // 调色节点在下游就是一张普通参考图，按 image 标签即正确。
        if (image) return [{ nodeId: node.id, type: "image" as const, sourceKind: image.source?.kind === "drawing" ? "drawing" : undefined, title: node.title, image }];
        const video = readReferenceVideo(node);
        if (video) {
            if (audioOnlyVideoNodeIds?.has(node.id) && !video.providerAsset) {
                return [{
                    nodeId: node.id,
                    type: "audio" as const,
                    slotKind: "video" as const,
                    title: node.title,
                    audio: {
                        id: node.id,
                        sourceNodeId: node.id,
                        name: `${node.title || "视频"}-音轨`,
                        type: "audio/mpeg",
                        url: video.url,
                        storageKey: video.storageKey,
                        durationMs: video.durationMs,
                        extractFromVideo: video,
                    },
                }];
            }
            return [{ nodeId: node.id, type: "video" as const, title: node.title, previewUrl: canvasNodeVideoPreviewUrl(node), video }];
        }
        const audio = readReferenceAudio(node);
        if (audio) return [{ nodeId: node.id, type: "audio" as const, title: node.title, audio }];
        const text = readNodeTextInput(node);
        if (text) return [{ nodeId: node.id, type: "text" as const, title: node.title, text }];
        return [];
    });
}

function mergeGenerationInputs(...groups: NodeGenerationInput[][]) {
    const seen = new Set<string>();
    return groups.flatMap((group) =>
        group.filter((input) => {
            if (seen.has(input.nodeId)) return false;
            seen.add(input.nodeId);
            return true;
        }),
    );
}

function buildExternalAssetGenerationInputs(sourceNode: CanvasNodeData | undefined, prompt: string): NodeGenerationInput[] {
    const ids = referencedExternalAssetIdsInPrompt(prompt);
    if (!ids.length) return [];
    const persisted = sourceNode?.metadata?.externalAssetReferences;
    return ids.flatMap((id): NodeGenerationInput[] => {
        const snapshot = persisted?.[id] ?? getExternalAssetSnapshot(id);
        if (!snapshot) return [];
        const fileUrl = snapshot.fileUrl?.trim() || "";
        // 非 providerAsset 外部素材必须有真实原文件 URL，绝不静默退回缩略图参与生成。
        if (!snapshot.providerAsset && !fileUrl) return [];
        const nodeId = `external:${id}`;
        const mediaUrl = snapshot.providerAsset ? "" : fileUrl;
        if (snapshot.kind === "video") {
            return [{
                nodeId,
                type: "video",
                title: snapshot.title,
                previewUrl: snapshot.previewUrl,
                video: {
                    id: nodeId,
                    name: snapshot.title,
                    type: snapshot.mimeType || "video/mp4",
                    url: mediaUrl,
                    bytes: snapshot.bytes,
                    width: snapshot.width,
                    height: snapshot.height,
                    durationMs: snapshot.durationMs,
                    ...(snapshot.providerAsset ? { providerAsset: snapshot.providerAsset } : {}),
                },
            }];
        }
        if (snapshot.kind === "audio") {
            return [{
                nodeId,
                type: "audio",
                title: snapshot.title,
                audio: {
                    id: nodeId,
                    name: snapshot.title,
                    type: snapshot.mimeType || "audio/mpeg",
                    url: mediaUrl,
                    bytes: snapshot.bytes,
                    durationMs: snapshot.durationMs,
                    ...(snapshot.providerAsset ? { providerAsset: snapshot.providerAsset } : {}),
                },
            }];
        }
        return [{
            nodeId,
            type: "image",
            title: snapshot.title,
            previewUrl: snapshot.previewUrl,
            image: {
                id: nodeId,
                name: snapshot.title,
                type: snapshot.mimeType || "image/png",
                dataUrl: mediaUrl,
                bytes: snapshot.bytes,
                width: snapshot.width,
                height: snapshot.height,
                ...(snapshot.providerAsset ? { providerAsset: snapshot.providerAsset } : {}),
            },
        }];
    });
}

function buildAssetGenerationInputs(assets: Asset[]): NodeGenerationInput[] {
    return assets.flatMap((asset): NodeGenerationInput[] => {
        const nodeId = `asset:${asset.id}`;
        if (asset.kind === "text") return [{ nodeId, type: "text", title: asset.title, text: asset.data.content }];
        if (asset.kind === "image") return [{ nodeId, type: "image", title: asset.title, image: { id: asset.id, name: asset.title, type: asset.data.mimeType, dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, bytes: asset.data.bytes, width: asset.data.width, height: asset.data.height, ...(asset.arkAssetId ? { arkAssetId: asset.arkAssetId } : {}) } }];
        if (asset.kind === "video") return [{ nodeId, type: "video", title: asset.title, previewUrl: canvasVideoAssetPreviewUrl(asset.data.url, asset.coverUrl), video: { id: asset.id, name: asset.title, type: asset.data.mimeType, url: asset.data.url, storageKey: asset.data.storageKey, bytes: asset.data.bytes, width: asset.data.width, height: asset.data.height, durationMs: asset.data.durationMs } }];
        if (asset.kind === "audio") return [{ nodeId, type: "audio", title: asset.title, audio: { id: asset.id, name: asset.title, type: asset.data.mimeType, url: asset.data.url, storageKey: asset.data.storageKey, bytes: asset.data.bytes, durationMs: asset.data.durationMs } }];
        if (asset.kind === "entity") return [{ nodeId, type: "character", entityCategory: normalizeEntityCategory(asset.category), title: asset.title, character: { nodeId, assetId: asset.id, requestedVersionId: asset.primaryVersionId } }];
        return [];
    });
}

// 图片节点绑定的素材若已录入方舟素材 ID，把 ID 附加到参考图上；是否改用 asset:// 引用
// 由 generation-task 按视频渠道决定，非方舟渠道与本地回退路径不受影响。
function withArkAssetReferenceInputs(inputs: NodeGenerationInput[], nodes: CanvasNodeData[], assets: Asset[]): NodeGenerationInput[] {
    if (!assets.length) return inputs;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const assetById = new Map(assets.map((asset) => [asset.id, asset]));
    return inputs.map((input) => {
        if (input.type !== "image" || !input.image || input.image.arkAssetId) return input;
        const boundAssetId = nodeById.get(input.nodeId)?.metadata?.assetId;
        const arkAssetId = boundAssetId ? assetById.get(boundAssetId)?.arkAssetId : undefined;
        return arkAssetId ? { ...input, image: { ...input.image, arkAssetId } } : input;
    });
}

function getConnectedStoryboardRows(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): NodeGenerationInput[] {
    const targetNodeIds = new Set([nodeId]);
    connections.forEach((connection) => {
        if (connection.fromNodeId === nodeId && nodes.find((node) => node.id === connection.toNodeId)?.type === CanvasNodeType.Config) {
            targetNodeIds.add(connection.toNodeId);
        }
    });
    const seen = new Set<string>();
    return connections.flatMap((connection): NodeGenerationInput[] => {
        if (!targetNodeIds.has(connection.toNodeId) || !connection.fromHandleId?.startsWith("row:")) return [];
        const scriptNode = nodes.find((node) => node.id === connection.fromNodeId && node.type === CanvasNodeType.Script);
        const row = scriptNode?.metadata?.storyboard?.rows.find((item) => `row:${item.id}` === connection.fromHandleId);
        if (!scriptNode || !row) return [];
        const inputId = `${scriptNode.id}:${connection.fromHandleId}`;
        if (seen.has(inputId)) return [];
        seen.add(inputId);
        const characters = (row.characters || []).map((character) => [character.characterName, character.characterDescription].filter(Boolean).join("：")).filter(Boolean).join("、");
        const text = [
            `【分镜 ${row.shotNumber}】`,
            `时长：${row.durationSeconds} 秒`,
            row.plotDescription && `画面描述：${row.plotDescription}`,
            row.dialogue && `台词/旁白：${row.dialogue}`,
            characters && `角色：${characters}`,
            row.shotSize && `景别：${row.shotSize}`,
            row.emotion && `情绪：${row.emotion}`,
            row.lightingAndAtmosphere && `光影氛围：${row.lightingAndAtmosphere}`,
            row.audioEffects && `音效：${row.audioEffects}`,
            row.camera && `镜头设计：${row.camera}`,
            row.motion && `运镜：${row.motion}`,
            row.timeBeats && `时间节拍：${row.timeBeats}`,
            row.imageGenerationPrompt && `图片提示词：${row.imageGenerationPrompt}`,
            row.videoMotionPrompt && `视频提示词：${row.videoMotionPrompt}`,
            row.negativePrompt && `负面要求：${row.negativePrompt}`,
        ].filter(Boolean).join("\n");
        return [{ nodeId: inputId, type: "text", title: `${scriptNode.title} · 镜头 ${row.shotNumber}`, text, alwaysIncludeText: true }];
    });
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    if (node.type === CanvasNodeType.Skill) return readSkillInput(node);
    return node.metadata?.prompt || "";
}

function readCharacterReference(node: CanvasNodeData): CharacterGenerationReference | null {
    const assetId = node.metadata?.workflowKind === "character" ? node.metadata.characterAssetId?.trim() : "";
    return assetId ? { nodeId: node.id, assetId, requestedVersionId: node.metadata?.characterVersionPolicy === "pinned" ? node.metadata.characterVersionId : undefined } : null;
}

function readSkillInput(node: CanvasNodeData) {
    const skill = node.metadata?.skillSnapshot;
    if (!skill) return node.metadata?.content || "";
    return [
        `【技能：${skill.name}】`,
        skill.description ? `用途：${skill.description}` : "",
        `执行模板：\n${skill.template}`,
        skill.outputContract ? `输出约束：\n${skill.outputContract}` : "",
        "请严格执行该技能，只输出结果，不要输出解释性套话。",
    ]
        .filter(Boolean)
        .join("\n\n");
}

function generationLabel(type: NodeGenerationInput["type"] | "drawing", index: number, entityCategory?: EntityCategory) {
    if (type === "character") {
        const prefix = entityCategory === "environment" ? "场景" : entityCategory === "prop" ? "道具" : "角色";
        return `${prefix}${index + 1}`;
    }
    if (type === "drawing") return `绘图${index + 1}`;
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return seedanceReferenceLabel("video", index);
    if (type === "audio") return seedanceReferenceLabel("audio", index);
    return `文本${index + 1}`;
}

function readReferenceImage(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]): ReferenceImage | null {
    if (node.type === CanvasNodeType.Drawing && node.metadata?.drawingId) {
        return {
            id: node.id,
            name: node.title || `绘图-${node.id}`,
            type: "image/png",
            dataUrl: "",
            source: {
                kind: "drawing",
                drawingId: node.metadata.drawingId,
                revision: node.metadata.drawingRevision || 0,
                shapeCount: node.metadata.drawingShapeCount || 0,
            },
        };
    }
    if (node.type === CanvasNodeType.ColorGrade) {
        // 调色节点自己不存图：源图在上游，参数在 metadata。没连线就跳过这条输入，
        // 而不是抛错——画布上放一个还没连线的调色节点是很正常的中间状态。
        // 判据与节点渲染保持一致（都要求上游是带 content 的图片），
        // 否则会出现「预览里看到了、生成时却没用上」这类不报错的偏差。
        const source = getContextResourceNodes(node.id, nodes, connections).find((item) => getNodeResourceKind(item) === "image" && (item.metadata?.content || item.metadata?.storageKey));
        const url = source?.metadata?.content || "";
        const storageKey = source?.metadata?.storageKey;
        if (!source || (!url && !storageKey)) return null;

        const grade = node.metadata?.colorGrade;
        // 未调色时直接透传源图，省掉一次渲染与上传（也就不占文件容量）。
        if (!grade || isNeutralColorGrade(grade)) {
            const passthrough = nodeReferenceImage(source);
            return passthrough ? { ...passthrough, id: node.id, name: node.title || `调色-${node.id}` } : null;
        }
        return {
            id: node.id,
            name: node.title || `调色-${node.id}`,
            type: "image/png",
            dataUrl: "",
            source: { kind: "colorgrade", url, ...(storageKey ? { storageKey } : {}), grade },
        };
    }
    return nodeReferenceImage(node);
}

function ensureMediaFileExtension(rawName: string, fallbackExtension: string, knownExtensions: RegExp) {
    const trimmed = rawName.trim();
    if (!trimmed) return `media${fallbackExtension}`;
    return knownExtensions.test(trimmed) ? trimmed : `${trimmed}${fallbackExtension}`;
}

function readReferenceVideo(node: CanvasNodeData): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || (!node.metadata?.content && !node.metadata?.storageKey && !node.metadata?.providerAsset)) return null;
    return {
        id: node.id,
        name: node.metadata.providerAsset
            ? (node.title || ensureMediaFileExtension(node.id, ".mp4", /\.(mp4|mov|webm|m4v|mkv|avi)$/i))
            : ensureMediaFileExtension(node.title || node.id, ".mp4", /\.(mp4|mov|webm|m4v|mkv|avi)$/i),
        type: node.metadata.mimeType || "video/mp4",
        url: node.metadata.content || "",
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        width: node.metadata.naturalWidth,
        height: node.metadata.naturalHeight,
        durationMs: node.metadata.durationMs,
        ...(node.metadata.providerAsset ? { providerAsset: node.metadata.providerAsset } : {}),
    };
}

function readReferenceAudio(node: CanvasNodeData): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || (!node.metadata?.content && !node.metadata?.storageKey && !node.metadata?.providerAsset)) return null;
    return {
        id: node.id,
        name: node.metadata.providerAsset
            ? (node.title || ensureMediaFileExtension(node.id, ".mp3", /\.(mp3|wav|m4a|ogg|flac|aac|opus|webm)$/i))
            : ensureMediaFileExtension(node.title || node.id, ".mp3", /\.(mp3|wav|m4a|ogg|flac|aac|opus|webm)$/i),
        type: node.metadata.mimeType || "audio/mpeg",
        url: node.metadata.content || "",
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        durationMs: node.metadata.durationMs,
        ...(node.metadata.providerAsset ? { providerAsset: node.metadata.providerAsset } : {}),
    };
}
