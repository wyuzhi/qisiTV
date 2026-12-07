import { useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select, Tabs } from "antd";
import { BookOpen, Check, ImageIcon, Lock, Plus, RefreshCw, Trash2, Unlock, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { assetFolderQueryKey, assetLibraryQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { useResolvedCanvasResourceReferences } from "@/components/canvas/use-resolved-canvas-resource-references";
import { DetailDrawer } from "@/components/ui/product/app-drawer";
import { usePersonalAssetLibrary } from "@/hooks/use-personal-asset-library";
import { buildAssetMentionReferences, buildCanvasAgentMentionReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { createClientId } from "@/lib/client-id";
import { buildEntityAssetFromBibleCharacter, buildEntityAssetFromBibleLocation, characterFromEntityCard, locationFromEntityCard } from "@/lib/creative-bible-entity-sync";
import { entityCardIsLocked, entityCategoryLabel, normalizeEntityCategory } from "@/lib/entity-card";
import {
    getCanvasCreativeBible,
    getProjectCreativeBible,
    saveCanvasCreativeBible,
    saveProjectCreativeBible,
    type CreativeBible,
    type CreativeBibleCharacter,
    type CreativeBibleLocation,
} from "@/services/api/creative-bible";
import { saveUnifiedEntityCardAsset } from "@/services/workspace-asset-repository";
import type { EntityAsset } from "@/stores/use-asset-store";
import type { CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    onClose: () => void;
    /** 传 projectId 时直接读写项目共享设定集；传 canvasId 时自动解析到所属项目或当前画布设定集。 */
    projectId?: string;
    canvasId?: string;
    nodes?: CanvasNodeData[];
    onSaved?: (bible: CreativeBible) => void;
};

type DraftState = {
    title: string;
    logline: string;
    visualStyle: string;
    colorPalette: string;
    cameraRules: string;
    taboos: string;
    characters: CreativeBibleCharacter[];
    locations: CreativeBibleLocation[];
    locked: boolean;
    lockedAt: string;
    lockNote: string;
    revision: number;
    scopeKind: "project" | "canvas";
    scopeId: string;
    shared: boolean;
};

function emptyDraft(): DraftState {
    return {
        title: "",
        logline: "",
        visualStyle: "",
        colorPalette: "",
        cameraRules: "",
        taboos: "",
        characters: [],
        locations: [],
        locked: false,
        lockedAt: "",
        lockNote: "",
        revision: 0,
        scopeKind: "canvas",
        scopeId: "",
        shared: false,
    };
}

function fromBible(bible: CreativeBible): DraftState {
    return {
        title: bible.title || "",
        logline: bible.logline || "",
        visualStyle: bible.visualStyle || "",
        colorPalette: bible.colorPalette || "",
        cameraRules: bible.cameraRules || "",
        taboos: bible.taboos || "",
        characters: Array.isArray(bible.characters) ? bible.characters : [],
        locations: Array.isArray(bible.locations) ? bible.locations : [],
        locked: bible.locked === true,
        lockedAt: bible.lockedAt || "",
        lockNote: bible.lockNote || "",
        revision: bible.revision || 0,
        scopeKind: bible.scopeKind,
        scopeId: bible.scopeId || "",
        shared: bible.shared === true,
    };
}

export function creativeBibleDraftSnapshot(draft: Pick<DraftState, "title" | "logline" | "visualStyle" | "colorPalette" | "cameraRules" | "taboos" | "lockNote" | "characters" | "locations">): string {
    return JSON.stringify({
        title: draft.title.trim(),
        logline: draft.logline.trim(),
        visualStyle: draft.visualStyle.trim(),
        colorPalette: draft.colorPalette.trim(),
        cameraRules: draft.cameraRules.trim(),
        taboos: draft.taboos.trim(),
        lockNote: draft.lockNote.trim(),
        characters: draft.characters
            .filter((item) => item.name.trim().length > 0)
            .map((item) => ({
                id: item.id.trim(),
                name: item.name.trim(),
                appearance: (item.appearance || "").trim(),
                wardrobe: (item.wardrobe || "").trim(),
                voice: (item.voice || "").trim(),
                notes: (item.notes || "").trim(),
                referenceNodeId: (item.referenceNodeId || "").trim(),
                referenceAssetId: (item.referenceAssetId || "").trim(),
            })),
        locations: draft.locations
            .filter((item) => item.name.trim().length > 0)
            .map((item) => ({
                id: item.id.trim(),
                name: item.name.trim(),
                description: (item.description || "").trim(),
                lighting: (item.lighting || "").trim(),
                notes: (item.notes || "").trim(),
                referenceNodeId: (item.referenceNodeId || "").trim(),
                referenceAssetId: (item.referenceAssetId || "").trim(),
            })),
    });
}

type VisualBindingOption = {
    value: string;
    label: string;
    sourceLabel: string;
    previewUrl?: string;
    nodeId?: string;
    assetId?: string;
};

function ReferenceVisualBindingField({
    label,
    placeholder,
    referenceNodeId,
    referenceAssetId,
    nodeOptions,
    assetOptions,
    onChange,
}: {
    label: string;
    placeholder: string;
    referenceNodeId?: string;
    referenceAssetId?: string;
    nodeOptions: VisualBindingOption[];
    assetOptions: VisualBindingOption[];
    onChange: (patch: { referenceNodeId?: string; referenceAssetId?: string }) => void;
}) {
    const allOptions = useMemo(() => [...nodeOptions, ...assetOptions], [assetOptions, nodeOptions]);
    const selectedValue = referenceNodeId
        ? `node:${referenceNodeId}`
        : referenceAssetId
            ? `asset:${referenceAssetId}`
            : undefined;
    const matched = selectedValue
        ? allOptions.find((item) => item.value === selectedValue)
            || (referenceAssetId ? assetOptions.find((item) => item.assetId === referenceAssetId) : undefined)
        : undefined;
    const selectGroups = useMemo(() => {
        const groups: { label: string; options: { value: string; label: string }[] }[] = [];
        if (nodeOptions.length) {
            groups.push({
                label: "当前画布图片节点",
                options: nodeOptions.map((item) => ({ value: item.value, label: item.label })),
            });
        }
        if (assetOptions.length) {
            groups.push({
                label: "个人素材库图片",
                options: assetOptions.map((item) => ({ value: item.value, label: item.label })),
            });
        }
        return groups;
    }, [assetOptions, nodeOptions]);

    const handleSelect = (nextValue: string | undefined) => {
        if (!nextValue) {
            onChange({ referenceNodeId: undefined, referenceAssetId: undefined });
            return;
        }
        const picked = allOptions.find((item) => item.value === nextValue);
        if (picked?.nodeId) {
            onChange({ referenceNodeId: picked.nodeId, referenceAssetId: picked.assetId || undefined });
            return;
        }
        if (picked?.assetId) {
            onChange({ referenceNodeId: undefined, referenceAssetId: picked.assetId });
            return;
        }
        if (nextValue.startsWith("node:")) {
            onChange({ referenceNodeId: nextValue.slice("node:".length), referenceAssetId: undefined });
        } else if (nextValue.startsWith("asset:")) {
            onChange({ referenceNodeId: undefined, referenceAssetId: nextValue.slice("asset:".length) });
        }
    };

    return (
        <div className="grid gap-1.5">
            <span className="text-xs font-medium text-[var(--user-ink-muted)]">{label}</span>
            {selectedValue ? (
                <div className="flex items-center gap-2.5 rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 py-2">
                    <div className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-[var(--border)] bg-[var(--muted)]">
                        {matched?.previewUrl ? (
                            <img src={matched.previewUrl} alt={matched.label} className="size-full object-cover" />
                        ) : (
                            <ImageIcon size={16} className="text-[var(--muted-foreground)]" aria-hidden="true" />
                        )}
                    </div>
                    <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-[var(--foreground)]">
                            {matched?.label || (referenceNodeId ? `画布节点 ${referenceNodeId}` : `素材 ${referenceAssetId}`)}
                        </div>
                        <div className="truncate text-[11px] text-[var(--muted-foreground)]">
                            {matched?.sourceLabel || (referenceNodeId ? "已绑定画布定妆节点（跨画布时保留引用）" : "已绑定素材库参考图")}
                        </div>
                    </div>
                    <Button
                        type="text"
                        size="small"
                        aria-label={`清除${label}`}
                        icon={<X size={13} />}
                        onClick={() => onChange({ referenceNodeId: undefined, referenceAssetId: undefined })}
                    />
                </div>
            ) : null}
            <Select
                size="small"
                allowClear
                showSearch
                optionFilterProp="label"
                aria-label={label}
                placeholder={selectGroups.length ? placeholder : "当前画布与素材库暂无可选参考图"}
                value={matched ? matched.value : undefined}
                options={selectGroups}
                disabled={!selectGroups.length && !selectedValue}
                onChange={(next) => handleSelect(next)}
            />
        </div>
    );
}

export function CreativeBibleDrawer({ open, onClose, projectId, canvasId, nodes, onSaved }: Props) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [syncingEntryId, setSyncingEntryId] = useState<string | null>(null);
    const [loadError, setLoadError] = useState("");
    const [draft, setDraft] = useState<DraftState>(emptyDraft);
    const [savedSnapshot, setSavedSnapshot] = useState<string>(() => creativeBibleDraftSnapshot(emptyDraft()));
    const [saveFeedback, setSaveFeedback] = useState<{ kind: "saved" | "locked" | "unlocked" | "error"; text: string } | null>(null);
    const draftSnapshot = useMemo(() => creativeBibleDraftSnapshot(draft), [draft]);
    const isDirty = draftSnapshot !== savedSnapshot;
    const personalAssets = usePersonalAssetLibrary(open);
    const characterEntityCards = useMemo(
        () => personalAssets.filter((item): item is EntityAsset => item.kind === "entity" && normalizeEntityCategory(item.category) === "character"),
        [personalAssets],
    );
    const environmentEntityCards = useMemo(
        () => personalAssets.filter((item): item is EntityAsset => item.kind === "entity" && normalizeEntityCategory(item.category) === "environment"),
        [personalAssets],
    );

    const rawVisualNodeRefs = useMemo<CanvasResourceReference[]>(() => {
        if (!open || !nodes?.length) return [];
        return buildCanvasAgentMentionReferences(nodes).filter(
            (ref) => (ref.kind === "image" || ref.kind === "character") && Boolean(ref.previewUrl || ref.storageKey || ref.drawingId),
        );
    }, [nodes, open]);
    const rawVisualAssetRefs = useMemo<CanvasResourceReference[]>(() => {
        if (!open || !personalAssets.length) return [];
        return buildAssetMentionReferences(personalAssets).filter((ref) => ref.kind === "image" || ref.kind === "character");
    }, [open, personalAssets]);
    const resolvedNodeRefs = useResolvedCanvasResourceReferences(rawVisualNodeRefs, { projectId: canvasId });
    const resolvedAssetRefs = useResolvedCanvasResourceReferences(rawVisualAssetRefs);
    const nodeById = useMemo(() => new Map((nodes || []).map((item) => [item.id, item])), [nodes]);

    const visualNodeOptions = useMemo<VisualBindingOption[]>(
        () => resolvedNodeRefs.map((ref) => ({
            value: `node:${ref.nodeId}`,
            label: ref.title || ref.label,
            sourceLabel: "当前画布定妆节点 · 生成提示词自动带入",
            previewUrl: ref.previewUrl,
            nodeId: ref.nodeId,
            assetId: nodeById.get(ref.nodeId)?.metadata?.assetId || nodeById.get(ref.nodeId)?.metadata?.characterAssetId,
        })),
        [nodeById, resolvedNodeRefs],
    );
    const visualAssetOptions = useMemo<VisualBindingOption[]>(
        () => resolvedAssetRefs
            .filter((ref) => Boolean(ref.assetId))
            .map((ref) => ({
                value: `asset:${ref.assetId}`,
                label: ref.kind === "character" ? `[${entityCategoryLabel(ref.category)}] ${ref.title || ref.label}` : (ref.title || ref.label),
                sourceLabel: ref.kind === "character" ? "统一主体卡 · 资产库与画布同步共享" : "个人素材库定妆参考 · 全项目共享",
                previewUrl: ref.previewUrl,
                assetId: ref.assetId,
            })),
        [resolvedAssetRefs],
    );

    const load = useCallback(async (signal?: AbortSignal) => {
        if (!projectId && !canvasId) return;
        setLoading(true);
        setLoadError("");
        setSaveFeedback(null);
        try {
            const res = projectId
                ? await getProjectCreativeBible(projectId, signal)
                : await getCanvasCreativeBible(canvasId!, signal);
            const loaded = fromBible(res.bible);
            setDraft(loaded);
            setSavedSnapshot(creativeBibleDraftSnapshot(loaded));
        } catch (error) {
            if (signal?.aborted) return;
            setLoadError(error instanceof Error ? error.message : "无法读取创作设定集");
        } finally {
            if (!signal?.aborted) setLoading(false);
        }
    }, [canvasId, projectId]);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
    }, [open, load]);

    useEffect(() => {
        if (isDirty) {
            setSaveFeedback((current) => (current?.kind === "error" ? current : null));
        }
    }, [isDirty]);

    const buildSavePayload = (locked: boolean) => ({
        expectedRevision: draft.revision,
        title: draft.title,
        logline: draft.logline,
        visualStyle: draft.visualStyle,
        colorPalette: draft.colorPalette,
        cameraRules: draft.cameraRules,
        taboos: draft.taboos,
        characters: draft.characters.filter((item) => item.name.trim().length > 0),
        locations: draft.locations.filter((item) => item.name.trim().length > 0),
        locked,
        lockNote: draft.lockNote,
    });

    const handleSave = async () => {
        if (!projectId && !canvasId) return;
        setSaving(true);
        setSaveFeedback(null);
        try {
            const payload = buildSavePayload(draft.locked);
            const res = projectId
                ? await saveProjectCreativeBible(projectId, payload)
                : await saveCanvasCreativeBible(canvasId!, payload);
            const nextDraft = fromBible(res.bible);
            setDraft(nextDraft);
            setSavedSnapshot(creativeBibleDraftSnapshot(nextDraft));
            setSaveFeedback({
                kind: "saved",
                text: res.bible.revision > 0 ? `已保存 · v${res.bible.revision}` : "已保存",
            });
            onSaved?.(res.bible);
            message.success("创作设定集已保存，内置助手与外部 MCP 将自动沿用");
        } catch (error) {
            const detail = error instanceof Error ? error.message : "保存设定集失败";
            setSaveFeedback({ kind: "error", text: detail });
            message.error(detail);
        } finally {
            setSaving(false);
        }
    };

    const handleToggleLock = async () => {
        if (!projectId && !canvasId) return;
        const nextLocked = !draft.locked;
        setSaving(true);
        setSaveFeedback(null);
        try {
            const payload = nextLocked ? buildSavePayload(true) : { expectedRevision: draft.revision, locked: false };
            const res = projectId
                ? await saveProjectCreativeBible(projectId, payload)
                : await saveCanvasCreativeBible(canvasId!, payload);
            const nextDraft = fromBible(res.bible);
            setDraft(nextDraft);
            setSavedSnapshot(creativeBibleDraftSnapshot(nextDraft));
            setSaveFeedback({
                kind: nextLocked ? "locked" : "unlocked",
                text: nextLocked
                    ? (res.bible.revision > 0 ? `已锁定定稿 · v${res.bible.revision}` : "已锁定定稿")
                    : (res.bible.revision > 0 ? `已解锁 · v${res.bible.revision}` : "已解锁"),
            });
            onSaved?.(res.bible);
            message.success(nextLocked ? "设定集已保存并定稿锁定，助手与外部客户端只读遵守" : "已解锁设定集，现在可以继续修改或让助手协助更新");
        } catch (error) {
            const detail = error instanceof Error ? error.message : "切换锁定状态失败";
            setSaveFeedback({ kind: "error", text: detail });
            message.error(detail);
        } finally {
            setSaving(false);
        }
    };

    const addCharacter = () => {
        setDraft((prev) => ({
            ...prev,
            characters: [
                ...prev.characters,
                { id: `char-${createClientId().slice(0, 8)}`, name: "", appearance: "", wardrobe: "", voice: "", notes: "" },
            ],
        }));
    };

    const updateCharacter = (id: string, patch: Partial<CreativeBibleCharacter>) => {
        setDraft((prev) => ({
            ...prev,
            characters: prev.characters.map((item) => (item.id === id ? { ...item, ...patch } : item)),
        }));
    };

    const removeCharacter = (id: string) => {
        setDraft((prev) => ({ ...prev, characters: prev.characters.filter((item) => item.id !== id) }));
    };

    const addLocation = () => {
        setDraft((prev) => ({
            ...prev,
            locations: [
                ...prev.locations,
                { id: `loc-${createClientId().slice(0, 8)}`, name: "", description: "", lighting: "", notes: "" },
            ],
        }));
    };

    const updateLocation = (id: string, patch: Partial<CreativeBibleLocation>) => {
        setDraft((prev) => ({
            ...prev,
            locations: prev.locations.map((item) => (item.id === id ? { ...item, ...patch } : item)),
        }));
    };

    const removeLocation = (id: string) => {
        setDraft((prev) => ({ ...prev, locations: prev.locations.filter((item) => item.id !== id) }));
    };

    const importCharacterCard = (assetId: string) => {
        const entity = characterEntityCards.find((item) => item.id === assetId);
        if (!entity) return;
        const imported = characterFromEntityCard(entity);
        setDraft((prev) => ({
            ...prev,
            characters: prev.characters.some((item) => item.referenceAssetId === entity.id)
                ? prev.characters.map((item) => (item.referenceAssetId === entity.id ? { ...item, ...imported, id: item.id } : item))
                : [...prev.characters, imported],
        }));
        message.success(`已导入角色卡「${entity.title}」`);
    };

    const importLocationCard = (assetId: string) => {
        const entity = environmentEntityCards.find((item) => item.id === assetId);
        if (!entity) return;
        const imported = locationFromEntityCard(entity);
        setDraft((prev) => ({
            ...prev,
            locations: prev.locations.some((item) => item.referenceAssetId === entity.id)
                ? prev.locations.map((item) => (item.referenceAssetId === entity.id ? { ...item, ...imported, id: item.id } : item))
                : [...prev.locations, imported],
        }));
        message.success(`已导入场景卡「${entity.title}」`);
    };

    const syncCharacterToEntityCard = async (char: CreativeBibleCharacter) => {
        if (!char.name.trim()) {
            message.warning("请先填写角色名再同步为角色卡");
            return;
        }
        setSyncingEntryId(char.id);
        try {
            const existing = characterEntityCards.find((item) => item.id === char.referenceAssetId);
            if (existing && entityCardIsLocked(existing)) {
                message.warning(`角色卡「${existing.title}」已定稿锁定，请先在角色卡中解锁后再同步修改`);
                return;
            }
            const nextEntity = buildEntityAssetFromBibleCharacter(char, existing, { canvasId, projectName: draft.title.trim() || undefined, nodes });
            const savedEntity = await saveUnifiedEntityCardAsset(nextEntity);
            updateCharacter(char.id, { referenceAssetId: savedEntity.id });
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetPickerQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetFolderQueryKey() }),
            ]);
            message.success(existing ? `已同步更新角色卡「${savedEntity.title}」（别忘了保存设定集）` : `已创建并关联角色卡「${savedEntity.title}」（别忘了保存设定集）`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "同步角色卡失败");
        } finally {
            setSyncingEntryId(null);
        }
    };

    const syncLocationToEntityCard = async (loc: CreativeBibleLocation) => {
        if (!loc.name.trim()) {
            message.warning("请先填写场景名称再同步为场景卡");
            return;
        }
        setSyncingEntryId(loc.id);
        try {
            const existing = environmentEntityCards.find((item) => item.id === loc.referenceAssetId);
            if (existing && entityCardIsLocked(existing)) {
                message.warning(`场景卡「${existing.title}」已定稿锁定，请先在场景卡中解锁后再同步修改`);
                return;
            }
            const nextEntity = buildEntityAssetFromBibleLocation(loc, existing, { canvasId, projectName: draft.title.trim() || undefined, nodes });
            const savedEntity = await saveUnifiedEntityCardAsset(nextEntity);
            updateLocation(loc.id, { referenceAssetId: savedEntity.id });
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetPickerQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetFolderQueryKey() }),
            ]);
            message.success(existing ? `已同步更新场景卡「${savedEntity.title}」（别忘了保存设定集）` : `已创建并关联场景卡「${savedEntity.title}」（别忘了保存设定集）`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "同步场景卡失败");
        } finally {
            setSyncingEntryId(null);
        }
    };

    const isSharedProjectBible = draft.shared
        || draft.scopeKind === "project"
        || (Boolean(draft.scopeId) && Boolean(canvasId) && draft.scopeId !== canvasId);
    const scopeLabel = isSharedProjectBible ? "当前项目全部画布共享" : "当前画布专属";

    return (
        <DetailDrawer
            open={open}
            onClose={onClose}
            busy={saving}
            rootClassName="agent-client-drawer agent-mcp-drawer"
            title="创作设定集"
            icon={<BookOpen size={18} aria-hidden="true" />}
            footer={
                <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 text-xs" role="status" aria-live="polite">
                        {saveFeedback ? (
                            <span
                                data-bible-save-feedback={saveFeedback.kind}
                                className={
                                    saveFeedback.kind === "error"
                                        ? "font-medium text-status-error"
                                        : "inline-flex items-center gap-1 font-medium text-status-success tabular-nums"
                                }
                            >
                                {saveFeedback.kind !== "error" ? <Check size={13} aria-hidden="true" /> : null}
                                <span>{saveFeedback.text}</span>
                            </span>
                        ) : isDirty && !draft.locked ? (
                            <span className="text-[var(--user-ink-muted)]">有未保存的修改</span>
                        ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <Button onClick={onClose} disabled={saving}>取消</Button>
                        <Button type="primary" loading={saving} disabled={loading || saving || draft.locked || !isDirty} onClick={() => void handleSave()}>
                            {draft.locked ? "已锁定（请先解锁）" : "保存设定"}
                        </Button>
                    </div>
                </div>
            }
        >
            <div className="grid gap-4">
                <div className="flex flex-col gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center rounded-full border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 text-[var(--fs-label)] font-medium text-[var(--foreground)]">
                                {scopeLabel}
                            </span>
                            {draft.revision > 0 ? (
                                <span className="inline-flex items-center rounded-full bg-[var(--muted)] px-2 py-0.5 text-[var(--fs-label)] font-medium tabular-nums text-[var(--muted-foreground)]">
                                    v{draft.revision}
                                </span>
                            ) : null}
                            {draft.locked ? (
                                <span
                                    data-bible-locked-badge="true"
                                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[var(--fs-label)] font-medium text-amber-700 dark:text-amber-300"
                                >
                                    <Lock size={11} aria-hidden="true" />
                                    已定稿锁定 · 助手只读
                                </span>
                            ) : null}
                        </div>
                        <Button
                            size="small"
                            loading={saving}
                            disabled={loading}
                            icon={draft.locked ? <Unlock size={13} /> : <Lock size={13} />}
                            onClick={() => void handleToggleLock()}
                        >
                            {draft.locked ? "解锁修改" : "锁定定稿"}
                        </Button>
                    </div>
                    <p className="m-0 text-xs leading-5 text-[var(--user-ink-muted)]">
                        {draft.locked
                            ? `设定集已定稿锁定${draft.lockedAt ? `（${draft.lockedAt.slice(0, 10)}）` : ""}：所有画布、内置助手与外部 MCP 均只读遵守当前规范；点击「解锁修改」可恢复编辑。`
                            : "内置助手与外部 MCP 读写同一份设定集，每轮对话自动同步。定稿后点击「锁定定稿」将一并保存当前草稿并冻结防漂移。"}
                    </p>
                </div>

                {loadError ? (
                    <div role="alert" className="agent-mcp-error-box">
                        {loadError} <Button size="small" type="link" onClick={() => void load()}>重试</Button>
                    </div>
                ) : null}

                <fieldset disabled={draft.locked} className="m-0 min-w-0 border-0 p-0">
                <Tabs
                    size="small"
                    items={[
                        {
                            key: "world",
                            label: "画风与规范",
                            children: (
                                <div className="agent-mcp-form">
                                    <label className="agent-mcp-field">
                                        <span>作品 / 设定集名称</span>
                                        <Input
                                            placeholder="例如：霓虹雨夜 · 赛博短剧第一季"
                                            value={draft.title}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>故事基调与世界观</span>
                                        <Input.TextArea
                                            rows={3}
                                            placeholder="写明时代背景、叙事基调与核心冲突"
                                            value={draft.logline}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, logline: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>画风与质感</span>
                                        <Input.TextArea
                                            rows={3}
                                            placeholder="例如：实拍电影质感、35mm 胶片颗粒、潮湿反光地面、高对比冷暖光"
                                            value={draft.visualStyle}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, visualStyle: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>色彩规范</span>
                                        <Input
                                            placeholder="例如：青蓝阴影 + 琥珀暖光，低饱和皮肤质感"
                                            value={draft.colorPalette}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, colorPalette: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>镜头语言与节奏</span>
                                        <Input.TextArea
                                            rows={2}
                                            placeholder="例如：多用特写与慢推镜，避免剧烈晃动和快速跳切"
                                            value={draft.cameraRules}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, cameraRules: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>创作禁忌（负面约束）</span>
                                        <Input.TextArea
                                            rows={2}
                                            placeholder="例如：禁止现代字幕水印、禁止二次元大眼、主角不可更换发型与外套颜色"
                                            value={draft.taboos}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, taboos: e.target.value }))}
                                        />
                                    </label>
                                </div>
                            ),
                        },
                        {
                            key: "characters",
                            label: `角色档案（${draft.characters.length}）`,
                            children: (
                                <div className="grid gap-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-xs text-[var(--user-ink-muted)]">固定主角外貌、服装与音色，并与资产库角色卡同步。</span>
                                        <div className="flex items-center gap-1.5">
                                            {characterEntityCards.length > 0 ? (
                                                <Select<string>
                                                    size="small"
                                                    className="w-36"
                                                    placeholder="从角色卡导入"
                                                    aria-label="从角色卡导入"
                                                    value={undefined}
                                                    options={characterEntityCards.map((item) => ({ value: item.id, label: item.title }))}
                                                    onChange={(assetId) => { if (assetId) importCharacterCard(assetId); }}
                                                />
                                            ) : null}
                                            <Button size="small" icon={<Plus size={14} />} onClick={addCharacter}>新增角色</Button>
                                        </div>
                                    </div>
                                    {draft.characters.length === 0 ? (
                                        <p className="m-0 rounded-lg border border-dashed border-[var(--border)] p-4 text-xs text-[var(--user-ink-muted)]">
                                            还没有角色档案。点右上角「新增角色」，或直接让画布助手帮你整理并写入设定集。
                                        </p>
                                    ) : draft.characters.map((char, idx) => (
                                        <div key={char.id} className="grid gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-3.5">
                                            <div className="flex items-center gap-2">
                                                <span aria-hidden="true" className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--background)] text-[var(--fs-label)] font-semibold text-[var(--foreground)]">
                                                    {char.name.trim().slice(0, 1) || idx + 1}
                                                </span>
                                                <Input
                                                    placeholder="角色名（必填）"
                                                    value={char.name}
                                                    onChange={(e) => updateCharacter(char.id, { name: e.target.value })}
                                                />
                                                <Button
                                                    size="small"
                                                    loading={syncingEntryId === char.id}
                                                    icon={<RefreshCw size={12} />}
                                                    onClick={() => void syncCharacterToEntityCard(char)}
                                                    title={char.referenceAssetId ? "同步更改到已关联角色卡" : "保存为个人资产库角色卡"}
                                                >
                                                    {characterEntityCards.some((item) => item.id === char.referenceAssetId) ? "同步角色卡" : "存为角色卡"}
                                                </Button>
                                                <Button
                                                    type="text"
                                                    size="small"
                                                    danger
                                                    aria-label={`删除角色 ${char.name || "未命名"}`}
                                                    icon={<Trash2 size={14} />}
                                                    onClick={() => removeCharacter(char.id)}
                                                />
                                            </div>
                                            <label className="grid gap-1">
                                                <span className="text-xs font-medium text-[var(--user-ink-muted)]">外貌特征</span>
                                                <Input.TextArea
                                                    rows={2}
                                                    placeholder="年龄、五官、发型、标志性细节"
                                                    value={char.appearance || ""}
                                                    onChange={(e) => updateCharacter(char.id, { appearance: e.target.value })}
                                                />
                                            </label>
                                            <div className="grid gap-2.5 sm:grid-cols-2">
                                                <label className="grid gap-1">
                                                    <span className="text-xs font-medium text-[var(--user-ink-muted)]">固定服装</span>
                                                    <Input
                                                        placeholder="服装与随身道具"
                                                        value={char.wardrobe || ""}
                                                        onChange={(e) => updateCharacter(char.id, { wardrobe: e.target.value })}
                                                    />
                                                </label>
                                                <label className="grid gap-1">
                                                    <span className="text-xs font-medium text-[var(--user-ink-muted)]">音色与语气</span>
                                                    <Input
                                                        placeholder="配音音色 / 说话风格"
                                                        value={char.voice || ""}
                                                        onChange={(e) => updateCharacter(char.id, { voice: e.target.value })}
                                                    />
                                                </label>
                                            </div>
                                            <ReferenceVisualBindingField
                                                label="角色定妆参考图"
                                                placeholder="从画布图片节点或素材库绑定定妆图（可选）"
                                                referenceNodeId={char.referenceNodeId}
                                                referenceAssetId={char.referenceAssetId}
                                                nodeOptions={visualNodeOptions}
                                                assetOptions={visualAssetOptions}
                                                onChange={(patch) => updateCharacter(char.id, patch)}
                                            />
                                        </div>
                                    ))}
                                </div>
                            ),
                        },
                        {
                            key: "locations",
                            label: `场景档案（${draft.locations.length}）`,
                            children: (
                                <div className="grid gap-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-xs text-[var(--user-ink-muted)]">记录高频场景陈设与打光，并与资产库场景卡同步。</span>
                                        <div className="flex items-center gap-1.5">
                                            {environmentEntityCards.length > 0 ? (
                                                <Select<string>
                                                    size="small"
                                                    className="w-36"
                                                    placeholder="从场景卡导入"
                                                    aria-label="从场景卡导入"
                                                    value={undefined}
                                                    options={environmentEntityCards.map((item) => ({ value: item.id, label: item.title }))}
                                                    onChange={(assetId) => { if (assetId) importLocationCard(assetId); }}
                                                />
                                            ) : null}
                                            <Button size="small" icon={<Plus size={14} />} onClick={addLocation}>新增场景</Button>
                                        </div>
                                    </div>
                                    {draft.locations.length === 0 ? (
                                        <p className="m-0 rounded-lg border border-dashed border-[var(--border)] p-4 text-xs text-[var(--user-ink-muted)]">
                                            还没有场景档案。点右上角「新增场景」，统一核心场景与光影。
                                        </p>
                                    ) : draft.locations.map((loc, idx) => (
                                        <div key={loc.id} className="grid gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-3.5">
                                            <div className="flex items-center gap-2">
                                                <span aria-hidden="true" className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--background)] text-[var(--fs-label)] font-semibold tabular-nums text-[var(--foreground)]">
                                                    {idx + 1}
                                                </span>
                                                <Input
                                                    placeholder="场景名称（必填）"
                                                    value={loc.name}
                                                    onChange={(e) => updateLocation(loc.id, { name: e.target.value })}
                                                />
                                                <Button
                                                    size="small"
                                                    loading={syncingEntryId === loc.id}
                                                    icon={<RefreshCw size={12} />}
                                                    onClick={() => void syncLocationToEntityCard(loc)}
                                                    title={loc.referenceAssetId ? "同步更改到已关联场景卡" : "保存为个人资产库场景卡"}
                                                >
                                                    {environmentEntityCards.some((item) => item.id === loc.referenceAssetId) ? "同步场景卡" : "存为场景卡"}
                                                </Button>
                                                <Button
                                                    type="text"
                                                    size="small"
                                                    danger
                                                    aria-label={`删除场景 ${loc.name || "未命名"}`}
                                                    icon={<Trash2 size={14} />}
                                                    onClick={() => removeLocation(loc.id)}
                                                />
                                            </div>
                                            <label className="grid gap-1">
                                                <span className="text-xs font-medium text-[var(--user-ink-muted)]">空间与陈设</span>
                                                <Input.TextArea
                                                    rows={2}
                                                    placeholder="空间结构、关键陈设、材质与天气"
                                                    value={loc.description || ""}
                                                    onChange={(e) => updateLocation(loc.id, { description: e.target.value })}
                                                />
                                            </label>
                                            <label className="grid gap-1">
                                                <span className="text-xs font-medium text-[var(--user-ink-muted)]">主光与氛围</span>
                                                <Input
                                                    placeholder="例如：雨夜霓虹反射、冷色顶灯"
                                                    value={loc.lighting || ""}
                                                    onChange={(e) => updateLocation(loc.id, { lighting: e.target.value })}
                                                />
                                            </label>
                                            <ReferenceVisualBindingField
                                                label="场景定妆参考图"
                                                placeholder="从画布图片节点或素材库绑定场景参考图（可选）"
                                                referenceNodeId={loc.referenceNodeId}
                                                referenceAssetId={loc.referenceAssetId}
                                                nodeOptions={visualNodeOptions}
                                                assetOptions={visualAssetOptions}
                                                onChange={(patch) => updateLocation(loc.id, patch)}
                                            />
                                        </div>
                                    ))}
                                </div>
                            ),
                        },
                    ]}
                />
                </fieldset>
            </div>
        </DetailDrawer>
    );
}
