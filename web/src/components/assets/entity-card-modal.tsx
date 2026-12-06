import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";

import { assetFolderQueryKey, assetLibraryQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { EntityCardAiGeneratePopover } from "@/components/assets/entity-card-ai-generate-popover";
import { EntityCardRepresentationsSection, EntityCategoryGlyph } from "@/components/assets/entity-card-representations-section";
import { EntityCardVersionLockBar } from "@/components/assets/entity-card-version-lock-bar";
import { EntityCardVoiceSection } from "@/components/assets/entity-card-voice-section";
import { AppModal } from "@/components/ui/product/app-modal";
import { usePersonalAssetLibrary } from "@/hooks/use-personal-asset-library";
import { createClientId } from "@/lib/client-id";
import {
    ENTITY_CATEGORIES,
    ENTITY_CATEGORY_META,
    ENTITY_REPRESENTATION_ROLES,
    MAX_ENTITY_REPRESENTATIONS,
    applyEntityDefinitionDraftField,
    buildEntityDefinitionDraft,
    countCanvasShotsReferencingEntity,
    entityCardCover,
    entityCardIsLocked,
    entityCardIsProjectExclusive,
    entityCardRepresentations,
    entityCardVersion,
    hasEntityCardCoreContentChanged,
    normalizeEntityCategory,
    type EntityCardInitialDraft,
} from "@/lib/entity-card";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { formatIndentedFolderOptions, listWorkspaceAssetFolders } from "@/services/workspace-asset-folders";
import { saveUnifiedEntityCardAsset } from "@/services/workspace-asset-repository";
import { useAssetStore } from "@/stores/use-asset-store";
import type { AudioAsset, EntityAsset, EntityCategory, EntityRepresentation, EntityVoiceBinding, ImageAsset } from "@/stores/asset-types";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    mode: "create" | "edit";
    asset?: EntityAsset | null;
    initialCategory?: EntityCategory;
    initialFolderId?: string;
    initialDraft?: EntityCardInitialDraft | null;
    defaultCanvasId?: string;
    defaultProjectName?: string;
    canvasNodes?: CanvasNodeData[];
    onClose: () => void;
    onSaved?: (asset: EntityAsset) => void;
};

type DefinitionDraft = Record<string, string>;

function stringField(record: Record<string, unknown> | undefined, key: string): string {
    const value = record?.[key];
    return typeof value === "string" ? value : "";
}

function dataUrlToFile(dataUrl: string, fallbackName: string): File {
    const [header, body = ""] = dataUrl.split(",", 2);
    const mimeMatch = header.match(/data:([^;]+)/i);
    const mime = mimeMatch?.[1] || "image/png";
    const ext = mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
    const bytes = header.includes(";base64")
        ? Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(decodeURIComponent(body));
    return new File([bytes], `${fallbackName}.${ext}`, { type: mime });
}

