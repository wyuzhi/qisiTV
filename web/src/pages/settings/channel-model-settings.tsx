import { useEffect, useRef, useState } from "react";
import { Alert, App, Button, Checkbox, Input, Popconfirm, Segmented, Switch, Tag, Tooltip } from "antd";
import { ReferenceMediaTransportFields } from "./reference-media-transport-fields";
import { ChevronRight, Eye, EyeOff, FlaskConical, Search, Settings2, Star } from "lucide-react";

import { AudioCapabilityEditor } from "@/components/audio-capability-editor";
import { ModelCapabilityTemplateBar } from "@/components/model-capability-template-bar";
import { ModelEditorModal } from "@/components/model-editor-modal";
import { ModelProtocolBrowser } from "@/components/model-protocol-browser";
import { builtinPresetForProtocol } from "@/lib/builtin-service-presets";
import { applyVerifiedDefaultModel, buildVerifiedModelProfilePatch, defaultConfigModelKeyForCapability, describeConnectionTest, testChannelModelConnection } from "@/lib/model-connection-test";
import { ModelCapabilityEditor } from "@/components/model-capability-editor";
import { isDedicatedMediaToolCapability, type MediaCapabilities } from "@/lib/media-capabilities";
import { capabilityForAssignedProtocol, defaultModelCapabilityConfig, hasUserModelCapability } from "@/lib/model-capabilities";
import { canonicalModelProtocol, modelProtocolDefinitionFor, defaultProtocolForCapability, defaultProtocolForModel, inferProtocolCapabilityFromModel, modelProtocolCapability, modelProtocolDefinition, runtimeProtocolDefinitions, type ModelProtocol, type ModelProtocolDefinition, type ProtocolCapability as ModelCapabilityChoice } from "@/lib/model-protocols";
import { signatureCredentialHint } from "@/lib/service-credentials";
import { isModelHidden, isModelPinned, normalizeUserModelPreferences, withToggledHiddenModel, withToggledPinnedModel } from "@/lib/user-model-preferences";
import { fetchPluginProviderCatalog } from "@/services/api/plugin-catalog";
import { normalizeModelCapabilityDraft } from "@/services/api/workspace";
import { encodeChannelModel, isBuiltinBeefTVChannel, modelOptionName, useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { channelTextProtocols, effectiveTextProtocol, useChannelRequestUrls } from "./use-channel-request-urls";
import { UrlText } from "./channel-request-addresses";
import { TextProtocolDetection } from "./text-protocol-detection";
import { currentModelConnectionReceipt, modelConnectionTestSignature, useModelConnectionTests } from "@/stores/use-model-connection-tests";
import "./channel-settings-editor.css";

type ModelProfile = NonNullable<ModelChannel["modelProfiles"]>[number];

export function ChannelModelSettings({
    channel,
    onChange,
    draft = false,
    compact = false,
    focusModel,
}: {
    channel: ModelChannel;
    onChange: (profiles: ModelProfile[]) => void;
    draft?: boolean;
    compact?: boolean;
    focusModel?: { model: string; token: number } | null;
}) {
    const { message } = App.useApp();
    const [search, setSearch] = useState("");
    const [testingModel, setTestingModel] = useState("");
    const [detecting, setDetecting] = useState(false);
    const [editorTab, setEditorTab] = useState("protocol");
    const [protocolLoading, setProtocolLoading] = useState(true);
    const [protocolError, setProtocolError] = useState("");
    const [activeModel, setActiveModel] = useState<string | null>(null);
    // 接口格式是高级项：已经选好时只显示一行，点「更改」才展开；还没选时直接展开。
    const [interfaceOpen, setInterfaceOpen] = useState(false);
    const [availableProtocols, setAvailableProtocols] = useState<ModelProtocolDefinition[]>(() => runtimeProtocolDefinitions());
    const { receipts, record } = useModelConnectionTests();
    const config = useConfigStore((state) => state.config);
    const userModelPreferences = config.userModelPreferences;
    const testResult = activeModel ? currentModelConnectionReceipt(receipts, channel, activeModel) : undefined;
    const channelRef = useRef(channel);
    channelRef.current = channel;
    const isOfficialChannel = channel.scope === "system" || isBuiltinBeefTVChannel(channel);

    const toggleModelPreference = (model: string, kind: "pin" | "hide") => {
        const modelKey = encodeChannelModel(channel.id, model);
        const latest = useConfigStore.getState().config;
        const nextPrefs = kind === "pin"
            ? withToggledPinnedModel(latest.userModelPreferences, modelKey)
            : withToggledHiddenModel(latest.userModelPreferences, modelKey);
        useConfigStore.getState().replaceConfig({ ...latest, userModelPreferences: nextPrefs });
    };

    const restoreHiddenInChannel = () => {
        const latest = useConfigStore.getState().config;
        const currentPrefs = normalizeUserModelPreferences(latest.userModelPreferences);
        const prefix = `${channel.id}::`;
        const remaining = (currentPrefs.hiddenModels || []).filter((item) => !item.startsWith(prefix));
        useConfigStore.getState().replaceConfig({
            ...latest,
            userModelPreferences: normalizeUserModelPreferences({ ...currentPrefs, hiddenModels: remaining }),
        });
    };

    useEffect(() => {
        let active = true;
        void fetchPluginProviderCatalog("user.custom-channel").then((items) => { if (active) setAvailableProtocols(items); })
            .catch((error) => { if (active) setProtocolError(error instanceof Error ? error.message : "接口列表读取失败"); })
            .finally(() => { if (active) setProtocolLoading(false); });
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (!focusModel?.model || !channel.models.includes(focusModel.model)) return;
        setEditorTab("protocol");
        setInterfaceOpen(false);
        setActiveModel(focusModel.model);
    }, [focusModel?.model, focusModel?.token]);

    // 官方托管渠道的地址由后端改写，这里不展示请求地址。钩子要在下面的提前返回之前调用。
    const showRequestUrls = channel.scope !== "system" && !isBuiltinBeefTVChannel(channel);
    const requestUrls = useChannelRequestUrls(showRequestUrls ? channel.baseUrl : "", channel.apiFormat, channelTextProtocols(channel));

    if (!channel.models.length) return (
        <div className="mt-4">
            <div className="text-xs font-medium">模型能力</div>
            <p className="mt-2 text-xs leading-5 text-foreground/58">
                先在上方「模型列表」输入模型名并按回车，再为模型选择能力。
            </p>
        </div>
    );

    const resolveChannelProtocol = (capability: ModelProfile["capability"]) => modelProtocolDefinitionFor(channel.interfaceType, capability, availableProtocols)?.value;

    const buildDefaultProfile = (model: string): ModelProfile => {
        const inferredCapability = inferProtocolCapabilityFromModel(model);
        const defaultProtocol = inferredCapability === "video" ? resolveChannelProtocol("video") : defaultProtocolForModel(model, availableProtocols);
        const defaultCap = modelProtocolCapability(defaultProtocol, availableProtocols) || inferredCapability;
        return {
            model,
            capability: defaultCap,
            protocol: defaultProtocol,
            capabilityConfig: defaultModelCapabilityConfig(defaultProtocol, model, availableProtocols),
        };
    };

    const updateProfile = (model: string, patch: Partial<ModelProfile>, syncSameCapabilityUnconfigured = false) => {
        const liveChannel = channelRef.current;
        const current = liveChannel.modelProfiles?.find((item) => item.model === model) || buildDefaultProfile(model);
        const nextProfile = { ...current, ...patch, model };
        // 协议或能力切换会重写为默认参数；只有编辑器里的手动修改才保留「用户声明」标记。
        if ("capabilityConfig" in patch && !("capabilitySource" in patch)) nextProfile.capabilitySource = undefined;
        const authType = "protocol" in patch ? modelProtocolDefinition(nextProfile.protocol, availableProtocols)?.authType : nextProfile.authType;
        if ("protocol" in patch) nextProfile.authType = authType;
        const byModel = new Map((liveChannel.modelProfiles || []).map((item) => [item.model, item]));
        byModel.set(model, nextProfile);
        if (syncSameCapabilityUnconfigured && nextProfile.protocol && nextProfile.capability) {
            for (const rawModel of liveChannel.models) {
                const sibling = modelOptionName(rawModel);
                if (sibling === model) continue;
                const existing = byModel.get(sibling) || buildDefaultProfile(sibling);
                if (existing.capability === nextProfile.capability && !existing.protocol) {
                    byModel.set(sibling, {
                        ...existing,
                        protocol: nextProfile.protocol,
                        authType,
                        ...capabilityForAssignedProtocol(existing, nextProfile.protocol, availableProtocols, { keepNonMediaExisting: true }),
                    });
                }
            }
        }
        const next = [...byModel.values()].filter((item) => liveChannel.models.includes(item.model));
        channelRef.current = { ...liveChannel, modelProfiles: next };
        onChange(next);
    };

    const refreshBackendCapability = (
        model: string,
        capability: ModelCapabilityChoice,
        protocol?: ModelProtocol,
        capabilityConfig?: ModelProfile["capabilityConfig"],
        preserveUserCapability = false,
    ) => {
        if (draft || preserveUserCapability || !protocol || (capability !== "image" && capability !== "video" && capability !== "text")) return;
        void normalizeModelCapabilityDraft({
            channelId: channel.id,
            baseUrl: channel.baseUrl,
            capability,
            protocol,
            model,
            capabilityConfig,
        })
            .then((normalized) => {
                const latest = channelRef.current.modelProfiles?.find((item) => item.model === model);
                if (
                    hasUserModelCapability(latest) ||
                    (latest?.capability && latest.capability !== capability) ||
                    (latest?.protocol && latest.protocol !== protocol)
                ) {
                    return;
                }
                const resolved = normalized.capabilityConfig || normalized;
                if (resolved && typeof resolved.version === "number" && (resolved.video || resolved.image || resolved.text)) {
                    updateProfile(model, { protocol, capability, capabilityConfig: resolved });
                }
            })
            .catch(() => {
                // Keep local fallback when the backend capability endpoint is unreachable.
            });
    };

    const testInFlight = useRef(false);
    const testModel = async (model: string, capability: ModelProfile["capability"], protocol: ModelProtocol) => {
        if (testInFlight.current || !capability) return;
        testInFlight.current = true;
        const signature = modelConnectionTestSignature(channel, model);
        const isCurrent = () => {
            const live = channelRef.current;
            return live.id === channel.id && live.models.includes(model) && modelConnectionTestSignature(live, model) === signature;
        };
        setTestingModel(model);
        try {
            const detail = await testChannelModelConnection(channel, model, capability, protocol);
            if (!isCurrent()) {
                message.info("测试期间模型配置已变更，原任务结果可在任务中心查看。");
                return;
            }
            const verifiedPatch = buildVerifiedModelProfilePatch(channelRef.current, model, capability, protocol, availableProtocols);
            if (verifiedPatch) {
                updateProfile(model, verifiedPatch);
            }
            record(channelRef.current, model, { success: true, detail });
            message.success(`模型测试通过：${detail}`);
        } catch (error) {
            const detail = error instanceof Error ? error.message : "模型测试失败";
            if (!isCurrent()) return;
            record(channelRef.current, model, { success: false, detail });
            message.error(detail);
        } finally {
            testInFlight.current = false;
            setTestingModel("");
        }
    };

    const activeModelProfile = activeModel ? channel.modelProfiles?.find((item) => item.model === activeModel) : undefined;
    const activeHasTranscriptionEndpoint = Boolean(activeModelProfile?.supportedEndpointTypes?.some((ep) => {
        const normalized = ep.trim().toLowerCase();
        return normalized === "audio.transcriptions" || normalized === "audio-transcriptions" || normalized === "transcriptions";
    }));
    const activeIsTranscriptionOnly = Boolean(activeModelProfile && !activeModelProfile.capability && activeHasTranscriptionEndpoint);
    const activeInferredCapability = activeModel ? (activeModelProfile?.capability || (activeIsTranscriptionOnly ? "audio" : inferProtocolCapabilityFromModel(activeModel))) : "text";
    const inferredProtocol = activeModel ? (activeInferredCapability === "video" ? resolveChannelProtocol("video") || "" : defaultProtocolForModel(activeModel, availableProtocols)) : "";
    const activeProtocol = activeModelProfile ? canonicalModelProtocol(activeModelProfile.protocol, availableProtocols) || resolveChannelProtocol(activeInferredCapability) || "" : inferredProtocol;
    const activeCapability = activeModelProfile?.capability || (activeIsTranscriptionOnly ? "audio" : modelProtocolCapability(activeProtocol, availableProtocols) || activeInferredCapability);
    const signatureHint = signatureCredentialHint(modelProtocolDefinition(activeProtocol, availableProtocols)?.authType);
    const testInfo = activeModel && activeCapability && activeProtocol
        ? describeConnectionTest(channel, activeModel, activeCapability, activeProtocol) : undefined;
    const testDisabledReason = !activeProtocol
        ? "请先在「基本信息」中选择接口格式"
        : protocolError
          ? `接口列表读取失败：${protocolError}`
          : protocolLoading
            ? "正在读取接口列表..."
            : testInfo?.disabled;
    const rows = channel.models.map((rawModel) => {
        const model = modelOptionName(rawModel);
        const profile = channel.modelProfiles?.find((item) => item.model === model);
        const hasTranscriptionEp = Boolean(profile?.supportedEndpointTypes?.some((ep) => {
            const normalized = ep.trim().toLowerCase();
            return normalized === "audio.transcriptions" || normalized === "audio-transcriptions" || normalized === "transcriptions";
        }));
        const isTranscriptionOnly = Boolean(profile && !profile.capability && hasTranscriptionEp);
        const isDedicatedTool = Boolean(profile && !profile.capability && isDedicatedMediaToolCapability(profile.mediaCapabilities as MediaCapabilities | undefined));
        const inferredCapability = profile?.capability || (isTranscriptionOnly ? "audio" : inferProtocolCapabilityFromModel(model));
        const protocol = isTranscriptionOnly || isDedicatedTool
            ? ""
            : profile
              ? canonicalModelProtocol(profile.protocol, availableProtocols) || resolveChannelProtocol(inferredCapability) || ""
              : (inferredCapability === "video" ? resolveChannelProtocol("video") || "" : defaultProtocolForModel(model, availableProtocols));
        const capability = profile?.capability || (isTranscriptionOnly ? "audio" : modelProtocolCapability(protocol, availableProtocols) || inferredCapability);
        const badgeLabel = specializedModelBadge(profile) || capabilityLabel(capability);
        return { model, profile, protocol, capability, badgeLabel, isTranscriptionOnly, isDedicatedTool, displayName: profile?.displayName?.trim() || model };
    });
    // 文本模型展示的是后端实际请求的地址；其他能力仍展示接口格式自带的路径。
    const textRequestUrl = (model: string) => requestUrls?.text[effectiveTextProtocol(channel, model)];
    const activeRequestUrl = activeModel && activeCapability === "text" && !activeIsTranscriptionOnly ? textRequestUrl(activeModel) : undefined;

    const query = search.trim().toLowerCase();
    const visibleRows = compact && query
        ? rows.filter(({ model, displayName, badgeLabel }) => [model, displayName, badgeLabel].some(value => value.toLowerCase().includes(query)))
        : rows;
    const hiddenCount = rows.filter(({ model }) => isModelHidden({ userModelPreferences }, encodeChannelModel(channel.id, model))).length;

    return (
        <div className={compact ? "channel-editor-model-settings" : "mt-4"}>
            {compact ? <div className="channel-editor-model-toolbar">
                <h2>模型与能力</h2>
                <Input aria-label="搜索模型" placeholder="搜索模型" allowClear prefix={<Search size={14} aria-hidden />}
                    value={search} onChange={(event) => setSearch(event.target.value)} />
            </div> : <div className="mb-2 flex items-center justify-between gap-3">
                <div>
                    <div className="text-xs font-medium">模型能力</div>
                    <div className="mt-0.5 text-[var(--fs-tiny)] text-foreground/42">按服务商要求调整参数，也可以生成一次来验证连接。</div>
                </div>
                <span className="text-[var(--fs-tiny)] text-foreground/35">{channel.models.length} 个模型</span>
            </div>}
            {!draft && (isOfficialChannel || hiddenCount > 0) ? (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 px-3 py-1.5 text-[var(--fs-tiny)] text-foreground/60">
                    <span>
                        {isOfficialChannel ? "置顶或隐藏仅影响创作选择器，刷新模型列表与重启后保持不变。" : "已隐藏的模型不会出现在创作选择器中。"}
                        {hiddenCount > 0 ? ` 当前已隐藏 ${hiddenCount} 个。` : ""}
                    </span>
                    {hiddenCount > 0 ? (
                        <Button type="link" size="small" className="h-auto p-0 text-xs" onClick={restoreHiddenInChannel}>
                            全部恢复显示
                        </Button>
                    ) : null}
                </div>
            ) : null}
            <div className={compact ? "channel-editor-model-rows" : "space-y-2"}>
                {visibleRows.map(({ model, profile, protocol, capability, badgeLabel, isTranscriptionOnly, isDedicatedTool, displayName }) => {
                    const requestPath = isTranscriptionOnly
                        ? "POST /v1/audio/transcriptions"
                        : profile?.mediaProtocolVersion === "managed-media-v1" || isDedicatedTool
                          ? "managed-media-v1 (/v1/media/tasks)"
                          : (capability === "text" ? textRequestUrl(model) : undefined) || modelProtocolDefinition(protocol, availableProtocols)?.create;
                    const modelKey = encodeChannelModel(channel.id, model);
                    const pinned = isModelPinned({ userModelPreferences }, modelKey);
                    const hidden = isModelHidden({ userModelPreferences }, modelKey);
                    return (
                        <div key={model} className={compact ? "channel-editor-model-row" : "flex min-w-0 items-center gap-3 rounded-md bg-surface-active px-3 py-2.5 transition-colors hover:bg-surface-hover"} style={hidden ? { opacity: 0.58 } : undefined}>
                            {!compact && <span className="grid size-8 shrink-0 place-items-center rounded-md bg-foreground/[.045] text-foreground/65">
                                <Settings2 className="size-4" />
                            </span>}
                            <div className={compact ? "channel-editor-model-copy" : "min-w-0 flex-1"}>
                                <div className="truncate text-xs font-medium" title={displayName === model ? model : `${displayName} (${model})`}>
                                    {displayName}
                                    {displayName !== model ? <span className="ml-1.5 font-mono text-[var(--fs-tiny)] font-normal text-foreground/45">{model}</span> : null}
                                </div>
                                <div className={compact ? "channel-editor-model-meta" : "mt-1 flex min-w-0 flex-wrap items-center gap-1.5"}>
                                    <Tag className="mr-0 text-[var(--fs-tiny)]" bordered={false}>
                                        {badgeLabel}
                                    </Tag>
                                    {pinned ? <Tag className="mr-0 text-[var(--fs-tiny)]" bordered={false}>常用</Tag> : null}
                                    {hidden ? <Tag className="mr-0 text-[var(--fs-tiny)]" bordered={false}>已隐藏</Tag> : null}
                                    <span className="truncate font-mono text-[var(--fs-tiny)] text-foreground/40" title={requestPath}>
                                        {requestPath || "还没选接口格式"}
                                    </span>
                                </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                                {!draft ? (
                                    <>
                                        <Tooltip title={pinned ? "取消置顶常用" : "置顶到常用模型"}>
                                            <Button
                                                type="text"
                                                size="small"
                                                aria-label={pinned ? `取消置顶 ${model}` : `置顶 ${model}`}
                                                aria-pressed={pinned}
                                                icon={<Star className="size-3.5" fill={pinned ? "currentColor" : "none"} />}
                                                onClick={() => toggleModelPreference(model, "pin")}
                                            />
                                        </Tooltip>
                                        <Tooltip title={hidden ? "在选择器中恢复显示" : "在选择器中隐藏此模型"}>
                                            <Button
                                                type="text"
                                                size="small"
                                                aria-label={hidden ? `恢复显示 ${model}` : `隐藏模型 ${model}`}
                                                aria-pressed={hidden}
                                                icon={hidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                                                onClick={() => toggleModelPreference(model, "hide")}
                                            />
                                        </Tooltip>
                                    </>
                                ) : null}
                                <Button type={compact ? "default" : "text"} size="small" aria-label={compact ? `配置模型 ${model}` : undefined} icon={<ChevronRight className="size-4" />} iconPlacement="end" onClick={() => { setEditorTab("protocol"); setInterfaceOpen(false); setActiveModel(model); }}>
                                    {compact ? "配置" : "配置使用"}
                                </Button>
                            </div>
                        </div>
                    );
                })}
                {!visibleRows.length && <p className="channel-editor-model-empty" role="status">没有匹配的模型</p>}
            </div>
            <ModelEditorModal
                open={Boolean(activeModel)}
                busy={Boolean(testingModel) || detecting}
                title="编辑模型使用配置"
                subtitle={activeModel || ""}
                activeKey={editorTab}
                onTabChange={setEditorTab}
                onClose={() => setActiveModel(null)}
                footer={
                    <div className="model-editor-footer">
                        <span className="text-xs text-foreground/50">{draft ? "完成后，点击「保存并使用」保存更改" : "更改实时保存到本地工作区"}</span>
                        <div className="model-editor-footer-actions">
                            <Popconfirm title="生成一次测试结果？" description={testInfo?.detail} okText="开始生成" cancelText="取消" disabled={Boolean(testDisabledReason) || detecting} onConfirm={() => { if (activeModel && activeProtocol) void testModel(activeModel, activeCapability, activeProtocol); }}>
                            <Tooltip title={testDisabledReason}>
                                <Button
                                    icon={<FlaskConical className="size-4" />}
                                    loading={Boolean(testingModel)}
                                    disabled={Boolean(testDisabledReason) || detecting}
                                >
                                    生成测试
                                </Button>
                            </Tooltip>
                            </Popconfirm>
                            <Button disabled={Boolean(testingModel) || detecting} onClick={() => setActiveModel(null)}>完成</Button>
                        </div>
                    </div>
                }
                items={activeModel ? [
                    {
                        key: "protocol",
                        label: "基本信息",
                        children: <div className="space-y-4" inert={Boolean(testingModel)}>
                            <section className="space-y-2">
                                <div className="text-xs font-medium">模型能力</div>
                                <Segmented<ModelCapabilityChoice>
                                    block
                                    options={[{ label: "文本", value: "text" }, { label: "图片", value: "image" }, { label: "视频", value: "video" }, { label: "音频", value: "audio" }]}
                                    value={activeCapability}
                                    onChange={(nextCapability) => {
                                        const nextProtocol = availableProtocols.find((item) => item.value === activeProtocol && item.capability === nextCapability && item.enabled !== false)?.value || (nextCapability === "video" ? resolveChannelProtocol("video") : defaultProtocolForCapability(nextCapability, availableProtocols));
                                        const nextCapabilityConfig = nextCapability === "image" || nextCapability === "video" ? defaultModelCapabilityConfig(nextProtocol, activeModel, availableProtocols) : undefined;
                                        updateProfile(activeModel, {
                                            protocol: nextProtocol,
                                            capability: nextCapability,
                                            capabilityConfig: nextCapabilityConfig,
                                        });
                                        refreshBackendCapability(activeModel, nextCapability, nextProtocol);
                                    }}
                                />
                            </section>
                            {channel.scope !== "system" && activeCapability !== "text" && activeProtocol !== "full-video" && !builtinPresetForProtocol(activeProtocol)?.declaresReferenceMediaTransport && <ReferenceMediaTransportFields value={activeModelProfile?.referenceMediaTransport} onChange={(referenceMediaTransport) => updateProfile(activeModel, { referenceMediaTransport })} />}
                            <section className="space-y-2">
                                {activeProtocol && !interfaceOpen ? (
                                    <div className="flex min-w-0 items-center justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="text-xs font-medium">接口格式</div>
                                            <div className="mt-0.5 truncate text-xs text-foreground/58" title={modelProtocolDefinition(activeProtocol, availableProtocols)?.create}>
                                                {modelProtocolDefinition(activeProtocol, availableProtocols)?.label || activeProtocol}
                                            </div>
                                            {activeRequestUrl ? <div className="mt-1 text-[var(--fs-tiny)] text-foreground/45 [overflow-wrap:anywhere]">请求地址：<span className="font-mono"><UrlText url={activeRequestUrl} /></span></div> : null}
                                        </div>
                                        <Button size="small" onClick={() => setInterfaceOpen(true)}>更改</Button>
                                    </div>
                                ) : (
                                    <>
                                        <div className="text-xs font-medium">接口格式</div>
                                        <p className="text-xs leading-5" style={{ color: "var(--user-ink-muted, var(--muted-foreground))" }}>{protocolGuidanceForCapability(activeCapability)}</p>
                                        <ModelProtocolBrowser
                                            loading={protocolLoading}
                                            error={protocolError}
                                            capability={activeCapability}
                                            channelBaseUrl={channel.baseUrl}
                                            value={activeProtocol}
                                            protocols={availableProtocols}
                                            onChange={(nextProtocol) => {
                                                setInterfaceOpen(true);
                                                const keepUserCapability = hasUserModelCapability(activeModelProfile);
                                                const assigned = capabilityForAssignedProtocol(
                                                    activeModelProfile || { model: activeModel, capability: activeCapability },
                                                    nextProtocol,
                                                    availableProtocols,
                                                );
                                                updateProfile(
                                                    activeModel,
                                                    {
                                                        protocol: nextProtocol,
                                                        ...assigned,
                                                    },
                                                    true,
                                                );
                                                refreshBackendCapability(activeModel, activeCapability, nextProtocol, undefined, keepUserCapability);
                                            }}
                                        />
                                    </>
                                )}
                                {activeCapability === "text" && channel.scope !== "system" && !protocolLoading && !protocolError ? (
                                    <TextProtocolDetection
                                        key={activeModel}
                                        channel={channel}
                                        model={activeModel}
                                        current={activeProtocol}
                                        protocols={availableProtocols}
                                        disabled={Boolean(testingModel)}
                                        onRunningChange={setDetecting}
                                        onSelect={(nextProtocol) => {
                                            updateProfile(activeModel, { protocol: nextProtocol, capabilityConfig: undefined }, true);
                                            refreshBackendCapability(activeModel, "text", nextProtocol);
                                        }}
                                    />
                                ) : null}
                                {signatureHint && <p className="text-xs leading-5 text-foreground/58">{signatureHint}</p>}
                            </section>
                        </div>,
                    },
                    {
                        key: "capabilities",
                        label: "能力与参数",
                        children: <div inert={Boolean(testingModel)}>
                            {isOfficialChannel ? (
                                <Alert
                                    type="info"
                                    showIcon
                                    className="mb-3"
                                    title="官方模型参数由服务端同步维护；如需精简常用列表，请在外部模型列表中点选「置顶」或「隐藏」，刷新与重启后不会重置。"
                                />
                            ) : (
                                <ModelCapabilityTemplateBar
                                    capability={activeCapability}
                                    model={activeModel}
                                    onApply={(capabilityConfig) => {
                                        updateProfile(activeModel, { capabilityConfig, capabilitySource: "user" });
                                        message.success("已套用能力模板，可继续微调各项参数");
                                    }}
                                />
                            )}
                            {!isOfficialChannel && activeCapability === "text" && !activeIsTranscriptionOnly ? (
                                <div className="mb-3 rounded-md border border-border/50 bg-muted/10 p-3">
                                    <div className="text-xs font-medium">多模态理解输入（审片 / 视频反推）</div>
                                    <p className="mt-0.5 text-xs text-[var(--user-ink-muted)]">
                                        勾选该模型支持的多模态输入后，可在「设置 → 默认模型 → 默认多模态模型」中选作审片与视频反推模型（需使用 OpenAI Chat 兼容文本接口）。
                                    </p>
                                    <Checkbox.Group
                                        className="mt-2"
                                        options={[
                                            { label: "图片 (image)", value: "image" },
                                            { label: "视频 (video)", value: "video" },
                                            { label: "音频 (audio)", value: "audio" },
                                        ]}
                                        value={(activeModelProfile?.inputModalities || []).filter((item) => item === "image" || item === "video" || item === "audio")}
                                        onChange={(values) => {
                                            const nextModalities = values.map(String);
                                            updateProfile(activeModel, {
                                                inputModalities: nextModalities.length > 0 ? nextModalities : undefined,
                                            });
                                        }}
                                    />
                                </div>
                            ) : null}
                            {!isOfficialChannel && (activeCapability === "audio" || activeCapability === "text" || activeHasTranscriptionEndpoint) ? (
                                <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-border/50 bg-muted/10 p-3">
                                    <div className="min-w-0">
                                        <div className="text-xs font-medium">支持云端语音转写（/v1/audio/transcriptions）</div>
                                        <div className="mt-0.5 text-xs text-[var(--user-ink-muted)]">
                                            开启后，该模型会出现在时间线「自动字幕」与字幕弹窗的转写模型列表中（兼容 OpenAI Whisper 接口）。
                                        </div>
                                    </div>
                                    <Switch
                                        size="small"
                                        aria-label="支持云端语音转写"
                                        checked={activeHasTranscriptionEndpoint}
                                        onChange={(checked) => {
                                            const existing = (activeModelProfile?.supportedEndpointTypes || []).filter(
                                                (ep) => {
                                                    const n = ep.trim().toLowerCase();
                                                    return n !== "audio.transcriptions" && n !== "audio-transcriptions" && n !== "transcriptions";
                                                },
                                            );
                                            const next = checked ? [...existing, "audio.transcriptions"] : existing;
                                            updateProfile(activeModel, {
                                                supportedEndpointTypes: next.length > 0 ? next : undefined,
                                            });
                                        }}
                                    />
                                </div>
                            ) : null}
                            {activeCapability === "audio" ? (
                                <AudioCapabilityEditor
                                    value={activeModelProfile?.capabilityConfig}
                                    disabled={isOfficialChannel}
                                    onChange={(capabilityConfig) => updateProfile(activeModel, { capabilityConfig, capabilitySource: "user" })}
                                />
                            ) : (
                                <ModelCapabilityEditor
                                    capability={activeCapability}
                                    model={activeModel}
                                    disabled={isOfficialChannel}
                                    value={activeModelProfile?.capabilityConfig || defaultModelCapabilityConfig(activeProtocol, activeModel, availableProtocols, { applyConsumedInputs: !isOfficialChannel })}
                                    protocol={activeProtocol}
                                    onChange={(capabilityConfig) => updateProfile(activeModel, { capabilityConfig, capabilitySource: "user" })}
                                />
                            )}
                        </div>,
                    },
                ] : []}
            >
                {(tabs) => {
                    const defaultKey = activeIsTranscriptionOnly ? null : defaultConfigModelKeyForCapability(activeCapability);
                    const defaultTargetLabel = defaultCapabilityLabel(activeCapability);
                    const encodedActiveModel = activeModel ? encodeChannelModel(channel.id, activeModel) : "";
                    const currentDefaultValue = defaultKey ? config[defaultKey] : "";
                    const isAlreadyDefault = Boolean(encodedActiveModel && currentDefaultValue === encodedActiveModel && !isModelHidden(config, encodedActiveModel));
                    const applyTestedAsDefault = () => {
                        if (!activeModel || !defaultKey || !encodedActiveModel) return;
                        const latest = useConfigStore.getState().config;
                        const next = applyVerifiedDefaultModel(latest, useModelConnectionTests.getState().receipts, channel.id, activeModel, activeCapability);
                        if (!next) {
                            message.warning("该模型已停用或测试信息已过期，请检查当前配置。");
                            return;
                        }
                        useConfigStore.getState().replaceConfig(next);
                        if (activeCapability === "image" || activeCapability === "video" || activeCapability === "text" || activeCapability === "audio") {
                            const prefsStore = useCreationPreferencesStore.getState();
                            prefsStore.rememberModelProvider(activeCapability, channel.id);
                            if (activeCapability === "image" || activeCapability === "video") {
                                prefsStore.clearRememberedModel(activeCapability);
                            }
                        }
                        message.success(`已将 ${activeModel} 设为${defaultTargetLabel}，已有节点保持原设置`);
                    };
                    return (
                        <>
                            {!testingModel && testResult ? (
                                <Alert
                                    className="mx-6 mt-4 shrink-0"
                                    type={testResult.success ? "success" : "error"}
                                    title={testResult.success ? `测试通过：${testResult.detail}` : testResult.detail}
                                    showIcon
                                    action={!isOfficialChannel && channel.enabled !== false && testResult.success && defaultKey ? (
                                        draft ? (
                                            <span className="text-xs text-foreground/60">点「完成」并「保存并使用」后可设为{defaultTargetLabel}</span>
                                        ) : isAlreadyDefault ? (
                                            <Tag className="mr-0" bordered={false}>已设为{defaultTargetLabel}</Tag>
                                        ) : (
                                            <Button size="small" type="primary" onClick={applyTestedAsDefault}>
                                                设为{defaultTargetLabel}
                                            </Button>
                                        )
                                    ) : null}
                                />
                            ) : null}
                            {tabs}
                        </>
                    );
                }}
            </ModelEditorModal>
        </div>
    );
}

export function protocolGuidanceForCapability(capability: ModelCapabilityChoice): string {
    switch (capability) {
        case "image":
            return "按服务商文档选择出图接口：中转或兼容服务优先选「常用与通用兼容」中的 OpenAI Images，官方直连选对应服务商接口；Base URL 填服务根地址即可。";
        case "video":
            return "视频接口因服务商差异较大，请对照请求路径选择：中转站优先看「常用与通用兼容」，官方直连选对应服务商接口；Base URL 填服务根地址即可。";
        case "audio":
            return "按服务商文档选择语音接口：常见兼容服务选 OpenAI Audio Speech，异步或工作流服务选对应专用接口；Base URL 填服务根地址即可。";
        default:
            return "按服务商文档选择对话接口：多数中转或兼容服务选 OpenAI Chat Completions 即可；Base URL 填服务根地址，无需拼接具体路径。";
    }
}

function specializedModelBadge(profile?: ModelProfile): string {
    if (!profile || profile.capability) return "";
    if (profile.supportedEndpointTypes?.some((ep) => {
        const n = ep.trim().toLowerCase();
        return n === "audio.transcriptions" || n === "audio-transcriptions" || n === "transcriptions";
    })) {
        return "语音转写";
    }
    const caps = profile.mediaCapabilities as MediaCapabilities | undefined;
    if (!caps || !isDedicatedMediaToolCapability(caps)) return "";
    if (caps.upscale) return "AI 超分";
    if (caps.video?.operations.length) return "视频工具";
    if (caps.audio?.operations.length) return "音频工具";
    return "媒体工具";
}

function capabilityLabel(value: ModelProfile["capability"]) {
    return { text: "文本", image: "图片", video: "视频", audio: "音频", "": "待配置" }[value] || "待配置";
}

function defaultCapabilityLabel(value: ModelProfile["capability"]) {
    return { text: "默认文本模型", image: "默认生图模型", video: "默认视频模型", audio: "默认音频模型", "": "默认模型" }[value] || "默认模型";
}
