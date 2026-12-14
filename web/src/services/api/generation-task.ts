import { createClientId } from "@/lib/client-id";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { getMediaBlob } from "@/services/file-storage";
import { resolveReferenceMediaDuration } from "@/lib/reference-media-metadata";
import { getImageBlob } from "@/services/image-storage";
import { ownedResourceStorageKey, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { createGenerationTask, findGenerationTaskByOperation, waitForGenerationTask, type GenerationTask, type GenerationTaskOutput, type CreateTaskInput } from "@/services/api/task-center";
import { submitGenerationCommand } from "./generation-submission";
import { modelCapabilityConfigFor, resolveVideoScenePreset } from "@/lib/model-capabilities";
import { isArkPlanBaseUrl } from "@/lib/seedance-video";
import { seedreamFamily } from "@/lib/seedream-image";
import { composeMidjourneyPrompt, isMidjourneyImageModel } from "@/lib/midjourney-image";
import { declaredOrOmniVideoCapability, isBeefTVModelRoute, resolveVideoOperation } from "@/lib/model-selection";
import type { PluginInstallation } from "@/lib/plugins/plugin-types";
import { evaluateProviderExternalAssetCompatibility, parseExternalAssetScheme } from "@/lib/provider-external-assets";
import { modelOptionName, resolveModelChannel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { usePluginStore } from "@/stores/use-plugin-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { buildBackendToolRequests, type ResponseFunctionTool, type ResponseInputMessage, type ToolChoice, type ToolResponseResult } from "@/services/api/image";
import { assertAgentExchangeBudget } from "@/lib/canvas/agent-context-budget";
import { ApiError } from "@/services/api/request";
import { isReferenceHTTPSLink, uploadReferenceLinks, type ResolveReferenceLinks, type ReferenceLinkRequest } from "./reference-link-replacement";

export type BackendGenerationMode = "text" | "image" | "video" | "audio";

export type BackendGenerationResult = {
    mode?: BackendGenerationMode;
    images?: Array<{ dataUrl: string; url?: string; storageKey?: string; width?: number; height?: number; bytes?: number; mimeType?: string }>;
    video?: { dataUrl?: string; url?: string; storageKey?: string; resourceId?: string; previewUrl?: string; width?: number; height?: number; durationMs?: number; bytes?: number; mimeType?: string; lastFrame?: { dataUrl: string; url?: string; storageKey?: string; width?: number; height?: number; bytes?: number; mimeType?: string } };
    audio?: { dataUrl: string; url?: string; storageKey?: string; durationMs?: number; bytes?: number; mimeType?: string; format?: string; stem_type?: string; description?: string; duration?: number; sample_rate?: number; channels?: number };
    audios?: Array<{ dataUrl: string; url?: string; storageKey?: string; durationMs?: number; bytes?: number; mimeType?: string; format?: string; stem_type?: string; description?: string; duration?: number; sample_rate?: number; channels?: number }>;
    text?: string;
    toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string }; thoughtSignature?: string }>;
    reasoning?: string;
    metadata?: {
        subtitles?: {
            format?: string;
            origin_text?: string;
            originText?: string;
            translated_text?: string;
            translatedText?: string;
            target_lang?: string;
            targetLang?: string;
        };
    };
};

type BackendGenerationTaskOptions = {
    projectId?: string;
    mode: BackendGenerationMode;
    prompt: string;
    config: AiConfig;
    referenceImages?: ReferenceImage[];
    referenceVideos?: ReferenceVideo[];
    referenceAudios?: ReferenceAudio[];
    textHistory?: Array<{ role: "user" | "assistant" | "system"; content: string }>;
    mask?: ReferenceImage;
    signal?: AbortSignal;
    metadata?: Record<string, unknown>;
    onTaskUpdate?: (task: GenerationTask) => void;
    onTextDelta?: (text: string) => void;
    useTextEvents?: boolean;
    timeoutMs?: number;
    resolveReferenceLinks?: ResolveReferenceLinks;
    streamText?: boolean;
    enableThinking?: boolean;
    clientOperationId?: string;
    retryOf?: string;
    retryContextsByBatchIndex?: Array<{ retryOf: string; attemptGroupId: string; clientOperationId: string }>;
    attemptGroupId?: string;
};

export type GenerationTaskDependencies = {
    createTask: typeof createGenerationTask;
    waitTask: typeof waitForGenerationTask;
    createId: () => string;
    findTask?: typeof findGenerationTaskByOperation;
};