export function EntityCardModal({
    open,
    mode,
    asset,
    initialCategory = "character",
    initialFolderId = "",
    initialDraft = null,
    defaultCanvasId,
    defaultProjectName = "",
    canvasNodes = [],
    onClose,
    onSaved,
}: Props) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const storeAssets = useAssetStore((state) => state.assets);
    const personalLibraryAssets = usePersonalAssetLibrary(open);

    const imageUploadInputRef = useRef<HTMLInputElement>(null);
    const draftEntityIdRef = useRef<string>("");
    const initializedSessionKeyRef = useRef<string>("");
    const initialDraftDefRef = useRef<DefinitionDraft>({});
    const unlockedFromLockedRef = useRef<boolean>(false);
    const assetRef = useRef(asset);
    const initialDraftRef = useRef(initialDraft);
    initialDraftRef.current = initialDraft;
    assetRef.current = asset;

    const [category, setCategory] = useState<EntityCategory>(initialCategory);
    const [title, setTitle] = useState("");
    const [tagsInput, setTagsInput] = useState("");
    const [folderId, setFolderId] = useState("");
    const [projectName, setProjectName] = useState("");
    const [definition, setDefinition] = useState<DefinitionDraft>({});
    const [representations, setRepresentations] = useState<EntityRepresentation[]>([]);
    const [selectedRepId, setSelectedRepId] = useState<string | null>(null);
    const [voice, setVoice] = useState<EntityVoiceBinding>({});
    const [locked, setLocked] = useState(false);
    const [projectExclusive, setProjectExclusive] = useState(false);
    const [uploadingImages, setUploadingImages] = useState(false);
    const [saving, setSaving] = useState(false);

    const foldersQuery = useQuery({
        queryKey: assetFolderQueryKey(),
        queryFn: () => listWorkspaceAssetFolders(),
        enabled: open,
    });

    const folderOptions = useMemo(
        () => [{ label: "不指定文件夹", value: "" }, ...formatIndentedFolderOptions(foldersQuery.data || [])],
        [foldersQuery.data],
    );

    const combinedLibraryAssets = useMemo(() => {
        const byId = new Map<string, (typeof storeAssets)[number]>();
        for (const item of personalLibraryAssets) byId.set(item.id, item);
        for (const item of storeAssets) {
            if (!byId.has(item.id)) byId.set(item.id, item);
        }
        return [...byId.values()];
    }, [personalLibraryAssets, storeAssets]);

    const libraryImageAssets = useMemo(
        () => combinedLibraryAssets.filter((item): item is ImageAsset => item.kind === "image" && item.status !== "archived"),
        [combinedLibraryAssets],
    );
    const libraryAudioAssets = useMemo(
        () => combinedLibraryAssets.filter((item): item is AudioAsset => item.kind === "audio" && item.status !== "archived"),
        [combinedLibraryAssets],
    );
    const canvasImageNodes = useMemo(
        () => canvasNodes.filter((node) => node.type === CanvasNodeType.Image && Boolean(node.metadata?.storageKey || node.metadata?.content)),
        [canvasNodes],
    );
    const canvasAudioNodes = useMemo(
        () => canvasNodes.filter((node) => node.type === CanvasNodeType.Audio && Boolean(node.metadata?.storageKey || node.metadata?.content)),
        [canvasNodes],
    );

    const assetIdKey = mode === "edit" ? asset?.id || "" : "new";
    useEffect(() => {
        if (!open) {
            initializedSessionKeyRef.current = "";
            return;
        }
        const draftKey = initialDraft?.representation?.storageKey || initialDraft?.representation?.url || initialDraft?.title || "";
        const sessionKey = `${mode}:${assetIdKey}:${initialCategory}:${initialFolderId}:${defaultProjectName}:${draftKey}`;
        if (initializedSessionKeyRef.current === sessionKey) return;
        initializedSessionKeyRef.current = sessionKey;

        const targetAsset = assetRef.current;
        if (mode === "edit" && targetAsset) {
            draftEntityIdRef.current = targetAsset.id;
            const nextCategory = normalizeEntityCategory(targetAsset.category);
            const nextReps = entityCardRepresentations(targetAsset);
            setCategory(nextCategory);
            setTitle(targetAsset.title || "");
            setTagsInput((targetAsset.tags || []).join("、"));
            setFolderId(targetAsset.folderId || "");
            setProjectName(typeof targetAsset.metadata?.projectName === "string" ? targetAsset.metadata.projectName : "");
            const initialDef = buildEntityDefinitionDraft(targetAsset.data?.definition);
            initialDraftDefRef.current = initialDef;
            unlockedFromLockedRef.current = false;
            setDefinition(initialDef);
            setRepresentations(nextReps);
            setSelectedRepId(nextReps[0]?.id || null);
            const defVoiceLang = stringField(targetAsset.data?.definition, "voiceLanguage");
            const defVoiceAge = stringField(targetAsset.data?.definition, "voiceAge");
            const defVoiceTimbre = stringField(targetAsset.data?.definition, "voiceTimbre");
            setVoice({
                ...(defVoiceLang ? { language: defVoiceLang } : {}),
                ...(defVoiceAge ? { voiceAge: defVoiceAge } : {}),
                ...(defVoiceTimbre ? { timbre: defVoiceTimbre } : {}),
                ...(targetAsset.data?.voice || {}),
            });
            setLocked(entityCardIsLocked(targetAsset));
            setProjectExclusive(entityCardIsProjectExclusive(targetAsset));
            return;
        }
        const draft = initialDraftRef.current;
        draftEntityIdRef.current = createClientId();
        setCategory(initialCategory);
        setTitle(draft?.title || "");
        setTagsInput("");
        setFolderId(initialFolderId && !initialFolderId.startsWith("builtin:") && initialFolderId !== "all" && initialFolderId !== "uncategorized" ? initialFolderId : "");
        setProjectName(defaultProjectName);
        const initialCreateDef = { ...buildEntityDefinitionDraft(null), ...(draft?.definition || {}) };
        initialDraftDefRef.current = initialCreateDef;
        unlockedFromLockedRef.current = false;
        setDefinition(initialCreateDef);
        setRepresentations([]);
        setSelectedRepId(null);
        setVoice({});
        setLocked(false);
        setProjectExclusive(false);
        if (draft?.representation) {
            void ensurePersistableImageRep(draft.representation);
        }
    }, [open, mode, assetIdKey, initialCategory, initialFolderId, defaultProjectName, initialDraft?.representation?.storageKey, initialDraft?.representation?.url, initialDraft?.title]);

    const activeRep = useMemo(
        () => representations.find((item) => item.id === selectedRepId) || representations[0] || null,
        [representations, selectedRepId],
    );
    const remainingSlots = Math.max(0, MAX_ENTITY_REPRESENTATIONS - representations.length);
    const currentVersion = mode === "edit" ? entityCardVersion(asset) : 1;
    const contentLocked = mode === "edit" && locked;
    const referencedShotCount = useMemo(
        () => (mode === "edit" && asset ? countCanvasShotsReferencingEntity(asset.id, canvasNodes) : 0),
        [asset, canvasNodes, mode],
    );

    const handleCategoryChange = (nextCategory: EntityCategory) => {
        setCategory(nextCategory);
        const validRoles = new Set(ENTITY_REPRESENTATION_ROLES[nextCategory].map((item) => item.value));
        const fallbackRole = ENTITY_REPRESENTATION_ROLES[nextCategory][1]?.value || "primary";
        setRepresentations((current) =>
            current.map((item) => (validRoles.has(item.role) ? item : { ...item, role: item.role === "primary" ? "primary" : fallbackRole })),
        );
    };

    const appendRepresentation = (rep: Omit<EntityRepresentation, "id" | "role"> & { role?: string }) => {
        setRepresentations((current) => {
            if (current.length >= MAX_ENTITY_REPRESENTATIONS) return current;
            const role = rep.role || (current.length === 0 ? "primary" : category === "character" ? "front" : "angle");
            const created: EntityRepresentation = { ...rep, id: `rep-${createClientId().slice(0, 8)}`, role };
            setSelectedRepId(created.id);
            return [...current, created];
        });
    };

    const ensurePersistableImageRep = async (input: {
        storageKey?: string;
        url?: string;
        width?: number;
        height?: number;
        role?: string;
        label?: string;
    }) => {
        const resourceId = resourceIdFromStorageKey(input.storageKey);
        if (resourceId) {
            appendRepresentation({
                url: resourceFileUrl(resourceId),
                storageKey: input.storageKey || resourceStorageKey(resourceId),
                resourceId,
                width: input.width,
                height: input.height,
                role: input.role,
                label: input.label,
            });
            return;
        }
        const rawUrl = (input.url || "").trim();
        if (!rawUrl) return;
        if (rawUrl.startsWith("data:")) {
            setUploadingImages(true);
            try {
                const file = dataUrlToFile(rawUrl, (input.label || "entity-ref").replace(/[^\w\u4e00-\u9fa5-]+/g, "_"));
                const uploaded = await uploadResourceFile(file, "image");
                appendRepresentation({
                    url: resourceFileUrl(uploaded.id),
                    storageKey: resourceStorageKey(uploaded.id),
                    resourceId: uploaded.id,
                    width: uploaded.width || input.width,
                    height: uploaded.height || input.height,
                    role: input.role,
                    label: input.label,
                });
            } catch (error) {
                message.error(error instanceof Error ? error.message : "上传参考图失败");
            } finally {
                setUploadingImages(false);
            }
            return;
        }
        appendRepresentation({
            url: rawUrl,
            width: input.width,
            height: input.height,
            role: input.role,
            label: input.label,
        });
    };

    const handleUploadFiles = async (files: File[]) => {
        if (!files.length) return;
        const allowed = files.slice(0, remainingSlots);
        if (!allowed.length) {
            message.warning(`最多只能添加 ${MAX_ENTITY_REPRESENTATIONS} 张参考图`);
            return;
        }
        setUploadingImages(true);
        try {
            let added = 0;
            for (const file of allowed) {
                const resource = await uploadResourceFile(file, "image");
                appendRepresentation({
                    url: resourceFileUrl(resource.id),
                    storageKey: resourceStorageKey(resource.id),
                    resourceId: resource.id,
                    width: resource.width,
                    height: resource.height,
                });
                added += 1;
            }
            if (added) message.success(`已添加 ${added} 张参考图`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "上传参考图失败");
        } finally {
            setUploadingImages(false);
        }
    };

    const handlePickLibraryImage = async (img: ImageAsset) => {
        if (remainingSlots <= 0) {
            message.warning(`最多只能添加 ${MAX_ENTITY_REPRESENTATIONS} 张参考图`);
            return;
        }
        await ensurePersistableImageRep({
            storageKey: img.data.storageKey,
            url: img.data.dataUrl,
            width: img.data.width,
            height: img.data.height,
            label: img.title,
        });
    };

    const handlePickCanvasImage = async (node: CanvasNodeData) => {
        if (remainingSlots <= 0) {
            message.warning(`最多只能添加 ${MAX_ENTITY_REPRESENTATIONS} 张参考图`);
            return;
        }
        await ensurePersistableImageRep({
            storageKey: node.metadata?.storageKey,
            url: node.metadata?.content || "",
            width: node.metadata?.naturalWidth,
            height: node.metadata?.naturalHeight,
            label: node.title,
        });
    };

    const handleSetPrimary = (repId: string) => {
        setRepresentations((current) => {
            const target = current.find((item) => item.id === repId);
            if (!target) return current;
            const others = current.filter((item) => item.id !== repId).map((item) =>
                item.role === "primary" ? { ...item, role: category === "character" ? "front" : "angle" } : item,
            );
            return [{ ...target, role: "primary" }, ...others];
        });
        setSelectedRepId(repId);
    };

    const handleRemoveRep = (repId: string) => {
        setRepresentations((current) => {
            const next = current.filter((item) => item.id !== repId);
            if (selectedRepId === repId) setSelectedRepId(next[0]?.id || null);
            return next;
        });
    };

    const updateActiveRep = (patch: Partial<EntityRepresentation>) => {
        if (!activeRep) return;
        setRepresentations((current) => current.map((item) => (item.id === activeRep.id ? { ...item, ...patch } : item)));
    };

    const updateDef = (key: string, value: string) => {
        setDefinition((current) => ({ ...current, [key]: value }));
    };

    const handleSave = async () => {
        const trimmedTitle = title.trim();
        if (!trimmedTitle) {
            message.warning(`请先填写${ENTITY_CATEGORY_META[category].label}名称`);
            return;
        }
        setSaving(true);
        try {
            const tags = tagsInput
                .split(/[、,，\s]+/)
                .map((item) => item.trim())
                .filter(Boolean);
            const aliases = (definition.aliasesText || "")
                .split(/[、,，]+/)
                .map((item) => item.trim())
                .filter(Boolean);
            const rawExistingDef = mode === "edit" && asset?.data?.definition ? asset.data.definition : undefined;
            const nextDefinition: Record<string, unknown> = {
                ...(rawExistingDef || {}),
            };
            const setDefField = (key: string, value: string) =>
                applyEntityDefinitionDraftField(nextDefinition, {
                    mode,
                    rawExistingDef,
                    baselineDraft: initialDraftDefRef.current,
                    key,
                    value,
                });
            setDefField("consistencyPrompt", definition.consistencyPrompt || "");
            delete nextDefinition.voiceLanguage;
            delete nextDefinition.voiceAge;
            delete nextDefinition.voiceTimbre;

            if (category === "character") {
                setDefField("role", definition.role || "");
                const baselineAliases = (initialDraftDefRef.current.aliasesText || "").trim();
                if (mode === "create" || (rawExistingDef && "aliases" in rawExistingDef) || (definition.aliasesText || "").trim() !== baselineAliases) {
                    nextDefinition.aliases = aliases;
                }
                setDefField("appearance", definition.appearance || "");
                setDefField("physique", definition.physique || "");
                setDefField("clothing", definition.clothing || "");
                setDefField("personality", definition.personality || "");
                setDefField("props", definition.props || "");
                if (voice.language?.trim()) nextDefinition.voiceLanguage = voice.language.trim();
                if (voice.voiceAge?.trim()) nextDefinition.voiceAge = voice.voiceAge.trim();
                if (voice.timbre?.trim()) nextDefinition.voiceTimbre = voice.timbre.trim();
            } else if (category === "environment") {
                setDefField("description", definition.description || "");
                setDefField("lighting", definition.lighting || "");
                setDefField("atmosphere", definition.atmosphere || "");
                setDefField("architecture", definition.architecture || "");
            } else {
                setDefField("description", definition.description || "");
                setDefField("material", definition.material || "");
                setDefField("sizeScale", definition.sizeScale || "");
                setDefField("usage", definition.usage || "");
            }

            const cleanedVoice: EntityVoiceBinding | undefined = category === "character"
                && Object.values(voice).some((v) => typeof v === "string" && v.trim().length > 0)
                ? {
                      ...(voice.profileId ? { profileId: voice.profileId } : {}),
                      ...(voice.voiceKey ? { voiceKey: voice.voiceKey } : {}),
                      ...(voice.voiceName ? { voiceName: voice.voiceName } : {}),
                      ...(voice.provider ? { provider: voice.provider } : {}),
                      ...(voice.language?.trim() ? { language: voice.language.trim() } : {}),
                      ...(voice.voiceAge?.trim() ? { voiceAge: voice.voiceAge.trim() } : {}),
                      ...(voice.timbre?.trim() ? { timbre: voice.timbre.trim() } : {}),
                      ...(voice.sampleResourceId ? { sampleResourceId: voice.sampleResourceId } : {}),
                      ...(voice.sampleStorageKey ? { sampleStorageKey: voice.sampleStorageKey } : {}),
                      ...(voice.sampleUrl ? { sampleUrl: voice.sampleUrl } : {}),
                      ...(voice.instructions?.trim() ? { instructions: voice.instructions.trim() } : {}),
                  }
                : undefined;

            const normalizedReps = representations.slice(0, MAX_ENTITY_REPRESENTATIONS);
            const cover = entityCardCover({ coverUrl: "", data: { definition: nextDefinition, representations: normalizedReps } });
            const trimmedProjectName = projectName.trim();
            const nextMetadata: Record<string, unknown> = {
                ...(mode === "edit" && asset?.metadata ? asset.metadata : {}),
                savedToLibrary: true,
                ...(trimmedProjectName ? { projectName: trimmedProjectName } : {}),
                ...(defaultCanvasId && !asset?.metadata?.canvasId ? { canvasId: defaultCanvasId } : {}),
            };
            if (!trimmedProjectName) delete nextMetadata.projectName;

            const now = new Date().toISOString();
            const targetId = mode === "edit" && asset ? asset.id : (draftEntityIdRef.current || createClientId());
            draftEntityIdRef.current = targetId;
            const coreChanged = mode === "edit" && asset
                ? hasEntityCardCoreContentChanged(asset, { category, title: trimmedTitle, definition: nextDefinition, representations: normalizedReps, voice: cleanedVoice })
                : false;
            const nextVersion = mode === "edit" && asset ? (coreChanged ? entityCardVersion(asset) + 1 : entityCardVersion(asset)) : 1;
            const versionFields = {
                version: nextVersion,
                ...(locked ? { locked: true, lockedAt: asset?.data?.lockedAt || now } : {}),
                ...(projectExclusive ? { projectExclusive: true } : {}),
                ...(asset?.data?.lastChangeNote ? { lastChangeNote: asset.data.lastChangeNote } : {}),
            };
            const candidate: EntityAsset = mode === "edit" && asset
                ? {
                      ...asset,
                      id: targetId,
                      title: trimmedTitle,
                      category,
                      folderId: folderId || undefined,
                      coverUrl: cover?.url || "",
                      tags,
                      status: asset.status || "confirmed",
                      metadata: nextMetadata,
                      data: { ...versionFields, definition: nextDefinition, representations: normalizedReps, ...(cleanedVoice ? { voice: cleanedVoice } : {}) },
                      updatedAt: now,
                  }
                : {
                      id: targetId,
                      kind: "entity",
                      category,
                      status: "confirmed",
                      title: trimmedTitle,
                      folderId: folderId || undefined,
                      coverUrl: cover?.url || "",
                      tags,
                      source: "主体卡",
                      metadata: nextMetadata,
                      data: { ...versionFields, definition: nextDefinition, representations: normalizedReps, ...(cleanedVoice ? { voice: cleanedVoice } : {}) },
                      createdAt: now,
                      updatedAt: now,
                  };

            const needsUnlockBeforeRelock =
                mode === "edit"
                && Boolean(asset)
                && entityCardIsLocked(asset)
                && locked
                && unlockedFromLockedRef.current
                && (coreChanged || projectExclusive !== entityCardIsProjectExclusive(asset));

            let savedAsset: EntityAsset;
            if (needsUnlockBeforeRelock) {
                const unlockedDraft: EntityAsset = {
                    ...candidate,
                    data: {
                        ...candidate.data,
                        locked: false,
                        lockedAt: undefined,
                    },
                };
                const unlockedSaved = await saveUnifiedEntityCardAsset(unlockedDraft);
                try {
                    savedAsset = await saveUnifiedEntityCardAsset({
                        ...unlockedSaved,
                        data: {
                            ...unlockedSaved.data,
                            locked: true,
                            lockedAt: now,
                        },
                        updatedAt: new Date().toISOString(),
                    });
                } catch (relockError) {
                    await Promise.all([
                        queryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() }),
                        queryClient.invalidateQueries({ queryKey: assetPickerQueryKey() }),
                        queryClient.invalidateQueries({ queryKey: assetFolderQueryKey() }),
                    ]);
                    onSaved?.(unlockedSaved);
                    const detail = relockError instanceof Error ? relockError.message : "重新锁定失败";
                    message.error(`修改已保存为 v${entityCardVersion(unlockedSaved)}，但自动重新锁定失败（${detail}），请手动点击「锁定定稿」`);
                    onClose();
                    return;
                }
            } else {
                savedAsset = await saveUnifiedEntityCardAsset(candidate);
            }
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetPickerQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetFolderQueryKey() }),
            ]);
            const label = ENTITY_CATEGORY_META[category].label;
            message.success(
                mode === "edit"
                    ? coreChanged
                        ? `${label}已升版至 v${nextVersion}${referencedShotCount > 0 ? `（画布中 ${referencedShotCount} 个旧镜头将显示升版提醒）` : ""}`
                        : `${label}已更新`
                    : `${label}已创建`,
            );
            onSaved?.(savedAsset);
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存主体卡失败");
        } finally {
            setSaving(false);
        }
    };

    const meta = ENTITY_CATEGORY_META[category];

    return (
        <AppModal
            open={open}
            title={null}
            footer={null}
            destroyOnHidden
            closable={!saving}
            mask={{ closable: !saving }}
            keyboard={!saving}
            width="min(1120px, calc(100vw - 32px))"
            onCancel={() => { if (!saving) onClose(); }}
            flush
        >
            <input
                ref={imageUploadInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    const files = Array.from(event.currentTarget.files || []);
                    event.currentTarget.value = "";
                    void handleUploadFiles(files);
                }}
            />
            <div className="flex h-[min(760px,calc(100dvh-48px))] min-h-0 flex-col overflow-hidden bg-background text-foreground">
                <div className="grid min-h-0 flex-1 grid-rows-[minmax(260px,42%)_minmax(0,1fr)] md:grid-cols-[minmax(0,1.15fr)_minmax(380px,1fr)] md:grid-rows-1">
                    <EntityCardRepresentationsSection
                        category={category}
                        readOnly={contentLocked}
                        aiGenerateTrigger={
                            <EntityCardAiGeneratePopover
                                category={category}
                                title={title}
                                definition={definition}
                                primaryRep={representations[0] || null}
                                disabled={contentLocked || remainingSlots <= 0 || uploadingImages || saving}
                                projectId={defaultCanvasId}
                                onGenerated={(rep) => {
                                    void ensurePersistableImageRep({
                                        url: rep.url || "",
                                        storageKey: rep.storageKey,
                                        width: rep.width,
                                        height: rep.height,
                                        role: rep.role,
                                        label: rep.label,
                                    });
                                }}
                            />
                        }
                        title={title}
                        representations={representations}
                        activeRep={activeRep}
                        uploadingImages={uploadingImages}
                        remainingSlots={remainingSlots}
                        imageUploadInputRef={imageUploadInputRef}
                        libraryImageAssets={libraryImageAssets}
                        canvasImageNodes={canvasImageNodes}
                        onSelectRep={setSelectedRepId}
                        onUpdateActiveRep={updateActiveRep}
                        onSetPrimary={handleSetPrimary}
                        onRemoveRep={handleRemoveRep}
                        onPickLibraryImage={handlePickLibraryImage}
                        onPickCanvasImage={handlePickCanvasImage}
                    />

                    <aside className="thin-scrollbar min-h-0 overflow-y-auto px-5 py-5 pr-12">
                        <header className="mb-4 space-y-3 border-b border-border pb-4">
                            <div className="flex items-center gap-2">
                                {mode === "create" ? (
                                    <div className="inline-flex rounded-lg border border-border bg-foreground/[.03] p-0.5" role="radiogroup" aria-label="主体卡类型">
                                        {ENTITY_CATEGORIES.map((item) => (
                                            <button
                                                key={item}
                                                type="button"
                                                role="radio"
                                                aria-checked={category === item}
                                                onClick={() => handleCategoryChange(item)}
                                                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${category === item ? "bg-background text-foreground shadow-sm" : "text-[var(--user-ink-muted)] hover:text-foreground"}`}
                                            >
                                                <EntityCategoryGlyph category={item} className="size-3.5" />
                                                <span>{ENTITY_CATEGORY_META[item].label}</span>
                                            </button>
                                        ))}
                                    </div>
                                ) : (
                                    <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-foreground/[.04] px-2.5 py-1 text-xs font-semibold">
                                        <EntityCategoryGlyph category={category} className="size-3.5" />
                                        <span>{meta.label}</span>
                                    </span>
                                )}
                            </div>
                            <EntityCardVersionLockBar
                                mode={mode}
                                version={currentVersion}
                                locked={locked}
                                projectExclusive={projectExclusive}
                                referencedShotCount={referencedShotCount}
                                disabled={saving}
                                onToggleLocked={(nextLocked) => {
                                    if (!nextLocked && mode === "edit" && asset && entityCardIsLocked(asset)) {
                                        unlockedFromLockedRef.current = true;
                                    }
                                    setLocked(nextLocked);
                                }}
                                onToggleProjectExclusive={setProjectExclusive}
                            />
                            <label className="grid gap-1">
                                <span className="text-xs font-medium text-[var(--user-ink-muted)]">名称（必填）</span>
                                <Input
                                    autoFocus
                                    disabled={contentLocked}
                                    placeholder={meta.placeholderTitle}
                                    value={title}
                                    maxLength={80}
                                    onChange={(event) => setTitle(event.target.value)}
                                />
                            </label>
                            <div className="grid gap-2.5 sm:grid-cols-2">
                                <label className="grid gap-1">
                                    <span className="text-xs text-[var(--user-ink-muted)]">归属文件夹</span>
                                    <Select
                                        size="small"
                                        value={folderId}
                                        options={folderOptions}
                                        aria-label="归属文件夹"
                                        onChange={(val) => setFolderId(val || "")}
                                    />
                                </label>
                                <label className="grid gap-1">
                                    <span className="text-xs text-[var(--user-ink-muted)]">所属项目 / 剧集名</span>
                                    <Input
                                        size="small"
                                        placeholder="例如：霓虹雨夜第一季"
                                        value={projectName}
                                        onChange={(event) => setProjectName(event.target.value)}
                                    />
                                </label>
                            </div>
                            <label className="grid gap-1">
                                <span className="text-xs text-[var(--user-ink-muted)]">标签（顿号或逗号分隔）</span>
                                <Input
                                    size="small"
                                    placeholder="例如：主角、现代、雨夜"
                                    value={tagsInput}
                                    onChange={(event) => setTagsInput(event.target.value)}
                                />
                            </label>
                        </header>

                        <fieldset disabled={contentLocked} className="m-0 min-w-0 space-y-4 border-0 p-0">
                            {category === "character" ? (
                                <>
                                    <div className="grid gap-2.5 sm:grid-cols-2">
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">剧情身份</span>
                                            <Input size="small" placeholder="例如：女主 / 刑警" value={definition.role || ""} onChange={(e) => updateDef("role", e.target.value)} />
                                        </label>
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">别名（便于搜索）</span>
                                            <Input size="small" placeholder="例如：晚晚、林警官" value={definition.aliasesText || ""} onChange={(e) => updateDef("aliasesText", e.target.value)} />
                                        </label>
                                    </div>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">外貌特征</span>
                                        <Input.TextArea rows={2} placeholder="年龄、五官、发型、标志性细节（如左眼角泪痣、银框眼镜）" value={definition.appearance || ""} onChange={(e) => updateDef("appearance", e.target.value)} />
                                    </label>
                                    <div className="grid gap-2.5 sm:grid-cols-2">
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">体型姿态</span>
                                            <Input size="small" placeholder="例如：168cm、修长挺拔" value={definition.physique || ""} onChange={(e) => updateDef("physique", e.target.value)} />
                                        </label>
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">性格气质</span>
                                            <Input size="small" placeholder="例如：冷静克制、警惕" value={definition.personality || ""} onChange={(e) => updateDef("personality", e.target.value)} />
                                        </label>
                                    </div>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">固定服装造型</span>
                                        <Input.TextArea rows={2} placeholder="服装款式、材质与配色（跨镜头锁定穿搭）" value={definition.clothing || ""} onChange={(e) => updateDef("clothing", e.target.value)} />
                                    </label>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">标志道具</span>
                                        <Input size="small" placeholder="例如：黑色折叠伞、旧怀表" value={definition.props || ""} onChange={(e) => updateDef("props", e.target.value)} />
                                    </label>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">一致性提示词</span>
                                        <Input.TextArea rows={2} placeholder="引用该角色卡时自动注入的一致性约束" value={definition.consistencyPrompt || ""} onChange={(e) => updateDef("consistencyPrompt", e.target.value)} />
                                    </label>

                                    <EntityCardVoiceSection
                                        open={open}
                                        value={voice}
                                        libraryAudioAssets={libraryAudioAssets}
                                        canvasAudioNodes={canvasAudioNodes}
                                        readOnly={contentLocked}
                                        onChange={setVoice}
                                    />
                                </>
                            ) : category === "environment" ? (
                                <>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">空间与环境描述</span>
                                        <Input.TextArea rows={3} placeholder="空间格局、天气、地面材质与整体视觉基调" value={definition.description || ""} onChange={(e) => updateDef("description", e.target.value)} />
                                    </label>
                                    <div className="grid gap-2.5 sm:grid-cols-2">
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">光影与时段</span>
                                            <Input size="small" placeholder="例如：深夜暴雨、青橙霓虹反光" value={definition.lighting || ""} onChange={(e) => updateDef("lighting", e.target.value)} />
                                        </label>
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">氛围与色彩</span>
                                            <Input size="small" placeholder="例如：冷蓝阴影、悬疑潮湿" value={definition.atmosphere || ""} onChange={(e) => updateDef("atmosphere", e.target.value)} />
                                        </label>
                                    </div>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">建筑与关键陈设</span>
                                        <Input.TextArea rows={2} placeholder="玻璃橱窗、货架、收银台、门牌等跨镜头固定元素" value={definition.architecture || ""} onChange={(e) => updateDef("architecture", e.target.value)} />
                                    </label>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">一致性提示词</span>
                                        <Input.TextArea rows={2} placeholder="引用该场景卡时自动注入的一致性约束" value={definition.consistencyPrompt || ""} onChange={(e) => updateDef("consistencyPrompt", e.target.value)} />
                                    </label>
                                </>
                            ) : (
                                <>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">外观与特征</span>
                                        <Input.TextArea rows={3} placeholder="造型结构、花纹、铭文与关键视觉辨识点" value={definition.description || ""} onChange={(e) => updateDef("description", e.target.value)} />
                                    </label>
                                    <div className="grid gap-2.5 sm:grid-cols-2">
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">材质与质感</span>
                                            <Input size="small" placeholder="例如：做旧黄铜、细微划痕" value={definition.material || ""} onChange={(e) => updateDef("material", e.target.value)} />
                                        </label>
                                        <label className="grid gap-1">
                                            <span className="text-xs font-medium text-[var(--user-ink-muted)]">尺寸比例</span>
                                            <Input size="small" placeholder="例如：掌心大小、直径 5cm" value={definition.sizeScale || ""} onChange={(e) => updateDef("sizeScale", e.target.value)} />
                                        </label>
                                    </div>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">使用方式与状态</span>
                                        <Input size="small" placeholder="例如：可掀盖露出破裂表盘" value={definition.usage || ""} onChange={(e) => updateDef("usage", e.target.value)} />
                                    </label>
                                    <label className="grid gap-1">
                                        <span className="text-xs font-medium text-[var(--user-ink-muted)]">一致性提示词</span>
                                        <Input.TextArea rows={2} placeholder="引用该道具卡时自动注入的一致性约束" value={definition.consistencyPrompt || ""} onChange={(e) => updateDef("consistencyPrompt", e.target.value)} />
                                    </label>
                                </>
                            )}
                        </fieldset>
                    </aside>
                </div>

                <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-background px-5 py-3">
                    <span className="text-xs text-[var(--user-ink-muted)]">
                        保存后可在资产库、任意画布以及提示词 @ 菜单中直接引用
                    </span>
                    <div className="flex items-center gap-2">
                        <Button disabled={saving} onClick={onClose}>取消</Button>
                        <Button type="primary" loading={saving} onClick={() => void handleSave()}>
                            {mode === "edit" ? "保存修改" : `创建${meta.label}`}
                        </Button>
                    </div>
                </footer>
            </div>
        </AppModal>
    );
}
