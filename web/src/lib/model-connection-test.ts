import { currentModelConnectionReceipt, type ModelConnectionReceipt } from "@/stores/use-model-connection-tests";
import { isModelHidden, withToggledHiddenModel } from "@/lib/user-model-preferences";
import { runBackendGenerationTask, type BackendGenerationResult } from "@/services/api/generation-task";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import { channelHasGenerationCredential, defaultConfig, encodeChannelModel, isBuiltinBeefTVChannel, type AiConfig, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import type { ModelProtocol, ModelProtocolDefinition } from "@/lib/model-protocols";
import { upgradeBuiltinModelProfile } from "@/lib/builtin-service-presets";

function connectionTestSpec(channel: ModelChannel, model: string, capability: ModelCapability, protocol: ModelProtocol) {
    const rawProfile = channel.modelProfiles?.find((item) => item.model === model);
    const modelProfile = rawProfile ? (upgradeBuiltinModelProfile(rawProfile, channel) as typeof rawProfile) : undefined;
    const limits = modelProfile?.capabilityConfig || defaultModelCapabilityConfig(protocol, model);
    const duration = limits?.video?.duration;
    const durations = duration?.values?.filter((value) => Number.isFinite(value) && value > 0) || [];
    const seconds = duration?.selection === "enum" && durations.length ? Math.min(...durations) : duration?.default;
    const resolution = [...(limits?.video?.resolutions || [])].sort((a, b) => resolutionRank(a) - resolutionRank(b))[0];
    const videoOps = limits?.video?.operations || [];
    const needsReferenceVideo =
        capability === "video" &&
        !videoOps.includes("text_to_video") &&
        videoOps.includes("reference_to_video") &&
        (limits?.video?.references?.maxVideos ?? 0) > 0;
    const customTestVideoUrl =
        typeof modelProfile?.defaultOptions?.testVideoUrl === "string" ? modelProfile.defaultOptions.testVideoUrl.trim() : "";
    const options = {
        count: "1",
        size: capability === "image" ? limits?.image?.size.default || "1024x1024" : limits?.video?.defaultRatio || "16:9",
        quality: limits?.image?.quality.default || "auto",
        videoSeconds: String(seconds || 6),
        vquality: resolution || limits?.video?.defaultResolution || "720",
        videoGenerateAudio: "false",
    };
    return { modelProfile, options, needsReferenceVideo, customTestVideoUrl };
}

export function describeConnectionTest(channel: ModelChannel, model: string, capability: ModelCapability, protocol: ModelProtocol) {
    const { options, needsReferenceVideo, customTestVideoUrl } = connectionTestSpec(channel, model, capability, protocol);
    if (needsReferenceVideo && !customTestVideoUrl) return { disabled: "请在画布中添加参考视频后测试该模型" };
    const { videoSeconds, vquality, size } = options;
    const resolution = /^\d+$/.test(vquality) ? vquality + "p" : vquality;
    const scope = capability === "video" ? `1 条视频，${videoSeconds} 秒，${resolution}，${size}`
        : capability === "image" ? `1 张图片，${size}` : capability === "audio" ? "1 条音频" : "1 次文本回复";
    return { detail: `${model} 将生成${scope}。${needsReferenceVideo ? "会发送已配置的测试视频链接。" : ""}服务商可能收取费用，结果可在任务中心查看。` };
}

export async function testChannelModelConnection(channel: ModelChannel, model: string, capability: ModelCapability, protocol: ModelProtocol, runTask = runBackendGenerationTask) {
    if (!channel.baseUrl.trim()) throw new Error("请先填写 Base URL");
    if (!channelHasGenerationCredential(channel, model)) {
        throw new Error(isBuiltinBeefTVChannel(channel) ? "请先连接模型服务" : "请先填写 API Key");
    }
    const selectedModel = encodeChannelModel(channel.id, model);
    const { modelProfile, options, needsReferenceVideo, customTestVideoUrl } = connectionTestSpec(channel, model, capability, protocol);
    const testProtocol = channel.apiFormat === "gemini" && !modelProfile?.protocol ? undefined : protocol;
    const testChannel: ModelChannel = {
        ...channel,
        models: channel.models.includes(model) ? channel.models : [...channel.models, model],
        modelProfiles: [
            {
                model,
                displayName: modelProfile?.displayName,
                capability,
                protocol: testProtocol,
                authType: modelProfile?.authType,
                defaultOptions: modelProfile?.defaultOptions,
                capabilityConfig: modelProfile?.capabilityConfig,
            },
            ...(channel.modelProfiles || []).filter((item) => item.model !== model),
        ],
    };
    const config = {
        ...defaultConfig,
        channelMode: "remote" as const,
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
        channels: [testChannel],
        model: selectedModel,
        imageModel: selectedModel,
        videoModel: selectedModel,
        textModel: selectedModel,
        audioModel: selectedModel,
        models: [selectedModel],
        imageModels: capability === "image" ? [selectedModel] : [],
        videoModels: capability === "video" ? [selectedModel] : [],
        textModels: capability === "text" ? [selectedModel] : [],
        audioModels: capability === "audio" ? [selectedModel] : [],
        ...options,
    };

    if (needsReferenceVideo && !customTestVideoUrl) {
        throw new Error("仅参考视频的模型暂不支持在此直接测试，请先保存后在画布上传参考视频试跑");
    }
    const referenceVideos = needsReferenceVideo
        ? [{ id: "connection-test-video", name: "test.mp4", type: "video/mp4", url: customTestVideoUrl, durationMs: 4000, width: 1280, height: 720 }]
        : undefined;

    const prompt = capability === "text" ? "Reply with OK." : capability === "audio" ? "Model test." : "A static gray circle on a white background.";
    const result = await runTask({ mode: capability, config, prompt, ...(referenceVideos ? { referenceVideos } : {}), streamText: false, metadata: { source: "model-connection-test" } });
    return modelConnectionResultDetail(result, capability);
}

export function modelConnectionResultDetail(result: BackendGenerationResult, capability: ModelCapability) {
    const media = capability === "image" ? result.images?.[0] : capability === "video" ? result.video : result.audio;
    if (capability === "text" ? !result.text?.trim() : !(media?.storageKey || media?.dataUrl || media?.url)) {
        throw new Error("任务已结束，但没有返回可用结果。请在任务中心查看详情。");
    }
    return capability === "text" ? "已收到文本响应" : `已完成${{ image: "图片", video: "视频", audio: "音频" }[capability]}生成，可在任务中心查看结果`;
}

export function resolutionRank(value: string) {
    const normalized = value.trim().toUpperCase();
    const standard = normalized.match(/^(\d+)(P)?$/);
    if (standard) return Number(standard[1]);
    const kilo = normalized.match(/^(\d+(?:\.\d+)?)K$/);
    return kilo ? Number(kilo[1]) * 540 : Number.POSITIVE_INFINITY;
}

export type DefaultModelFieldKey = "textModel" | "imageModel" | "videoModel" | "audioModel";

export function defaultConfigModelKeyForCapability(value: string): DefaultModelFieldKey | null {
    switch (value) {
        case "text":
            return "textModel";
        case "image":
            return "imageModel";
        case "video":
            return "videoModel";
        case "audio":
            return "audioModel";
        default:
            return null;
    }
}

export function buildVerifiedModelProfilePatch(
    channel: Pick<ModelChannel, "id" | "pinned" | "scope" | "apiFormat" | "modelProfiles">,
    model: string,
    capability: ModelCapability,
    protocol: ModelProtocol,
    availableProtocols?: ModelProtocolDefinition[],
): {
    protocol: ModelProtocol;
    capability: ModelCapability;
    capabilityConfig?: ReturnType<typeof defaultModelCapabilityConfig>;
} | null {
    if (channel.scope === "system" || isBuiltinBeefTVChannel(channel)) return null;
    const current = channel.modelProfiles?.find((item) => item.model === model);
    if (channel.apiFormat === "gemini" && !current?.protocol) return null;
    const nextCapability = current?.capability || capability;
    const nextProtocol = current?.protocol || protocol;
    if (current?.protocol === nextProtocol && current?.capability === nextCapability) return null;
    return {
        protocol: nextProtocol,
        capability: nextCapability,
        ...(current?.capabilityConfig
            ? {}
            : { capabilityConfig: defaultModelCapabilityConfig(nextProtocol, model, availableProtocols, { applyConsumedInputs: true }) }),
    };
}

/** 仅使用当前连接的有效测试结果。切换服务或改动参数后，旧弹窗不能覆盖新的默认项。 */
export function applyVerifiedDefaultModel(
    config: AiConfig, receipts: Record<string, ModelConnectionReceipt>, channelId: string, model: string, capability: ModelCapability,
): AiConfig | null {
    const channel = config.channels.find(item => item.id === channelId);
    if (!channel || channel.enabled === false || channel.scope === "system" || isBuiltinBeefTVChannel(channel)) return null;
    const key = defaultConfigModelKeyForCapability(capability);
    const profile = channel.modelProfiles?.find(item => item.model === model);
    if (!key || !channel.models.includes(model) || (profile?.capability && profile.capability !== capability)) return null;
    if (!currentModelConnectionReceipt(receipts, channel, model)?.success) return null;
    const encoded = encodeChannelModel(channelId, model);
    return {
        ...config,
        [key]: encoded,
        userModelPreferences: isModelHidden(config, encoded)
            ? withToggledHiddenModel(config.userModelPreferences, encoded) : config.userModelPreferences,
    };
}