const defaultDependencies: GenerationTaskDependencies = {
    createTask: createGenerationTask,
    waitTask: waitForGenerationTask,
    createId: () => createClientId(),
    findTask: findGenerationTaskByOperation,
};

type PreparedGenerationReferences = {
    referenceImages: Awaited<ReturnType<typeof prepareBackendImageReference>>[];
    referenceVideos: Awaited<ReturnType<typeof prepareBackendMediaReference>>[];
    referenceAudios: Awaited<ReturnType<typeof prepareBackendMediaReference>>[];
    mask?: Awaited<ReturnType<typeof prepareBackendImageReference>>;
};

// 生成、取消和任务记录必须共用后端任务生命周期，页面层不能再直连供应商。
export async function runBackendGenerationTask(
    {
        projectId,
        mode,
        prompt,
        config,
        referenceImages = [],
        referenceVideos = [],
        referenceAudios = [],
        textHistory = [],
        mask,
        signal,
        metadata,
        onTaskUpdate,
        onTextDelta,
        useTextEvents,
        timeoutMs,
        streamText,
        enableThinking,
        clientOperationId,
        retryOf,
        attemptGroupId,
        resolveReferenceLinks,
    }: BackendGenerationTaskOptions,
    dependencies: GenerationTaskDependencies = defaultDependencies,
) {
    throwIfAborted(signal);
    assertBackendRuntimeConfigured(config);
    const prepared = await prepareGenerationReferences({ config, mode, referenceImages, referenceVideos, referenceAudios, mask });
    throwIfAborted(signal);
    return createAndWaitGenerationTask(
        { projectId, mode, prompt, config, referenceImages, referenceVideos, referenceAudios, textHistory, signal, metadata, onTaskUpdate, onTextDelta, useTextEvents, timeoutMs, streamText, enableThinking, clientOperationId, retryOf, attemptGroupId, resolveReferenceLinks },
        prepared,
        dependencies,
    );
}

// 分镜等后台生产流程只需要可靠提交任务；任务状态与产物由项目工作区轮询和
// 后端自动回填负责，不能让页面 mutation 一直等待供应商完成。
export async function submitBackendGenerationTask(options: BackendGenerationTaskOptions, dependencies: GenerationTaskDependencies = defaultDependencies): Promise<GenerationTask> {
    throwIfAborted(options.signal);
    assertBackendRuntimeConfigured(options.config);
    const prepared = await prepareGenerationReferences(options);
    throwIfAborted(options.signal);
    return createBackendGenerationTask(options, prepared, dependencies);
}

type BackendToolGenerationOptions = {
    prompt: string;
    config: AiConfig;
    messages: ResponseInputMessage[];
    tools: ResponseFunctionTool[];
    toolChoice: ToolChoice;
    signal?: AbortSignal;
    onDelta?: (text: string) => void;
    onTaskCreated?: (task: GenerationTask) => void;
    metadata?: { source: string; nodeId?: string; runId?: string; stage?: string };
};

// 准备和执行复用完全相同的任务协议，准备阶段不提交模型任务。
export function prepareBackendToolGenerationTask(options: BackendToolGenerationOptions): CreateTaskInput {
    throwIfAborted(options.signal);
    assertAgentExchangeBudget(options.messages, options.tools, options.config.systemPrompt || "");
    const imageKeys = new Set<string>();
    for (const message of options.messages) {
        if ("type" in message || message.role === "tool" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type !== "image_url") continue;
            const key = part.image_url.url;
            if (!resourceIdFromStorageKey(key)) throw new Error("看图素材尚未保存为资源，请让助手重新读取图片后继续。");
            imageKeys.add(key);
        }
    }
    const requestConfig = resolveModelRequestConfig(options.config, options.config.model);
    if (!requestConfig.channelId && !requestConfig.interfaceType) throw new Error("当前模型还没选接口格式，请在模型设置里选择");
    const task: CreateTaskInput = {
        type: "canvas_text",
        operation: "text",
        prompt: options.prompt,
        model: options.config.model,
        input: {
            mode: "text",
            prompt: options.prompt,
            config: backendProviderConfig(options.config),
            agentRequests: buildBackendToolRequests(options.messages, options.tools, options.toolChoice, options.config),
            textOptions: { stream: modelCapabilityConfigFor(options.config, requestConfig.model).text?.streaming !== false },
            referenceImages: [...imageKeys].map((storageKey) => ({ storageKey })),
            metadata: options.metadata || { source: "canvas-online-agent" },
        },
    };
    if (new Blob([JSON.stringify(task)]).size > 15 * 1024 * 1024) {
        throw new Error("本次图片或对话内容过多，请减少参考图片，或新建会话后继续。已有作品会保留。");
    }
    return task;
}

