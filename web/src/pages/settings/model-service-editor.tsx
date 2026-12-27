import { isBrowserWorkspace } from "@/services/browser-workspace";
import { likeAITransportHelp, QISI_API_CONSOLE_URL } from "@/lib/likeai-service";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, Button, Form, Input, Select } from "antd";
import { ArrowLeft, Check, ChevronDown, ExternalLink, KeyRound, Settings2, ShieldCheck } from "lucide-react";
import { AppModal } from "@/components/ui/product/app-modal";
import { ModelLogo } from "@/components/model-logo";
import { ChannelHeadersEditor, validateChannelHeaders } from "@/components/channel-headers-editor";
import { fetchChannelModels, type ChannelModelFetchResult } from "@/services/api/image-models";
import { fetchPluginProviderCatalog } from "@/services/api/plugin-catalog";
import { getDesktopAppBinding } from "@/services/desktop-runtime";
import { syncPartnerCatalogFromBackend } from "@/services/plugin-sync";
import { isDesktopShellOrigin } from "@/lib/desktop-shell";
import { mergeFetchedChannelModelProfiles, type ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { normalizeChannelBaseUrl, sanitizePastedChannelBaseUrl, suggestChannelNameFromBaseUrl } from "@/lib/channel-url";
import { builtinProtocolsAvailable, getBuiltinPresetsVersion, livePartnerSyncIssues, markPartnersNoticed, subscribeBuiltinPresets } from "@/lib/builtin-service-presets";
import { CAPABILITY_LABELS, MODEL_SERVICE_PRESETS, createPluginServiceChannel, createServicePresetChannel, createVendorPresetChannel, isBuiltinPresetService, isTopazUpscaleChannel, partnerServicePresets, pluginServices, presetCatalogFor, presetKeysUrl, presetModelCount, presetPluginId, presetPromoText, builtinPresetDescription, builtinPresetIntro, patchModelServiceConnection, serviceConnectionError, serviceModelProfile, servicePresetFor, standardServicePresets, vendorPresetFor, vendorPresets, type ModelServicePresetId, type VendorPreset } from "@/lib/model-service-presets";
import { capabilityForAssignedProtocol, hasUserModelCapability } from "@/lib/model-capabilities";
import { serviceCredentialGuide } from "@/lib/service-credentials";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { createModelChannel, type ModelCapability, type ModelChannel } from "@/stores/use-config-store";
import { ChannelRequestAddressBlocks } from "./channel-request-addresses";
import { ModelServiceCatalogStep } from "./model-service-catalog-step";
import { useModelConnectionTests } from "@/stores/use-model-connection-tests";
import { QisiCatalogProgress } from "./qisi-catalog-progress";
import "./model-service-editor.css";
import { getTransportFailureKind } from "@/services/api/request";

export function removeManualModelEntry(channel: ModelChannel, catalog: ChannelModelCatalogItem[], id: string) {
    return {
        catalog: catalog.filter((item) => item.id !== id),
        channel: {
            ...channel,
            models: channel.models.filter((model) => model !== id),
            modelProfiles: (channel.modelProfiles || []).filter((profile) => profile.model !== id),
        },
    };
}

export function updateManualModelEntry(options: {
    channel: ModelChannel;
    catalog: ChannelModelCatalogItem[];
    previousId: string;
    nextId: string;
    capability: ModelCapability;
    protocols: ModelProtocolDefinition[];
    withSiblingProtocol?: (channel: ModelChannel, profile: NonNullable<ModelChannel["modelProfiles"]>[number]) => NonNullable<ModelChannel["modelProfiles"]>[number];
}): { error?: string; catalog: ChannelModelCatalogItem[]; channel: ModelChannel; profile?: NonNullable<ModelChannel["modelProfiles"]>[number] } {
    const { channel, catalog, previousId, capability, protocols } = options;
    const nextId = options.nextId.trim();
    if (!nextId) return { error: "请填写模型 ID", catalog, channel };
    if (nextId !== previousId && catalog.some((candidate) => candidate.id === nextId)) {
        return { error: "这个模型已在列表中", catalog, channel };
    }
    const prevItem = catalog.find((candidate) => candidate.id === previousId) || { id: previousId };
    const nextItem: ChannelModelCatalogItem = {
        ...prevItem,
        id: nextId,
        displayName: prevItem.displayName === previousId ? undefined : prevItem.displayName,
        modelType: capability,
    };
    const prevProfile = (channel.modelProfiles || []).find((p) => p.model === previousId);
    const strippedDraft = { ...channel, modelProfiles: (channel.modelProfiles || []).filter((p) => p.model !== previousId) };
    const resolveSibling = options.withSiblingProtocol ?? ((_, profile) => profile);
    const nextProfile = prevProfile && prevProfile.capability === capability
        ? resolveSibling(strippedDraft, {
            ...prevProfile,
            model: nextId,
            displayName: prevProfile.displayName === previousId ? undefined : prevProfile.displayName,
        })
        : resolveSibling(strippedDraft, serviceModelProfile(strippedDraft, nextItem, protocols, capability));
    return {
        catalog: catalog.map((item) => item.id === previousId ? nextItem : item),
        channel: {
            ...channel,
            models: [...new Set(channel.models.map((m) => m === previousId ? nextId : m))],
            modelProfiles: [...(channel.modelProfiles || []).filter((p) => p.model !== previousId && p.model !== nextId), nextProfile],
        },
        profile: nextProfile,
    };
}

export function refreshNewBuiltinDraftProfiles(current: ModelChannel, protocols: ModelProtocolDefinition[]): ModelChannel {
    const preset = servicePresetFor(current);
    if (!isBuiltinPresetService(preset)) return current;
    const presetItems = presetCatalogFor(preset);
    const presetIds = new Set(presetItems.map((item) => item.id));
    const existingByModel = new Map((current.modelProfiles || []).map((item) => [item.model, item]));
    const refreshed = presetItems.map((item) => {
        const previous = existingByModel.get(item.id);
        if (previous && previous.protocol && (hasUserModelCapability(previous) || previous.defaultOptions)) {
            return previous;
        }
        return serviceModelProfile(current, item, protocols);
    });
    const extras = (current.modelProfiles || []).filter((item) => !presetIds.has(item.model));
    const nextProfiles = [...refreshed, ...extras];
    if (JSON.stringify(current.modelProfiles || []) === JSON.stringify(nextProfiles)) {
        return current;
    }
    return { ...current, modelProfiles: nextProfiles };
}

export function ModelServiceEditor({ initial, onClose, onSave }: { initial?: ModelChannel; onClose: () => void; onSave: (channel: ModelChannel) => Promise<void> }) {
    const browser = isBrowserWorkspace();
    const [draft, setDraft] = useState<ModelChannel>(() => initial ? structuredClone(initial) : browser ? createServicePresetChannel("qisi-api", createModelChannel().id) : { ...createModelChannel(), name: "", baseUrl: "" });
    const [presetId, setPresetId] = useState<ModelServicePresetId>(() => initial ? servicePresetFor(initial) : browser ? "qisi-api" : "compatible");
    const [step, setStep] = useState(initial ? 1 : 0);
    const [advanced, setAdvanced] = useState(false);
    const [moreVendors, setMoreVendors] = useState(false);
    const [catalog, setCatalog] = useState<ChannelModelCatalogItem[]>(() => {
        const presetItems = initial ? presetCatalogFor(servicePresetFor(initial)) : [];
        const byId = new Map(presetItems.map((item) => [item.id, item]));
        for (const id of initial?.models || []) if (!byId.has(id)) byId.set(id, { id });
        return [...byId.values()];
    });
    const [sourceCatalogIds, setSourceCatalogIds] = useState<Set<string>>(() =>
        new Set((initial ? presetCatalogFor(servicePresetFor(initial)) : []).map((item) => item.id)),
    );
    const [catalogRead, setCatalogRead] = useState(false);
    const [protocols, setProtocols] = useState<ModelProtocolDefinition[]>([]);
    const [protocolLoading, setProtocolLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [saving, setSaving] = useState(false);
    const catalogRequest = useRef<AbortController | null>(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [urlSanitizedHint, setUrlSanitizedHint] = useState(false);
    const [manualName, setManualName] = useState("");
    // 目录读不到时只能手填模型 ID，类型由用户自己选：默认选「文本」会让
    // doubao-seedance-2.5 这类视频模型按文本存下来，而模型名猜类型被评审否掉了
    // （qwen3-omni-flash 就是文本模型）。每加一个模型都重新选一次，避免上一次的
    // 视频类型被悄悄带到下一个文本模型上。
    const [manualCapability, setManualCapability] = useState<ModelCapability>();
    const [manualTypeInvalid, setManualTypeInvalid] = useState(false);
    const [editingManualId, setEditingManualId] = useState<string | null>(null);
    const [editingCapabilities, setEditingCapabilities] = useState(false);
    const [focusModel, setFocusModel] = useState<{ model: string; token: number } | null>(null);
    const alive = useRef(true);
    const connectionRef = useRef<HTMLDivElement | null>(null);
    const builtinPresetsRev = useSyncExternalStore(subscribeBuiltinPresets, getBuiltinPresetsVersion, getBuiltinPresetsVersion);
    const receipts = useModelConnectionTests((state) => state.receipts);
    // 凭证字段名跟着模型实际使用的协议走：AK/SK 签名和 Agent Plan 专属 Key
    // 都不能沿用「API Key」这一个名字。
    const credential = serviceCredentialGuide(draft, protocols);

    useEffect(() => {
        if (initial && !isBuiltinPresetService(servicePresetFor(initial))) return;
        void syncPartnerCatalogFromBackend({ retryFailed: true }).catch(() => undefined);
    }, []);

    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; catalogRequest.current?.abort(); };
    }, []);

    useEffect(() => {
        let cancelled = false;
        if (initial && isTopazUpscaleChannel(initial)) {
            setProtocolLoading(false);
            return () => { cancelled = true; };
        }
        void fetchPluginProviderCatalog("user.custom-channel")
            .then((items) => {
                if (cancelled || !alive.current) return;
                setProtocols(items);
                if (!initial) {
                    setDraft((current) => refreshNewBuiltinDraftProfiles(current, items));
                } else if (pluginServices(items).some((item) => item.value === initial.interfaceType) || (servicePresetFor(initial) === "compatible" && Boolean(vendorPresetFor(initial, vendorPresets(items))))) {
                    setMoreVendors(true);
                }
            })
            .catch(() => { if (!cancelled && alive.current) setError("无法读取模型能力，请关闭后重试"); })
            .finally(() => { if (!cancelled && alive.current) setProtocolLoading(false); });
        return () => { cancelled = true; };
    }, [builtinPresetsRev]);
    // 需要两个密钥时，把已有的高级设置展开，否则用户只填了 AK 就点了保存。
    useEffect(() => {
        if (credential.secretKeyRequired) setAdvanced(true);
    }, [credential.secretKeyRequired]);

    const patch = (value: Partial<ModelChannel>) => {
        setDraft((current) => patchModelServiceConnection(current, value));
        setError("");
        setCatalogRead(false);
        if ("baseUrl" in value) setUrlSanitizedHint(false);
    };
    /** 粘贴或提交前自动整理服务地址：补全协议、裁掉误粘的接口后缀。 */
    const sanitizeDraftConnection = (channel: ModelChannel = draft): ModelChannel => {
        const sanitized = sanitizePastedChannelBaseUrl(channel.baseUrl);
        if (!sanitized.changed) return channel;
        const next = { ...channel, baseUrl: sanitized.value };
        setDraft((current) => (current.baseUrl === channel.baseUrl ? { ...current, baseUrl: sanitized.value } : current));
        setUrlSanitizedHint(true);
        return next;
    };
    const startService = (id: ModelServicePresetId, channel: ModelChannel) => {
        const presetItems = presetCatalogFor(id);
        setPresetId(id);
        setDraft(channel);
        setCatalog(presetItems);
        setSourceCatalogIds(new Set(presetItems.map((item) => item.id)));
        setEditingManualId(null);
        setManualName("");
        setManualCapability(undefined);
        setManualTypeInvalid(false);
        setUrlSanitizedHint(false);
        setCatalogRead(false);
        setAdvanced(false);
        setError("");
        setNotice("");
        const fields = connectionRef.current?.querySelector<HTMLElement>(".model-service-fields");
        if (fields) fields.scrollTop = 0;
    };
    const choosePreset = (id: ModelServicePresetId) => startService(id, createServicePresetChannel(id, draft.id, protocols));
    const choosePluginService = (service: ModelProtocolDefinition) => startService("compatible", createPluginServiceChannel(service, draft.id));
    const chooseVendor = (preset: VendorPreset) => startService("compatible", createVendorPresetChannel(preset, draft.id));
    const validateConnection = (requireCredential = true, channel: ModelChannel = draft) => {
        const problem = serviceConnectionError(channel, { protocols, requireCredential }) || validateChannelHeaders(channel.headers);
        if (problem) setError(problem);
        return !problem;
    };
    const applyCatalog = (result: ChannelModelFetchResult, sourceChannel: ModelChannel) => {
        const byId = new Map(catalog.map((item) => [item.id, item]));
        for (const item of result.catalog) byId.set(item.id, item);
        for (const id of result.models) if (!byId.has(id)) byId.set(id, { id });
        const fetchedIds = new Set([...result.models, ...result.catalog.map((item) => item.id)]);
        setSourceCatalogIds((current) => new Set([...current, ...fetchedIds]));
        const next = [...byId.values()];
        const profiles = next.map((item) => serviceModelProfile(sourceChannel, item, protocols));
        // Catalog refresh enriches new entries; explicitly configured profiles win.
        const enriched = mergeFetchedChannelModelProfiles({ ...sourceChannel, modelProfiles: [] }, result.catalog);
        const existingByModel = new Map((sourceChannel.modelProfiles ?? []).map((item) => [item.model, item]));
        setDraft((current) => ({ ...current, modelProfiles: profiles.map((profile) => {
            if (protocols.some((item) => item.value === profile.protocol && item.module)) return profile;
            const previous = existingByModel.get(profile.model);
            const metadata = enriched.find((item) => item.model === profile.model);
            if (!metadata) return profile;
            const mediaFields = {
                mediaCapabilities: metadata.mediaCapabilities,
                mediaCapabilitiesVersion: metadata.mediaCapabilitiesVersion,
                mediaProtocolVersion: metadata.mediaProtocolVersion,
            };
            const capabilityMeta = {
                ...(metadata.inputModalities?.length && !previous?.inputModalities?.length ? { inputModalities: metadata.inputModalities } : {}),
                ...(metadata.reasoningEfforts?.length && !previous?.reasoningEfforts?.length ? { reasoningEfforts: metadata.reasoningEfforts } : {}),
                ...(metadata.supportedEndpointTypes?.length && !previous?.supportedEndpointTypes?.length ? { supportedEndpointTypes: metadata.supportedEndpointTypes } : {}),
            };
            const isTranscriptionOnly = !metadata.capability && Boolean(metadata.supportedEndpointTypes?.some((ep) => {
                const n = ep.trim().toLowerCase();
                return n === "audio.transcriptions" || n === "audio-transcriptions" || n === "transcriptions";
            }));
            if (isTranscriptionOnly) {
                return { ...profile, capability: metadata.capability, protocol: undefined, ...capabilityMeta };
            }
            if (!metadata.capability && metadata.mediaCapabilities) {
                return { ...profile, capability: metadata.capability, protocol: undefined, ...mediaFields, ...capabilityMeta };
            }
            const nextProfile = metadata.mediaProtocolVersion === "managed-media-v1" || metadata.mediaCapabilities
                ? { ...profile, ...mediaFields, ...capabilityMeta }
                : { ...profile, ...capabilityMeta };
            if (!metadata.capabilityConfig) return nextProfile;
            if (previous && (hasUserModelCapability(previous) || previous.capabilityConfig) && previous.capability === profile.capability && !metadata.imageCapabilitiesVersion && !metadata.videoCapabilitiesVersion) return nextProfile;
            return { ...nextProfile, capabilityConfig: metadata.capabilityConfig };
        }) }));
        setCatalog(next);
        setCatalogRead(true);
        setNotice(result.models.length ? "" : qisiBrowser ? "密钥已连接，当前账号没有可用模型。请联系管理员核对模型权限。" : "服务没有返回模型，在下面填写模型 ID 再点「添加」。");
        setStep(1);
    };
    const stopCatalogRead = () => {
        const request = catalogRequest.current;
        if (!request) return;
        catalogRequest.current = null;
        request.abort();
        setBusy(false);
        setNotice("已停止读取，原有配置不变。");
    };
    const fetchModels = async () => {
        if (isTopazUpscaleChannel(draft)) return;
        const cleaned = sanitizeDraftConnection(draft);
        if (!validateConnection(true, cleaned)) return;
        catalogRequest.current?.abort();
        const request = new AbortController();
        catalogRequest.current = request;
        setBusy(true);
        setError("");
        setNotice("");
        try {
            const result = await fetchChannelModels(cleaned, true, request.signal);
            if (alive.current && !request.signal.aborted) applyCatalog(result, cleaned);
        } catch (failure) {
            if (alive.current && !request.signal.aborted) {
                setError(getTransportFailureKind(failure) === "timeout" ? "读取模型目录超时，请检查地址和网络后重试" : failure instanceof Error ? failure.message : "读取模型失败");
                // 第二步没有「手动添加模型」按钮，只有下方的模型 ID 输入框；提示要跟着当前步骤走。
                setNotice(qisiBrowser ? "" : servicePresetFor(cleaned) === "ark"
                    ? `火山方舟不提供 OpenAI 格式的模型目录，${step === 0 ? "点「手动添加模型」" : "在下面填写模型 ID"}手动填写。`
                    : `读不到模型目录时仍可手动添加模型 ID，${step === 0 ? "点「手动添加模型」" : "在下面填写"}继续；生成仍需要正确的服务地址、凭证和接口格式。`);
            }
        } finally {
            if (catalogRequest.current === request) {
                catalogRequest.current = null;
                if (alive.current) setBusy(false);
            }
        }
    };
    const withSiblingProtocol = (channel: ModelChannel, profile: NonNullable<ModelChannel["modelProfiles"]>[number]): NonNullable<ModelChannel["modelProfiles"]>[number] => {
        if (profile.protocol) return profile;
        const selected = new Set(channel.models);
        const siblingProtocols = [...new Set(
            (channel.modelProfiles || [])
                .filter((item) => item.model !== profile.model && selected.has(item.model) && item.capability === profile.capability && item.protocol && item.protocol !== "full-video")
                .map((item) => item.protocol!),
        )];
        if (siblingProtocols.length !== 1) return profile;
        const definition = protocols.find((item) => item.value === siblingProtocols[0] && item.capability === profile.capability && item.enabled !== false);
        if (!definition) return profile;
        return {
            ...profile,
            protocol: definition.value,
            authType: definition.authType,
            ...capabilityForAssignedProtocol(profile, definition.value, protocols, { keepNonMediaExisting: true }),
        };
    };
    const changeModelCapability = (id: string, capability: ModelCapability) => {
        const existingItem = catalog.find((candidate) => candidate.id === id) || { id };
        const nextItem: ChannelModelCatalogItem = { ...existingItem, modelType: capability };
        const profile = withSiblingProtocol(draft, serviceModelProfile(draft, nextItem, protocols, capability));
        setCatalog((current) => current.some((item) => item.id === id) ? current.map((item) => item.id === id ? nextItem : item) : [...current, nextItem]);
        setDraft((current) => ({ ...current, modelProfiles: [...(current.modelProfiles || []).filter((p) => p.model !== id), profile] }));
        setError("");
    };
    const toggleModel = (id: string, enabled: boolean) => {
        const item = catalog.find((candidate) => candidate.id === id) || { id };
        const profile = withSiblingProtocol(draft, serviceModelProfile(draft, item, protocols));
        setDraft((current) => ({ ...current, models: enabled ? [...new Set([...current.models, id])] : current.models.filter((model) => model !== id), modelProfiles: [...(current.modelProfiles || []).filter((p) => p.model !== id), profile] }));
        setError("");
    };
    const openModelProtocolConfig = (id: string) => {
        setEditingCapabilities(true);
        setFocusModel((current) => ({ model: id, token: (current?.token || 0) + 1 }));
    };
    const bulkToggleModels = (ids: string[], enabled: boolean) => {
        if (!ids.length) return;
        const idSet = new Set(ids);
        const catalogById = new Map(catalog.map((candidate) => [candidate.id, candidate]));
        setDraft((current) => {
            const nextModels = enabled
                ? [...new Set([...current.models, ...ids])]
                : current.models.filter((model) => !idSet.has(model));
            const byModel = new Map((current.modelProfiles || []).map((item) => [item.model, item]));
            if (enabled) {
                for (const id of ids) {
                    const item = catalogById.get(id) || { id };
                    const profile = withSiblingProtocol(current, serviceModelProfile(current, item, protocols));
                    byModel.set(id, profile);
                }
            }
            return { ...current, models: nextModels, modelProfiles: [...byModel.values()] };
        });
        setError("");
    };
    const startEditManual = (id: string) => {
        const item = catalog.find((candidate) => candidate.id === id) || { id };
        const profile = serviceModelProfile(draft, item, protocols);
        setEditingManualId(id);
        setManualName(id);
        setManualCapability(profile.capability);
        setManualTypeInvalid(false);
        setError("");
    };
    const cancelEditManual = () => {
        setEditingManualId(null);
        setManualName("");
        setManualCapability(undefined);
        setManualTypeInvalid(false);
        setError("");
    };
    const removeManualModel = (id: string) => {
        const next = removeManualModelEntry(draft, catalog, id);
        setCatalog(next.catalog);
        setDraft(next.channel);
        if (editingManualId === id) {
            setEditingManualId(null);
            setManualName("");
            setManualCapability(undefined);
            setManualTypeInvalid(false);
        }
        if (focusModel?.model === id) setFocusModel(null);
        setError("");
    };
    const submitManual = () => {
        const id = manualName.trim();
        if (!id) return;
        if (!manualCapability) {
            setManualTypeInvalid(true);
            setError(editingManualId ? "请先选择模型类型，再保存修改" : "请先选择模型类型，再点「添加」");
            return;
        }
        setManualTypeInvalid(false);
        if (editingManualId !== null) {
            const updated = updateManualModelEntry({
                channel: draft,
                catalog,
                previousId: editingManualId,
                nextId: id,
                capability: manualCapability,
                protocols,
                withSiblingProtocol,
            });
            if (updated.error) { setError(updated.error); return; }
            setCatalog(updated.catalog);
            setDraft(updated.channel);
            if (focusModel?.model === editingManualId) setFocusModel({ model: id, token: focusModel.token + 1 });
            setEditingManualId(null);
            setManualName("");
            setManualCapability(undefined);
            setError("");
            return;
        }
        const existingItem = catalog.find((candidate) => candidate.id === id);
        const existingCapability = existingItem ? serviceModelProfile(draft, existingItem, protocols).capability : undefined;
        if (draft.models.includes(id) && existingCapability === manualCapability) { setError("这个模型已在列表中"); return; }
        const nextItem: ChannelModelCatalogItem = { ...(existingItem || { id }), modelType: manualCapability };
        const profile = withSiblingProtocol(draft, serviceModelProfile(draft, nextItem, protocols, manualCapability));
        setCatalog((current) => current.some((item) => item.id === id) ? current.map((item) => item.id === id ? nextItem : item) : [...current, nextItem]);
        setDraft((current) => ({ ...current, models: current.models.includes(id) ? current.models : [...current.models, id], modelProfiles: [...(current.modelProfiles || []).filter((p) => p.model !== id), profile] }));
        setManualName("");
        setManualCapability(undefined);
        setError("");
    };
    const save = async () => {
        const cleaned = sanitizeDraftConnection(draft);
        if (!validateConnection(true, cleaned)) { setStep(0); return; }
        if (!cleaned.models.length) { setError("请至少选择或添加一个模型"); return; }
        const isTranscriptionOnlyProfile = (profile?: NonNullable<ModelChannel["modelProfiles"]>[number]) =>
            Boolean(profile && !profile.capability && profile.supportedEndpointTypes?.some((ep: string) => {
                const n = ep.trim().toLowerCase();
                return n === "audio.transcriptions" || n === "audio-transcriptions" || n === "transcriptions";
            }));
        const selectedProfiles = isTopazUpscaleChannel(cleaned)
            ? cleaned.modelProfiles || []
            : cleaned.models.map((id) => {
                  const existingProfile = cleaned.modelProfiles?.find((item) => item.model === id);
                  if (existingProfile?.mediaProtocolVersion === "managed-media-v1" && !existingProfile.capability) {
                      return existingProfile;
                  }
                  if (isTranscriptionOnlyProfile(existingProfile)) {
                      return existingProfile!;
                  }
                  const resolved = withSiblingProtocol(cleaned, serviceModelProfile(cleaned, catalog.find((item) => item.id === id) || { id }, protocols));
                  const preserved = {
                      ...resolved,
                      ...(existingProfile?.inputModalities?.length && !resolved.inputModalities?.length ? { inputModalities: existingProfile.inputModalities } : {}),
                      ...(existingProfile?.reasoningEfforts?.length && !resolved.reasoningEfforts?.length ? { reasoningEfforts: existingProfile.reasoningEfforts } : {}),
                      ...(existingProfile?.supportedEndpointTypes?.length && !resolved.supportedEndpointTypes?.length ? { supportedEndpointTypes: existingProfile.supportedEndpointTypes } : {}),
                  };
                  return existingProfile?.mediaProtocolVersion === "managed-media-v1"
                      ? {
                            ...preserved,
                            mediaCapabilities: existingProfile.mediaCapabilities,
                            mediaCapabilitiesVersion: existingProfile.mediaCapabilitiesVersion,
                            mediaProtocolVersion: existingProfile.mediaProtocolVersion,
                        }
                      : preserved;
              });
        const selectedIds = new Set(selectedProfiles.map((profile) => profile.model));
        const preservedDedicatedTools = isTopazUpscaleChannel(cleaned)
            ? []
            : (cleaned.modelProfiles || []).filter(
                  (profile) => !selectedIds.has(profile.model) && !profile.capability && profile.mediaProtocolVersion === "managed-media-v1" && Boolean(profile.mediaCapabilitiesVersion?.trim()),
              );
        const profiles = [...selectedProfiles, ...preservedDedicatedTools];
        const missing = profiles.find((profile) => !profile.protocol && profile.mediaProtocolVersion !== "managed-media-v1" && !isTranscriptionOnlyProfile(profile));
        if (missing) {
            setError(`${missing.model} 还需要选择接口格式，请打开高级模型设置`);
            openModelProtocolConfig(missing.model);
            return;
        }
        // 没单独配置协议的模型会在上面补成预设协议，所以凭证要按真正提交的 profiles 再查一次，
        // 否则「旧连接里的文本模型 + Agent Plan 视频模型」这种混用会被漏过去。
        if (!validateConnection(true, { ...cleaned, modelProfiles: profiles })) { setStep(0); return; }
        setBusy(true);
        setSaving(true);
        setError("");
        const normalizedBaseUrl = normalizeChannelBaseUrl(cleaned.baseUrl);
        const resolvedName = cleaned.name.trim() || suggestChannelNameFromBaseUrl(normalizedBaseUrl) || "我的模型服务";
        try {
            await onSave({ ...cleaned, name: resolvedName, baseUrl: normalizedBaseUrl, apiKey: cleaned.apiKey.trim(), secretKey: cleaned.secretKey?.trim(), modelProfiles: profiles });
            onClose();
        } catch (failure) { setError(failure instanceof Error ? failure.message : "保存失败，请重试"); }
        finally { if (alive.current) { setBusy(false); setSaving(false); } }
    };
    const missingProtocolModels = isTopazUpscaleChannel(draft)
        ? []
        : draft.models.filter((id) => {
              const existingProfile = draft.modelProfiles?.find((item) => item.model === id);
              if (existingProfile?.mediaProtocolVersion === "managed-media-v1") return false;
              if (existingProfile && !existingProfile.capability && existingProfile.supportedEndpointTypes?.some((ep) => {
                  const n = ep.trim().toLowerCase();
                  return n === "audio.transcriptions" || n === "audio-transcriptions" || n === "transcriptions";
              })) return false;
              return !withSiblingProtocol(draft, serviceModelProfile(draft, catalog.find((item) => item.id === id) || { id }, protocols)).protocol;
          });
    const missingProtocolIds = new Set(missingProtocolModels);
    const suggestedName = suggestChannelNameFromBaseUrl(draft.baseUrl);
    const channelDisplayName = draft.name.trim() || suggestedName || "我的模型服务";
    if (isTopazUpscaleChannel(draft)) return <AppModal open centered width={520} title="fal · Topaz 专用超分" footer={null} closable={!saving} keyboard={!saving} mask={{ closable: false }} onCancel={onClose}>
        <Form data-model-service-editor layout="vertical" requiredMark={false} disabled={saving} className="pt-2" onFinish={() => void save()}>
            <p className="mb-4 text-sm text-foreground/65">从图片或视频节点上方的「AI超分」使用。</p>
            <Form.Item label="渠道名称"><Input aria-label="渠道名称" value={draft.name} onChange={event => patch({ name: event.target.value })} /></Form.Item>
            <Form.Item label="API Key"><Input.Password prefix={<KeyRound size={15} />} aria-label="API Key" autoComplete="new-password" placeholder={draft.hasApiKey ? "已保存密钥；填写以替换" : "粘贴 fal API Key"} value={draft.apiKey} onChange={event => patch({ apiKey: event.target.value })} /></Form.Item>
            <Form.Item label="服务地址"><Input aria-label="服务地址" value={draft.baseUrl} onChange={event => patch({ baseUrl: event.target.value })} /></Form.Item>
            <p className="mb-4 text-sm text-foreground/65">已配置 {draft.models.length} 个超分接口</p>
            {error ? <Alert className="mb-4" type="error" title={error} /> : null}
            <div className="flex justify-end gap-2"><Button onClick={onClose}>取消</Button><Button type="primary" htmlType="submit" loading={saving}>保存</Button></div>
        </Form>
    </AppModal>;
    const initialPresetId = initial ? servicePresetFor(initial) : undefined;
    const partnerList = browser ? [] : partnerServicePresets(initialPresetId);
    const standardList = standardServicePresets().filter(item => !browser || item.apiFormat === "likeai");
    const selectedPreset = MODEL_SERVICE_PRESETS.find((item) => item.id === presetId) ?? standardList[0];
    const presetWebsite = selectedPreset.website;
    const pluginServiceList = pluginServices(protocols);
    const pluginService = pluginServiceList.find((item) => item.value === draft.interfaceType);
    const vendorList = vendorPresets(protocols);
    const vendor = !pluginService && presetId === "compatible" ? vendorPresetFor(draft, vendorList) : undefined;
    const builtinReady = !isBuiltinPresetService(presetId) || builtinProtocolsAvailable(presetId, protocols);
    const builtinPluginWarning = isBuiltinPresetService(presetId) && !protocolLoading && !builtinReady
        ? `请先在左侧「插件」中心启用 ${selectedPreset.name} 插件，再使用预置模型与协议。`
        : "";
    const partnerSyncIssues = !initial ? livePartnerSyncIssues() : [];
    const partnerSyncWarning = partnerSyncIssues.length > 0
        ? partnerSyncIssues.map((item) => `${item.name}：${item.error}`).join("；")
        : "";
    const qisiBrowser = browser && presetId === "qisi-api";
    const readingQisi = qisiBrowser && busy && !saving;
    const activeKeysUrl = qisiBrowser ? QISI_API_CONSOLE_URL + "keys" : !pluginService && !vendor ? presetKeysUrl(presetId) : undefined;
    const activePromoText = !pluginService && !vendor ? presetPromoText(presetId) : undefined;
    const activePartnerIdsKey = partnerList.map((item) => item.id).join(",");

    useEffect(() => {
        if (!initial && activePartnerIdsKey) {
            markPartnersNoticed(activePartnerIdsKey.split(","));
        }
    }, [initial, activePartnerIdsKey]);

    const openPartnerKeysPage = (event: React.MouseEvent<HTMLAnchorElement>) => {
        const targetUrl = event.currentTarget.href;
        const desktopOpen = isDesktopShellOrigin() ? getDesktopAppBinding()?.OpenPartnerKeysURL : undefined;
        if (desktopOpen) {
            event.preventDefault();
            void desktopOpen(presetPluginId(presetId) || presetId).catch(() => {
                if (window.runtime?.BrowserOpenURL && targetUrl) {
                    window.runtime.BrowserOpenURL(targetUrl);
                } else if (targetUrl) {
                    window.open(targetUrl, "_blank", "noopener,noreferrer");
                }
            });
            return;
        }
        if (window.runtime?.BrowserOpenURL && targetUrl) {
            event.preventDefault();
            window.runtime.BrowserOpenURL(targetUrl);
        }
    };

    return <AppModal open centered width={1000} flush footer={null} title={null} closable={!saving} keyboard={!saving} mask={{ closable: false }} onCancel={() => { catalogRequest.current?.abort(); onClose(); }} rootClassName={step === 0 ? "model-service-modal model-service-connection-modal" : "model-service-modal"}>
        <div className="model-service-header" data-model-service-editor>
            <h2>{initial ? `管理 ${initial.name}` : "连接你的模型服务"}</h2>
            <ol className="model-service-steps" aria-label="接入步骤">
                <li aria-current={step === 0 ? "step" : undefined}><span>{step > 0 ? <Check size={13} /> : "1"}</span>连接服务</li>
                <li aria-current={step === 1 ? "step" : undefined}><span>2</span>选择模型</li>
            </ol>
        </div>
        <div className="model-service-body" aria-busy={busy} inert={busy}>
            {step === 0 ? <div ref={connectionRef} className="model-service-connection">
                <aside className="model-service-providers thin-scrollbar" aria-label="选择服务商">
                    {partnerList.length > 0 && <>
                        <p className="model-service-section-label">合作伙伴</p>
                        {partnerList.map((preset) => {
                            const selected = !pluginService && !vendor && presetId === preset.id;
                            return <button key={preset.id} type="button" disabled={busy || Boolean(initial)} aria-pressed={selected} className="model-service-provider" onClick={() => choosePreset(preset.id)}>
                                <ModelLogo icon={preset.icon} size={24} />
                                <span>{preset.name}</span>
                                {selected && <Check className="model-service-provider-check" size={15} aria-hidden />}
                            </button>;
                        })}
                    </>}
                    <p className="model-service-section-label">{partnerList.length > 0 ? "通用与直连" : "选择服务商"}</p>
                    {standardList.map((preset) => {
                        const selected = !pluginService && !vendor && presetId === preset.id;
                        return <button key={preset.id} type="button" disabled={busy || Boolean(initial)} aria-pressed={selected} className="model-service-provider" onClick={() => choosePreset(preset.id)}>
                            <ModelLogo icon={preset.icon} size={24} />
                            <span>{preset.name}</span>
                            {selected && <Check className="model-service-provider-check" size={15} aria-hidden />}
                        </button>;
                    })}
                    {!browser && (vendorList.length > 0 || pluginServiceList.length > 0) && <div className="model-service-vendors" role="group" aria-label="其他服务商">
                        <button type="button" className="model-service-more" aria-expanded={moreVendors} onClick={() => setMoreVendors(!moreVendors)}>更多服务商<ChevronDown size={14} /></button>
                        {moreVendors && <div className="model-service-vendor-list">
                            {vendorList.map((preset) => {
                                const selected = vendor?.id === preset.id;
                                return <button key={preset.id} type="button" disabled={busy || Boolean(initial)} aria-pressed={selected} className="model-service-vendor" onClick={() => chooseVendor(preset)}>
                                    <span>{preset.label}</span>{selected && <Check size={14} />}
                                </button>;
                            })}
                            {pluginServiceList.map((service) => {
                                const selected = pluginService?.value === service.value;
                                return <button key={service.value} type="button" disabled={busy || Boolean(initial)} aria-pressed={selected} className="model-service-vendor" onClick={() => choosePluginService(service)}>
                                    <span>{service.label}</span>{selected && <Check size={14} />}
                                </button>;
                            })}
                        </div>}
                    </div>}
                </aside>
                <Form layout="vertical" requiredMark={false} className="model-service-fields thin-scrollbar" disabled={busy} onFinish={() => void fetchModels()}>
                    <div className="model-service-form-title">{vendor ? <><ModelLogo size={28} /><div><h3>{vendor.label}</h3><p>填写 API Key 后读取模型。</p></div></> : pluginService ? <><ModelLogo size={28} /><div><h3>{pluginService.label}</h3><p>由插件接入。填好连接信息后，读取或手动添加这个服务能用的模型。</p></div></> : <><ModelLogo key={selectedPreset.icon} icon={selectedPreset.icon} size={28} /><div><h3>
                        {presetWebsite ? <a
                            className="model-service-provider-website"
                            href={presetWebsite}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={openPartnerKeysPage}
                        >{selectedPreset.name}</a> : selectedPreset.name}
                    </h3>{presetId === "compatible" && <p>填入接口地址和 API Key，点击「读取模型」就能勾选使用（兼容性以第三方服务商为准）。</p>}{builtinPresetIntro(presetId) && <p>{builtinPresetIntro(presetId)}</p>}{activePromoText && <p>{activePromoText}</p>}{isBuiltinPresetService(presetId) && <p>已预置 {presetModelCount(presetId)} 款{builtinPresetDescription(presetId)}模型及协议，填写 API Key 后可直接「一键保存并启用」，或点「读取模型」拉取在线目录</p>}</div></>}</div>
                    <Form.Item
                        label="服务地址"
                        help={qisiBrowser ? undefined : urlSanitizedHint ? "已自动整理为基础地址，可直接读取模型。" : "直接粘贴服务商提供的接口地址，多粘了 /chat/completions 或 /models 也会自动整理。"}
                    >
                        <Input
                            aria-label="服务地址"
                            readOnly={qisiBrowser}
                            inputMode="url"
                            placeholder="https://api.example.com/v1"
                            value={draft.baseUrl}
                            onChange={(event) => patch({ baseUrl: event.target.value })}
                            onBlur={() => { sanitizeDraftConnection(draft); }}
                        />
                    </Form.Item>
                    <Form.Item className={activeKeysUrl ? "model-service-key-item" : undefined} label={activeKeysUrl ? <span className="model-service-key-label"><span>{credential.apiKeyLabel}</span><a href={activeKeysUrl} target="_blank" rel="noopener noreferrer" className="model-service-key-link" onClick={openPartnerKeysPage}>获取 API Key<ExternalLink size={12} aria-hidden /></a></span> : credential.apiKeyLabel} help={qisiBrowser ? "请填写自己的 qisi API 密钥。" : likeAITransportHelp(draft.baseUrl, !isBrowserWorkspace()) || credential.apiKeyHelp}><Input.Password prefix={<KeyRound size={15} aria-hidden />} aria-label={credential.apiKeyLabel} autoComplete="new-password" placeholder={credential.apiKeyPlaceholder} value={draft.apiKey} onChange={(event) => patch({ apiKey: event.target.value })} /></Form.Item>
                    <Form.Item label={<span className="model-service-optional-label"><span>连接名称</span><small>选填</small></span>}><Input aria-label="连接名称" placeholder={suggestedName || "例如：我的创作账号"} value={draft.name} onChange={(event) => patch({ name: event.target.value })} /></Form.Item>
                    {!qisiBrowser && <button type="button" className="model-service-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}><Settings2 size={15} aria-hidden />高级设置<ChevronDown size={14} aria-hidden /></button>}
                    {!qisiBrowser && advanced && <div className="model-service-advanced-fields">
                        <p className="model-service-advanced-tip">若服务不带 /v1 版本前缀，可在上方服务地址末尾加 <code>#</code>（例如 <code>http://127.0.0.1:8080#</code>）。</p>
                        <Form.Item label="素材服务地址（可选）" help="公网素材域名使用 HTTPS。本机、局域网或 CGNAT 可填写 HTTP，并可带端口。留空时只接受与 API 同主机的素材。"><Input aria-label="素材服务地址" inputMode="url" placeholder="https://assets.example.com" value={draft.referenceAssetOrigin || ""} onChange={(event) => patch({ referenceAssetOrigin: event.target.value })} /></Form.Item>
                        {!browser && !pluginService && <Form.Item label="目录接口格式"><Select aria-label="目录接口格式" value={draft.apiFormat} options={[{ value: "likeai", label: "qisi API / LikeAI" }, { value: "openai", label: "OpenAI 兼容" }, { value: "gemini", label: "Gemini 原生" }]} onChange={(apiFormat) => patch({ apiFormat })} /></Form.Item>}
                        <Form.Item label={credential.secretKeyRequired ? `${credential.secretKeyLabel} · 必填` : "Secret Key（按需填写）"} help={credential.secretKeyHelp}><Input.Password aria-label={credential.secretKeyLabel} autoComplete="new-password" placeholder={credential.secretKeyRequired ? "粘贴 Secret Key" : ""} value={draft.secretKey} onChange={(event) => patch({ secretKey: event.target.value })} /></Form.Item>
                        <ChannelHeadersEditor value={draft.headers} onChange={(headers) => patch({ headers })} />
                    </div>}
                    {!pluginService && !qisiBrowser && <ChannelRequestAddressBlocks channel={draft} />}
                    <div className="model-service-note"><ShieldCheck size={16} aria-hidden /><p>{qisiBrowser ? <>密钥保存在本机。<a href={QISI_API_CONSOLE_URL + "wallet"} target="_blank" rel="noopener noreferrer" className="underline">查看 qisi API 余额</a></> : "密钥保存在这台设备上。生成费用由服务商结算。"}</p></div>
                </Form>
            </div> : (
                <ModelServiceCatalogStep
                    draft={draft}
                    channelDisplayName={channelDisplayName}
                    catalog={catalog}
                    sourceCatalogIds={sourceCatalogIds}
                    catalogRead={catalogRead}
                    protocols={protocols}
                    protocolLoading={protocolLoading}
                    busy={busy}
                    missingProtocolIds={missingProtocolIds}
                    receipts={receipts}
                    manualName={manualName}
                    manualCapability={manualCapability}
                    manualTypeInvalid={manualTypeInvalid}
                    editingManualId={editingManualId}
                    editingCapabilities={editingCapabilities}
                    focusModel={focusModel}
                    onFetchModels={() => void fetchModels()}
                    onToggleModel={toggleModel}
                    onBulkToggleModels={bulkToggleModels}
                    onChangeModelCapability={changeModelCapability}
                    onConfigureModel={openModelProtocolConfig}
                    onManualNameChange={(value) => { setManualName(value); if (!value.trim()) setManualTypeInvalid(false); }}
                    onManualCapabilityChange={(value) => { setManualCapability(value); setManualTypeInvalid(false); setError(""); }}
                    onSubmitManual={submitManual}
                    onStartEditManual={startEditManual}
                    onCancelEditManual={cancelEditManual}
                    onRemoveManualModel={removeManualModel}
                    onToggleEditingCapabilities={() => setEditingCapabilities((current) => !current)}
                    onUpdateModelProfiles={(modelProfiles) => setDraft((current) => ({ ...current, modelProfiles }))}
                />
            )}
        </div>
        {/* 提示放在滚动区外面：表单长的时候，滚到底部才看到的错误等于没提示。 */}
        {(error || notice || credential.conflict || builtinPluginWarning || partnerSyncWarning) && <div className="model-service-feedback">
            {/* 凭证混用不等到点按钮才说：选完模型就应该看到要拆连接。 */}
            {(error || credential.conflict) && <Alert type="error" showIcon title={error || credential.conflict} />}
            {builtinPluginWarning && <Alert type="warning" showIcon title={builtinPluginWarning} />}
            {partnerSyncWarning && <Alert type="warning" showIcon title={partnerSyncWarning} />}
            {notice && (
                <Alert
                    type="info"
                    showIcon
                    title={notice}
                    action={step === 0 && error && !qisiBrowser ? (
                        <Button
                            size="small"
                            disabled={busy}
                            onClick={() => {
                                const cleaned = sanitizeDraftConnection(draft);
                                if (validateConnection(false, cleaned)) {
                                    setNotice("");
                                    setError("");
                                    setStep(1);
                                }
                            }}
                        >
                            直接手动添加
                        </Button>
                    ) : undefined}
                />
            )}
        </div>}
        <div className="model-service-footer">
            {readingQisi && <QisiCatalogProgress onStop={stopCatalogRead} />}
            {!readingQisi && step === 1 && (
                missingProtocolModels.length > 0 ? (
                    <button
                        type="button"
                        className="model-service-footer-warning"
                        onClick={() => openModelProtocolConfig(missingProtocolModels[0]!)}
                    >
                        还有 {missingProtocolModels.length} 个模型需选择接口格式，点击配置
                    </button>
                ) : (
                    <span>保存后，可在创作页选择这些模型</span>
                )
            )}
            {!readingQisi && <div>
                {step === 0 ? (
                    <>
                        {!qisiBrowser && <Button
                            disabled={busy}
                            onClick={() => {
                                const cleaned = sanitizeDraftConnection(draft);
                                if (validateConnection(false, cleaned)) {
                                    setNotice("");
                                    setError("");
                                    setStep(1);
                                }
                            }}
                        >
                            {isBuiltinPresetService(presetId) ? `查看预置模型 (${draft.models.length})` : "手动添加模型"}
                        </Button>}
                        {isBuiltinPresetService(presetId) && (
                            <Button
                                disabled={busy || protocolLoading || !draft.models.length || !builtinReady}
                                icon={<Check size={15} aria-hidden />}
                                onClick={() => void save()}
                            >
                                一键保存并启用
                            </Button>
                        )}
                        <Button type="primary" loading={busy} disabled={protocolLoading} onClick={() => void fetchModels()}>
                            读取模型
                        </Button>
                    </>
                ) : (
                    <>
                        <Button disabled={busy} icon={<ArrowLeft size={15} aria-hidden />} onClick={() => { setStep(0); setError(""); }}>
                            连接信息
                        </Button>
                        <Button type="primary" loading={busy} disabled={!draft.models.length || protocolLoading} icon={<Check size={15} aria-hidden />} onClick={() => void save()}>
                            保存并使用
                        </Button>
                    </>
                )}
            </div>}
        </div>
    </AppModal>;
}
