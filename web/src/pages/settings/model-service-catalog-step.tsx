import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Segmented, Select, Spin, type RefSelectProps } from "antd";
import { AlertCircle, ChevronDown, Pencil, Plus, RefreshCw, Search, Settings2, Trash2 } from "lucide-react";
import type { ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { isDedicatedMediaToolCapability, type MediaCapabilities } from "@/lib/media-capabilities";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { CAPABILITY_LABELS, serviceModelProfile } from "@/lib/model-service-presets";
import type { ModelCapability, ModelChannel } from "@/stores/use-config-store";
import { currentModelConnectionReceipt, type ModelConnectionReceipt } from "@/stores/use-model-connection-tests";
import { ChannelModelSettings } from "./channel-model-settings";

const CAPABILITY_OPTIONS = Object.entries(CAPABILITY_LABELS).map(([value, label]) => ({ value, label }));

export type ModelServiceCatalogStepProps = {
    draft: ModelChannel;
    channelDisplayName: string;
    catalog: ChannelModelCatalogItem[];
    sourceCatalogIds: Set<string>;
    catalogRead: boolean;
    protocols: ModelProtocolDefinition[];
    protocolLoading: boolean;
    busy: boolean;
    missingProtocolIds: ReadonlySet<string>;
    receipts: Record<string, ModelConnectionReceipt>;
    manualName: string;
    manualCapability?: ModelCapability;
    manualTypeInvalid: boolean;
    editingManualId: string | null;
    editingCapabilities: boolean;
    focusModel: { model: string; token: number } | null;
    onFetchModels: () => void;
    onToggleModel: (id: string, enabled: boolean) => void;
    onBulkToggleModels: (ids: string[], enabled: boolean) => void;
    onChangeModelCapability: (id: string, capability: ModelCapability) => void;
    onConfigureModel: (id: string) => void;
    onManualNameChange: (value: string) => void;
    onManualCapabilityChange: (value: ModelCapability) => void;
    onSubmitManual: () => void;
    onStartEditManual: (id: string) => void;
    onCancelEditManual: () => void;
    onRemoveManualModel: (id: string) => void;
    onToggleEditingCapabilities: () => void;
    onUpdateModelProfiles: (profiles: NonNullable<ModelChannel["modelProfiles"]>) => void;
};

export function ModelServiceCatalogStep({
    draft,
    channelDisplayName,
    catalog,
    sourceCatalogIds,
    catalogRead,
    protocols,
    protocolLoading,
    busy,
    missingProtocolIds,
    receipts,
    manualName,
    manualCapability,
    manualTypeInvalid,
    editingManualId,
    editingCapabilities,
    focusModel,
    onFetchModels,
    onToggleModel,
    onBulkToggleModels,
    onChangeModelCapability,
    onConfigureModel,
    onManualNameChange,
    onManualCapabilityChange,
    onSubmitManual,
    onStartEditManual,
    onCancelEditManual,
    onRemoveManualModel,
    onToggleEditingCapabilities,
    onUpdateModelProfiles,
}: ModelServiceCatalogStepProps) {
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState("all");
    const [onlySelected, setOnlySelected] = useState(false);
    const manualTypeRef = useRef<RefSelectProps | null>(null);

    useEffect(() => {
        if (manualTypeInvalid) manualTypeRef.current?.focus();
    }, [manualTypeInvalid]);

    useEffect(() => {
        if (onlySelected && draft.models.length === 0) setOnlySelected(false);
    }, [onlySelected, draft.models.length]);

    const specializedLabelFor = (item: ChannelModelCatalogItem): string => {
        const existing = draft.modelProfiles?.find((p) => p.model === item.id);
        const mediaCaps = (existing?.mediaCapabilities ?? item.mediaCapabilities) as MediaCapabilities | undefined;
        if (mediaCaps && isDedicatedMediaToolCapability(mediaCaps)) {
            if (mediaCaps.upscale) return "AI 超分";
            if (mediaCaps.video?.operations.length) return "视频工具";
            if (mediaCaps.audio?.operations.length) return "音频工具";
        }
        const endpoints = existing?.supportedEndpointTypes ?? item.supportedEndpointTypes;
        if (!item.modelType && !existing?.capability && endpoints?.some((ep) => {
            const n = ep.trim().toLowerCase();
            return n === "audio.transcriptions" || n === "audio-transcriptions" || n === "transcriptions";
        })) {
            return "语音转写";
        }
        return "";
    };

    const visibleModels = catalog.filter((item) => {
        if (onlySelected && !draft.models.includes(item.id)) return false;
        const profile = serviceModelProfile(draft, item, protocols);
        const specialized = specializedLabelFor(item);
        const matchesQuery = `${item.id} ${item.displayName || ""} ${specialized}`.toLowerCase().includes(query.trim().toLowerCase());
        const matchesFilter = filter === "all" || (specialized ? (filter === "audio" && (specialized === "语音转写" || specialized === "音频工具")) || (filter === "video" && (specialized === "视频工具" || specialized === "AI 超分")) || (filter === "image" && specialized === "AI 超分") : profile.capability === filter);
        return matchesQuery && matchesFilter;
    });

    const visibleIds = visibleModels.map((item) => item.id);
    const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => draft.models.includes(id));
    const hasCatalog = catalog.length > 0;
    const headerSummary = catalogRead
        ? catalog.length > 0
            ? `${channelDisplayName} · 已读取 ${catalog.length} 个模型，勾选即可使用`
            : `${channelDisplayName} · 目录已读取，但未返回模型，可直接手动添加`
        : hasCatalog
            ? `${channelDisplayName} · 勾选需要的模型，也可在下方手动补充`
            : `${channelDisplayName} · 支持读取目录或手动添加模型`;

    return (
        <div className="model-service-models">
            <div className="model-service-catalog-header">
                <div>
                    <h3>选择你要使用的模型</h3>
                    <p>{headerSummary}</p>
                </div>
                <div className="model-service-catalog-header-actions">
                    {!hasCatalog && <span className="model-service-count-plain">已选 {draft.models.length} 个</span>}
                    <Button icon={<RefreshCw size={14} aria-hidden />} loading={busy} disabled={protocolLoading} onClick={onFetchModels}>
                        读取模型
                    </Button>
                </div>
            </div>

            {hasCatalog && (
                <>
                    <Input
                        aria-label="搜索模型"
                        prefix={<Search size={15} aria-hidden />}
                        placeholder="搜索模型名称或 ID"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        allowClear
                    />
                    <div className="model-service-filter">
                        <Segmented
                            value={filter}
                            onChange={(value) => setFilter(String(value))}
                            options={[{ label: "全部", value: "all" }, ...CAPABILITY_OPTIONS]}
                        />
                        <div className="model-service-filter-meta">
                            {visibleModels.length > 1 && !onlySelected && (
                                <button
                                    type="button"
                                    className="model-service-bulk-btn"
                                    disabled={busy}
                                    onClick={() => onBulkToggleModels(visibleIds, !allVisibleSelected)}
                                >
                                    {allVisibleSelected ? "取消当前" : "全选当前"}
                                </button>
                            )}
                            <button
                                type="button"
                                className="model-service-selected-pill"
                                aria-pressed={onlySelected}
                                disabled={draft.models.length === 0 && !onlySelected}
                                onClick={() => setOnlySelected((current) => !current)}
                                title={draft.models.length > 0 ? (onlySelected ? "显示全部模型" : "只看已选模型") : undefined}
                            >
                                已选 {draft.models.length} 个
                            </button>
                        </div>
                    </div>
                </>
            )}

            <div className={`model-service-catalog thin-scrollbar${!hasCatalog ? " is-empty" : ""}`}>
                {protocolLoading ? (
                    <div className="model-service-empty"><Spin /></div>
                ) : visibleModels.length ? (
                    visibleModels.map((item) => {
                        const profile = serviceModelProfile(draft, item, protocols);
                        const receipt = currentModelConnectionReceipt(receipts, draft, item.id);
                        const displayName = item.displayName || item.id;
                        const selected = draft.models.includes(item.id);
                        const needsProtocol = selected && missingProtocolIds.has(item.id);
                        const isManualItem = !sourceCatalogIds.has(item.id);
                        const specializedLabel = specializedLabelFor(item);
                        return (
                            <label key={item.id} className={`model-service-model${selected ? " is-selected" : ""}`}>
                                <Checkbox
                                    disabled={busy}
                                    checked={selected}
                                    onChange={(event) => onToggleModel(item.id, event.target.checked)}
                                />
                                <span className="model-service-model-info">
                                    <strong>{displayName}</strong>
                                    {displayName !== item.id && <small>{item.id}</small>}
                                </span>
                                {needsProtocol && (
                                    <button
                                        type="button"
                                        className="model-service-need-protocol"
                                        disabled={busy}
                                        onClick={(event) => {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            onConfigureModel(item.id);
                                        }}
                                    >
                                        <AlertCircle size={12} aria-hidden />
                                        <span>需选接口</span>
                                    </button>
                                )}
                                <span
                                    className="model-service-kind-wrap"
                                    onClick={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                    }}
                                >
                                    {specializedLabel ? (
                                        <span className="px-2 text-xs text-[var(--user-ink-muted)]">{specializedLabel}</span>
                                    ) : (
                                        <>
                                            <span className={`model-service-cap-dot is-${profile.capability}`} aria-hidden />
                                            <Select
                                                aria-label={`${displayName} 模型类型`}
                                                className="model-service-kind"
                                                size="small"
                                                variant="borderless"
                                                popupMatchSelectWidth={false}
                                                classNames={{ popup: { root: "model-service-type-select-popup" } }}
                                                disabled={busy}
                                                value={profile.capability}
                                                options={CAPABILITY_OPTIONS}
                                                onChange={(nextCapability) => onChangeModelCapability(item.id, nextCapability)}
                                            />
                                        </>
                                    )}
                                </span>
                                {receipt && (
                                    <small
                                        className={`model-service-receipt ${receipt.success ? "is-ok" : "is-fail"}`}
                                        title={receipt.detail}
                                    >
                                        {receipt.success ? "测试通过" : "测试失败"}
                                    </small>
                                )}
                                {isManualItem && (
                                    <span
                                        className="model-service-row-actions"
                                        onClick={(event) => {
                                            event.preventDefault();
                                            event.stopPropagation();
                                        }}
                                    >
                                        <button
                                            type="button"
                                            className="model-service-icon-btn"
                                            aria-label={`修改模型 ${item.id}`}
                                            title="修改模型 ID"
                                            disabled={busy}
                                            onClick={() => onStartEditManual(item.id)}
                                        >
                                            <Pencil size={13} aria-hidden />
                                        </button>
                                        <button
                                            type="button"
                                            className="model-service-icon-btn is-danger"
                                            aria-label={`删除模型 ${item.id}`}
                                            title="删除模型"
                                            disabled={busy}
                                            onClick={() => onRemoveManualModel(item.id)}
                                        >
                                            <Trash2 size={13} aria-hidden />
                                        </button>
                                    </span>
                                )}
                            </label>
                        );
                    })
                ) : (
                    <div className="model-service-empty">
                        <Search size={22} aria-hidden />
                        <strong>
                            {onlySelected
                                ? "当前筛选下没有已选模型"
                                : query || filter !== "all"
                                    ? "没有找到匹配的模型"
                                    : "添加你的第一个模型"}
                        </strong>
                        <p>
                            {onlySelected
                                ? "取消「已选」筛选查看完整列表。"
                                : query || filter !== "all"
                                    ? "换个关键词或分类，也可以在下方直接手动添加。"
                                    : "点击右上角「读取模型」自动获取，或在下方填写准确的模型 ID。"}
                        </p>
                    </div>
                )}
            </div>

            <div className={`model-service-manual-card${editingManualId !== null ? " is-editing" : ""}`}>
                <div className="model-service-manual-label">
                    <Plus size={13} aria-hidden />
                    <span>
                        {editingManualId !== null
                            ? `修改模型 ID：${editingManualId}`
                            : hasCatalog
                                ? "列表里没有？手动补一个模型"
                                : "手动输入模型 ID 添加"}
                    </span>
                </div>
                <div className={`model-service-manual${editingManualId !== null ? " is-editing" : ""}`}>
                    <Input
                        aria-label="模型 ID"
                        placeholder={editingManualId !== null ? "修改模型 ID" : "例如：gpt-4.1、doubao-seedance-2.5"}
                        value={manualName}
                        disabled={busy}
                        onChange={(event) => onManualNameChange(event.target.value)}
                        onPressEnter={onSubmitManual}
                    />
                    <Select
                        ref={manualTypeRef}
                        aria-label="模型类型"
                        placeholder="选择类型"
                        status={manualTypeInvalid ? "error" : undefined}
                        value={manualCapability}
                        disabled={busy}
                        popupMatchSelectWidth={false}
                        classNames={{ popup: { root: "model-service-type-select-popup" } }}
                        onChange={onManualCapabilityChange}
                        options={CAPABILITY_OPTIONS}
                    />
                    <Button
                        type={editingManualId !== null ? "primary" : "default"}
                        disabled={busy || protocolLoading || !manualName.trim()}
                        onClick={onSubmitManual}
                    >
                        {editingManualId !== null ? "保存修改" : "添加"}
                    </Button>
                    {editingManualId !== null && (
                        <Button disabled={busy} onClick={onCancelEditManual}>
                            取消
                        </Button>
                    )}
                </div>
            </div>

            {draft.models.length > 0 && (
                <>
                    <button
                        type="button"
                        className="model-service-advanced"
                        aria-expanded={editingCapabilities}
                        onClick={onToggleEditingCapabilities}
                    >
                        <Settings2 size={15} aria-hidden />
                        高级模型设置与测试
                        <ChevronDown size={14} aria-hidden />
                    </button>
                    {editingCapabilities && (
                        <ChannelModelSettings
                            draft
                            channel={draft}
                            focusModel={focusModel}
                            onChange={onUpdateModelProfiles}
                        />
                    )}
                </>
            )}
        </div>
    );
}