export async function runBackendToolGenerationTask(options: BackendToolGenerationOptions): Promise<ToolResponseResult> {
    const task = await createGenerationTask(prepareBackendToolGenerationTask(options), { signal: options.signal });
    options.onTaskCreated?.(task);
    const completed = await waitForGenerationTask(task.id, { signal: options.signal, initialTask: task, onTextDelta: options.onDelta });
    const result = parseBackendGenerationResult(completed);
    return {
        content: result.text || "",
        toolCalls: result.toolCalls || [],
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
    };
}

export async function runBackendGenerationTaskBatch(options: BackendGenerationTaskOptions & { count: number }, dependencies: GenerationTaskDependencies = defaultDependencies) {
    const count = Math.max(1, Math.min(15, Math.floor(Number(options.count)) || 1));
    throwIfAborted(options.signal);
    if (options.retryContextsByBatchIndex && options.retryContextsByBatchIndex.length !== count) throw new Error("生成重试批次任务数量不匹配");
    const prepared = await prepareGenerationReferences(options);
    throwIfAborted(options.signal);
    return Promise.allSettled(
        Array.from({ length: count }, (_, batchIndex) =>
            createAndWaitGenerationTask(
                {
                    ...options,
                    metadata: { ...options.metadata, batchIndex, batchCount: count },
                },
                prepared,
                dependencies,
            ),
        ),
    );
}

function generationOperation(options: BackendGenerationTaskOptions) {
    if (options.mode !== "video") {
        const explicitAudioOp = typeof options.metadata?.audioOperation === "string" ? options.metadata.audioOperation.trim() : "";
        return options.mode === "audio" && explicitAudioOp ? explicitAudioOp : options.mode;
    }
    const explicitVideoOp = typeof options.metadata?.videoOperation === "string" ? options.metadata.videoOperation.trim() : "";
    if (explicitVideoOp) return explicitVideoOp;
    const hasExplicitFrame = Boolean(
        options.metadata?.videoStartFrameNodeId ||
            options.metadata?.videoEndFrameNodeId ||
            options.metadata?.videoMiddleFrameNodeId,
    );
    return resolveVideoOperation(
        {
            textCount: 0,
            imageCount: options.referenceImages?.length ?? 0,
            videoCount: options.referenceVideos?.length ?? 0,
            audioCount: options.referenceAudios?.length ?? 0,
            characterCount: 0,
        },
        options.metadata?.videoEditOperation as string | undefined,
        declaredOrOmniVideoCapability(options.config, options.config.model),
        { hasExplicitFrame },
    );
}

export function isGenerationTaskCancelled(error: unknown, signal?: AbortSignal) {
    return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function assertBackendRuntimeConfigured(config: AiConfig) {
    const requestConfig = resolveModelRequestConfig(config, config.model);
    if (!requestConfig.channelId && !requestConfig.interfaceType && !requestConfig.credentialRef && requestConfig.mediaProtocolVersion !== "managed-media-v1") {
        throw new Error("当前模型还没选接口格式，请在模型设置里选择");
    }
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

async function prepareGenerationReferences({
    config,
    mode,
    referenceImages = [],
    referenceVideos = [],
    referenceAudios = [],
    mask,
}: Pick<BackendGenerationTaskOptions, "config" | "mode" | "referenceImages" | "referenceVideos" | "referenceAudios" | "mask">): Promise<PreparedGenerationReferences> {
    const requestConfig = resolveModelRequestConfig(config, config.model);
    const externalTarget = {
        interfaceType: requestConfig.interfaceType,
        model: requestConfig.model,
        isManagedBeefTV: Boolean(requestConfig.credentialRef) || isBeefTVModelRoute(config.model, config),
    };
    const installations = usePluginStore.getState().installations;
    // asset:// 仅视频生成可用；Agent Plan Seedream 与 Seedance 共用 /api/plan/v3，不能按 BaseURL 误判。
    const preferArkAssetUrl = mode === "video" && usesArkVideoAssetReference(config);
    const preparedImages = await Promise.all(referenceImages.map((image) => prepareBackendImageReference(image, preferArkAssetUrl, externalTarget, installations)));
    const preparedVideos = await Promise.all(referenceVideos.map((video) => prepareBackendMediaReference(video, externalTarget, installations)));
    const preparedAudios = await Promise.all(referenceAudios.map((audio) => prepareBackendMediaReference(audio, externalTarget, installations)));
    const preparedMask = mask ? await prepareBackendImageReference(mask, false, externalTarget, installations) : undefined;
    return { referenceImages: preparedImages, referenceVideos: preparedVideos, referenceAudios: preparedAudios, mask: preparedMask };
}

// 与后端 isArkPrivateAssetVideoConfig 对齐：方舟视频渠道允许参考图直接 asset:// 引用，
// 跳过可信素材上传同步（适合已录入方舟素材 ID 的素材，例如被授权的真人像素材）。
function usesArkVideoAssetReference(config: AiConfig) {
    const interfaceType = resolveModelRequestConfig(config, config.model).interfaceType;
    if (interfaceType === "volcengine-ark-video" || interfaceType === "volcengine-ark-agent-plan-video") return true;
    if (interfaceType === "volcengine-ark-image" || interfaceType === "volcengine-ark-agent-plan-image") return false;
    return isArkPlanBaseUrl(config.baseUrl || "");
}

async function createAndWaitGenerationTask(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences, dependencies: GenerationTaskDependencies) {
    const task = await createBackendGenerationTask(options, prepared, dependencies);
    const { signal, onTaskUpdate, onTextDelta, useTextEvents, timeoutMs } = options;
    const completed = await dependencies.waitTask(task.id, {
        signal,
        initialTask: task,
        onTaskUpdate,
        onTextDelta,
        ...(useTextEvents !== undefined ? { useTextEvents } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return parseBackendGenerationResult(completed);
}

async function createBackendGenerationTask(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences, dependencies: GenerationTaskDependencies) {
    const operationId = options.clientOperationId || dependencies.createId();
    options = { ...options, clientOperationId: operationId };
    const submit = () => {
        throwIfAborted(options.signal);
        return submitGenerationCommand(backendGenerationTaskInput(options, prepared), operationId,
            (input) => dependencies.createTask(input, { signal: options.signal }),
            dependencies.findTask && options.projectId ? () => dependencies.findTask!(operationId, options.projectId!, options.signal) : undefined,
            () => !options.signal?.aborted);
    };
    let task: GenerationTask;
    try {
        task = await submit();
    } catch (error) {
        // Only this admission error guarantees that no task/upstream submission exists.
        if (!(error instanceof ApiError) || error.reason !== "reference_media_requires_url") throw error;
        const groups = ["referenceImages", "referenceVideos", "referenceAudios"] as const;
        const labels = ["参考图片", "参考视频", "参考音频"];
        const references: ReferenceLinkRequest[] = [];
        const transport = resolveModelRequestConfig(options.config, options.config.model).referenceMediaTransport;
        const required = error.details?.requiredReferences;
        const maxUploadBytes = error.details?.maxUploadBytes;
        const addReference = (kind: "image" | "video" | "audio", index: number, media: ReferenceImage | ReferenceVideo | ReferenceAudio, key: string, label: string, mask = false) => {
            const requirement = Array.isArray(required) ? required.find((item) => item?.kind === kind && item.index === index && Boolean(item.mask) === mask) : undefined;
            if (Array.isArray(required) && !requirement) return;
            if (parseExternalAssetScheme(media.url)) return;
            if (!media.storageKey && isReferenceHTTPSLink(media.url || "")) return;
            const oversize = typeof maxUploadBytes === "number" && typeof requirement?.bytes === "number"
                ? { bytes: requirement.bytes, maxBytes: maxUploadBytes } : undefined;
            references.push({ key, label, name: media.name, resourceID: resourceIdFromStorageKey(media.storageKey) || undefined, upload: !oversize && transport?.[kind] !== "link", oversize });
        };
        groups.forEach((group, kind) => prepared[group].forEach((media, index) =>
            addReference((["image", "video", "audio"] as const)[kind], index, media, `${group}:${index}`, `${labels[kind]} ${index + 1}`)));
        if (prepared.mask) addReference("image", 0, prepared.mask, "mask:0", "遮罩", true);
        if (!references.length) throw error;
        const nodeId = options.metadata?.nodeId;
        const target = options.projectId && typeof nodeId === "string" && nodeId ? { projectId: options.projectId, nodeId } : undefined;
        const links = options.resolveReferenceLinks
            ? await options.resolveReferenceLinks(references, options.signal, target)
            : await uploadReferenceLinks(references, options.signal, target);
        throwIfAborted(options.signal);
        if (!links && references.some((ref) => ref.oversize)) throw new DOMException("已取消本次生成", "AbortError");
        if (!links || references.some((reference) => !links[reference.key])) throw error;
        for (const reference of references) {
            if (!isReferenceHTTPSLink(links[reference.key] || "")) throw new Error(`${reference.label}需要有效的 HTTPS 链接`);
        }
        const confirmed = new Map(references.map(({ key }) => [key, links[key].trim()]));
        const replace = <T extends { id?: string; name?: string; url?: string }>(items: T[], group: string): T[] =>
            items.map((media, index) => {
                const url = confirmed.get(`${group}:${index}`);
                // The dialog requests an online address for the same reference asset.
                return url ? { ...media, storageKey: undefined, dataUrl: "", url } : media;
            });
        prepared.referenceImages = replace(prepared.referenceImages, "referenceImages");
        prepared.referenceVideos = replace(prepared.referenceVideos, "referenceVideos");
        prepared.referenceAudios = replace(prepared.referenceAudios, "referenceAudios");
        if (prepared.mask) prepared.mask = replace([prepared.mask], "mask")[0];
        task = await submit();
    }
    options.onTaskUpdate?.(task);
    return task;
}

export async function prepareBackendGenerationTask(options: BackendGenerationTaskOptions): Promise<CreateTaskInput> {
    throwIfAborted(options.signal);
    assertBackendRuntimeConfigured(options.config);
    const prepared = await prepareGenerationReferences(options);
    throwIfAborted(options.signal);
    return backendGenerationTaskInput(options, prepared);
}

function backendGenerationTaskInput(options: BackendGenerationTaskOptions, prepared: PreparedGenerationReferences): CreateTaskInput {
    const { projectId, mode, prompt, config, metadata } = options;
    const taskOperation = generationOperation(options);
    const effectivePrompt = mode === "image" && isMidjourneyImageModel(config.model)
        ? composeMidjourneyPrompt(prompt, config)
        : prompt;
    const providerConfig = backendProviderConfig(config);
    return {
        ...(projectId ? { projectId } : {}),
        type: `canvas_${mode}`,
        operation: taskOperation,
        prompt,
        model: config.model,
        input: {
            mode,
            prompt: effectivePrompt,
            config: mode === "video" ? { ...providerConfig, count: "1" } : providerConfig,
            textHistory: options.textHistory,
            ...(mode === "text" ? { textOptions: { stream: options.streamText !== false, thinking: options.enableThinking === true } } : {}),
            referenceImages: prepared.referenceImages,
            referenceVideos: prepared.referenceVideos,
            referenceAudios: prepared.referenceAudios,
            mask: prepared.mask,
            metadata: generationMetadata(config, {
                ...metadata,
                ...(options.clientOperationId ? { clientOperationId: options.clientOperationId } : {}),
                ...(options.retryOf ? { retryOf: options.retryOf } : {}),
                ...(options.attemptGroupId ? { attemptGroupId: options.attemptGroupId } : {}),
            }),
        },
    };
}

function generationMetadata(config: AiConfig, metadata?: Record<string, unknown>) {
    const channel = resolveModelChannel(config, config.model);
    const model = modelOptionName(config.model);
    const modelProfile = channel.modelProfiles?.find((item) => item.model === model);
    const protocol = modelProfile?.protocol || channel.interfaceType;
    const defaults = modelProfile?.defaultOptions;
    if (!protocol || !defaults || !Object.keys(defaults).length) return metadata;
    const existing = metadata?.providerOptions && typeof metadata.providerOptions === "object" && !Array.isArray(metadata.providerOptions) ? (metadata.providerOptions as Record<string, unknown>) : {};
    const namespace = existing[protocol] && typeof existing[protocol] === "object" && !Array.isArray(existing[protocol]) ? (existing[protocol] as Record<string, unknown>) : {};
    return { ...metadata, providerOptions: { ...existing, [protocol]: { ...defaults, ...namespace } } };
}

async function fetchReferenceBlob(url: string, label: string) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`${label}无法读取（HTTP ${response.status}），请重新上传后再生成`);
    }
    return response.blob();
}

async function prepareBackendMediaReference(
    media: ReferenceVideo | ReferenceAudio,
    externalTarget: { interfaceType?: string; model?: string; isManagedBeefTV?: boolean },
    installations: ReadonlyArray<PluginInstallation>,
) {
    const initialUrl = media.url || "";
    const initialOwnedStorageKey = ownedResourceStorageKey(media.storageKey, initialUrl);
    if (media.providerAsset && !resourceIdFromStorageKey(initialOwnedStorageKey)) {
        const compat = evaluateProviderExternalAssetCompatibility(media.providerAsset, externalTarget, installations, media.name);
        if (!compat.ok) throw new Error(compat.message);
        return backendMediaReference(media, { url: compat.uri, storageKey: undefined, providerAsset: media.providerAsset });
    }
    media = await resolveReferenceMediaDuration(media);
    if (isBrowserWorkspace()) return backendMediaReference(media, { storageKey: media.storageKey, url: media.url });
    if (resourceIdFromStorageKey(media.storageKey)) return backendMediaReference(media, { storageKey: media.storageKey });
    const url = media.url || "";
    const ownedStorageKey = ownedResourceStorageKey(media.storageKey, url);
    if (resourceIdFromStorageKey(ownedStorageKey)) return backendMediaReference(media, { storageKey: ownedStorageKey });
    if (/^https?:\/\//i.test(url)) return backendMediaReference(media, { url });
    let blob: Blob | null = null;
    if (media.storageKey) blob = await getMediaBlob(media.storageKey);
    if (!blob && (url.startsWith("blob:") || url.startsWith("data:"))) blob = await fetchReferenceBlob(url, "参考媒体");
    if (!blob) throw new Error("参考媒体尚未保存，请重新上传后再生成");
    try {
        const kind: "video" | "audio" | "file" = blob.type.startsWith("video/") ? "video" : blob.type.startsWith("audio/") ? "audio" : "file";
        const resource = await uploadResourceFile(blob, kind, { fileName: media.name, width: "width" in media ? media.width : undefined, height: "height" in media ? media.height : undefined, durationMs: media.durationMs });
        return backendMediaReference(media, { storageKey: resourceStorageKey(resource.id), type: resource.mimeType || media.type || blob.type });
    } catch (error) {
        throw new Error(error instanceof Error ? `参考媒体上传失败：${error.message}` : "参考媒体上传失败");
    }
}

async function prepareBackendImageReference(
    image: ReferenceImage,
    preferArkAssetUrl = false,
    externalTarget?: { interfaceType?: string; model?: string; isManagedBeefTV?: boolean },
    installations: ReadonlyArray<PluginInstallation> = [],
) {
    if (isBrowserWorkspace()) return { ...image };
    const sourceUrl = image.url || image.dataUrl;
    const ownedStorageKey = ownedResourceStorageKey(image.storageKey, sourceUrl);
    if (image.providerAsset && !resourceIdFromStorageKey(ownedStorageKey)) {
        const compat = evaluateProviderExternalAssetCompatibility(image.providerAsset, externalTarget || {}, installations, image.name);
        if (!compat.ok) throw new Error(compat.message);
        return backendImageReference(image, { url: compat.uri, storageKey: undefined, providerAsset: image.providerAsset });
    }
    if (preferArkAssetUrl && image.arkAssetId) return backendImageReference(image, { url: `asset://${image.arkAssetId}` });
    if (resourceIdFromStorageKey(ownedStorageKey)) return backendImageReference(image, { storageKey: ownedStorageKey });
    if (/^https?:\/\//i.test(sourceUrl)) return backendImageReference(image, { url: sourceUrl });
    const blob = image.storageKey ? await getImageBlob(image.storageKey) : sourceUrl ? await fetchReferenceBlob(sourceUrl, "参考图片") : null;
    if (!blob) throw new Error("参考图片尚未保存，请重新上传后再生成");
    try {
        const resource = await uploadResourceFile(blob, "image", { fileName: image.name });
        return backendImageReference(image, { storageKey: resourceStorageKey(resource.id), type: resource.mimeType || image.type || blob.type });
    } catch (error) {
        throw new Error(error instanceof Error ? `参考图片上传失败：${error.message}` : "参考图片上传失败");
    }
}

// 任务输入只允许后端协议字段，避免把 previewUrl 等页面态 Data URL 带入强校验写路径。
function backendImageReference(image: ReferenceImage, override: Partial<ReferenceImage>): ReferenceImage {
    return {
        id: image.id,
        name: image.name,
        type: override.type || image.type,
        dataUrl: "",
        url: override.url,
        storageKey: override.storageKey,
        ...(image.bytes ? { bytes: image.bytes } : {}),
        ...(image.width ? { width: image.width } : {}),
        ...(image.height ? { height: image.height } : {}),
        ...(override.providerAsset ? { providerAsset: override.providerAsset } : {}),
    };
}

function backendMediaReference<T extends ReferenceVideo | ReferenceAudio>(media: T, override: Partial<T>): T {
    return {
        id: media.id,
        name: media.name,
        type: override.type || media.type,
        url: override.url || "",
        storageKey: override.storageKey,
        ...("bytes" in media && media.bytes ? { bytes: media.bytes } : {}),
        ...("width" in media && media.width ? { width: media.width } : {}),
        ...("height" in media && media.height ? { height: media.height } : {}),
        ...(media.durationMs ? { durationMs: media.durationMs } : {}),
        ...(override.providerAsset ? { providerAsset: override.providerAsset } : {}),
    } as T;
}

export function backendProviderConfig(config: AiConfig) {
    const requestConfig = resolveModelRequestConfig(config, config.model);
    const seedream = Boolean(seedreamFamily(requestConfig.model || config.model));
    const rawScenePreset = typeof config.videoScenePreset === "string" ? config.videoScenePreset.trim().toLowerCase() : "";
    const resolvedScenePreset = rawScenePreset && rawScenePreset !== "none" && Array.isArray(config.channels) && config.channels.length > 0
        ? resolveVideoScenePreset(modelCapabilityConfigFor(config, config.model).video, rawScenePreset)
        : "none";
    const generationOptions = {
        size: config.size,
        quality: omittedImageQuality(config.quality, requestConfig),
        transparentBackground: config.transparentBackground,
        outputFormat: seedream ? undefined : config.outputFormat,
        imageControls: config.imageControls,
        seedreamMode: config.seedreamMode,
        seedreamMaxImages: config.seedreamMaxImages,
        seedreamOutputFormat: seedream ? config.seedreamOutputFormat : undefined,
        seedreamOptimize: config.seedreamOptimize,
        seedreamWatermark: seedream ? (config.seedreamWatermark === "true" ? "true" : "false") : undefined,
        count: config.count,
        videoSeconds: config.videoSeconds,
        vquality: config.videoDraft === "true" ? "480p" : config.vquality,
        videoGenerateAudio: config.videoGenerateAudio == null ? undefined : String(config.videoGenerateAudio),
        videoWatermark: config.videoWatermark == null ? undefined : String(config.videoWatermark),
        videoDraft: config.videoDraft == null ? undefined : String(config.videoDraft),
        videoReturnLastFrame: config.videoReturnLastFrame == null ? undefined : String(config.videoReturnLastFrame),
        videoWebSearch: config.videoWebSearch == null ? undefined : String(config.videoWebSearch),
        videoScenePreset: resolvedScenePreset !== "none" ? resolvedScenePreset : undefined,
        videoArkPrivateAssetUpload: config.videoArkPrivateAssetUpload == null ? undefined : String(config.videoArkPrivateAssetUpload),
        audioVoice: config.audioVoice,
        audioEmotion: config.audioEmotion,
        audioFormat: config.audioFormat,
        audioSampleRate: config.audioSampleRate,
        audioSpeed: config.audioSpeed,
        audioPitch: config.audioPitch,
        audioVolume: config.audioVolume,
        audioInstructions: config.audioInstructions,
        audioRefText: config.audioRefText,
        audioLanguage: config.audioLanguage,
        systemPrompt: config.systemPrompt,
    };
    const modelProfile = resolveModelChannel(config, config.model).modelProfiles?.find((item) => item.model === requestConfig.model);
    const hasDeclaredCapability = Boolean(modelProfile?.capabilityConfig || modelProfile?.imageCapabilitiesVersion || modelProfile?.videoCapabilitiesVersion);
    return {
        // Browser receipts resolve credentials from their local channel on
        // refresh; user channels have no backend-managed channelId.
        channelId: isBrowserWorkspace() ? resolveModelChannel(config, config.model).id : requestConfig.channelId,
        apiFormat: requestConfig.apiFormat,
        interfaceType: requestConfig.interfaceType,
        mediaProtocolVersion: requestConfig.mediaProtocolVersion,
        baseUrl: requestConfig.baseUrl,
        referenceAssetOrigin: requestConfig.referenceAssetOrigin,
        referenceMediaTransport: requestConfig.referenceMediaTransport,
        apiKey: requestConfig.credentialRef ? "" : requestConfig.apiKey,
        secretKey: requestConfig.credentialRef ? "" : requestConfig.secretKey,
        headers: requestConfig.headers,
        credentialRef: requestConfig.credentialRef,
        model: requestConfig.model,
        ...generationOptions,
        capabilityConfig: hasDeclaredCapability ? modelCapabilityConfigFor(config, config.model) : undefined,
        imageCapabilitiesVersion: modelProfile?.imageCapabilitiesVersion,
        videoCapabilitiesVersion: modelProfile?.videoCapabilitiesVersion,
        systemPrompt: config.systemPrompt,
    };
}

function omittedImageQuality(value: string | undefined, request: { model: string; interfaceType?: string }) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (request.interfaceType === "openai-image" && request.model.trim().toLowerCase() === "gpt-image-2" && ["", "auto", "any"].includes(normalized)) return "low";
    return normalized === "auto" || normalized === "any" ? undefined : value;
}

function hasResourceBackedTaskOutputs(outputs?: GenerationTaskOutput[]) {
    return Boolean(outputs?.some((output) => Boolean(output.resourceId?.trim())));
}

function mergeTaskOutputResources(result: BackendGenerationResult, outputs?: GenerationTaskOutput[]): BackendGenerationResult {
    if (!hasResourceBackedTaskOutputs(outputs)) return result;
    let images = result.images ? [...result.images] : undefined;
    let video = result.video;
    let audio = result.audio;
    let audios = result.audios ? [...result.audios] : undefined;
    const hasVideoOutput = Boolean(video) || (outputs || []).some((o) => o.mediaType === "video");
    const audioOutputCount = (outputs || []).filter((o) => o.mediaType === "audio").length;
    const isMultiAudio = Boolean(audios) || (!hasVideoOutput && audioOutputCount > 1);
    for (const output of outputs || []) {
        const resourceId = output.resourceId?.trim();
        if (!resourceId) continue;
        const storageKey = resourceStorageKey(resourceId);
        const index = output.outputIndex ?? 0;
        if (output.mediaType === "image" && index >= 0) {
            images ??= [];
            const existing = images[index];
            images[index] = {
                ...existing,
                dataUrl: existing?.dataUrl || "",
                storageKey: resourceIdFromStorageKey(existing?.storageKey) ? existing!.storageKey : storageKey,
            };
        } else if (output.mediaType === "video" && index === 0) {
            video = {
                ...video,
                dataUrl: video?.dataUrl || "",
                storageKey: resourceIdFromStorageKey(video?.storageKey) ? video?.storageKey : storageKey,
            };
        } else if (output.mediaType === "audio") {
            if (isMultiAudio && index >= 0) {
                audios ??= [];
                const existing = audios[index];
                audios[index] = {
                    ...existing,
                    dataUrl: existing?.dataUrl || "",
                    storageKey: resourceIdFromStorageKey(existing?.storageKey) ? existing!.storageKey : storageKey,
                };
            }
            if (index === 0 || (hasVideoOutput && index === 1)) {
                audio = {
                    ...audio,
                    dataUrl: audio?.dataUrl || "",
                    storageKey: resourceIdFromStorageKey(audio?.storageKey) ? audio?.storageKey : storageKey,
                };
            }
        }
    }
    return {
        ...result,
        ...(images ? { images } : {}),
        ...(video ? { video } : {}),
        ...(audio ? { audio } : {}),
        ...(audios ? { audios } : {}),
    };
}

export function parseBackendGenerationResult(task: GenerationTask): BackendGenerationResult {
    const raw = task.resultJson?.trim();
    if (!raw) {
        if (!hasResourceBackedTaskOutputs(task.outputs)) throw new Error("后端任务没有返回结果");
        return mergeTaskOutputResources({}, task.outputs);
    }
    const result = JSON.parse(raw) as BackendGenerationResult;
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("后端任务结果格式错误");
    return mergeTaskOutputResources(result, task.outputs);
}
