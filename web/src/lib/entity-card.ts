import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { ownedResourceIdFromMediaRef, resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { Asset, EntityAsset, EntityCategory, EntityRepresentation, EntityVoiceBinding } from "@/stores/asset-types";
import type { BoundEntityVersionSnapshot, CanvasNodeData } from "@/types/canvas";

export const ENTITY_CATEGORIES: readonly EntityCategory[] = ["character", "environment", "prop"];
export const MAX_ENTITY_REPRESENTATIONS = 8;

export const ENTITY_CATEGORY_META: Record<EntityCategory, { label: string; shortLabel: string; placeholderTitle: string }> = {
    character: { label: "角色卡", shortLabel: "角色", placeholderTitle: "例如：林晚（女主）" },
    environment: { label: "场景卡", shortLabel: "场景", placeholderTitle: "例如：霓虹雨夜便利店" },
    prop: { label: "道具卡", shortLabel: "道具", placeholderTitle: "例如：做旧黄铜怀表" },
};

export const ENTITY_REPRESENTATION_ROLES: Record<EntityCategory, Array<{ value: string; label: string }>> = {
    character: [
        { value: "primary", label: "主定妆" },
        { value: "turnaround_sheet", label: "三视图" },
        { value: "front", label: "正面" },
        { value: "side", label: "侧面" },
        { value: "back", label: "背面" },
        { value: "outfit", label: "换装" },
        { value: "expression", label: "表情" },
    ],
    environment: [
        { value: "primary", label: "主视角" },
        { value: "angle", label: "多角度" },
        { value: "lighting", label: "光影变体" },
        { value: "detail", label: "局部细节" },
        { value: "variant", label: "氛围变体" },
    ],
    prop: [
        { value: "primary", label: "主视图" },
        { value: "detail", label: "材质细节" },
        { value: "angle", label: "多角度" },
        { value: "variant", label: "状态变体" },
    ],
};

const ROLE_LABEL_MAP: Record<string, string> = {
    primary: "主图",
    turnaround_sheet: "三视图",
    front: "正面",
    side: "侧面",
    back: "背面",
    outfit: "换装",
    expression: "表情",
    expression_sheet: "表情表",
    angle: "多角度",
    lighting: "光影变体",
    detail: "细节",
    variant: "变体",
};

export function normalizeEntityCategory(category?: string): EntityCategory {
    if (category === "environment" || category === "prop") return category;
    return "character";
}

export function entityCategoryLabel(category?: string): string {
    return ENTITY_CATEGORY_META[normalizeEntityCategory(category)].label;
}

export function entityCategoryShortLabel(category?: string): string {
    return ENTITY_CATEGORY_META[normalizeEntityCategory(category)].shortLabel;
}

export function entityRepresentationRoleLabel(role?: string): string {
    const trimmed = (role || "").trim();
    return ROLE_LABEL_MAP[trimmed] || trimmed || "参考图";
}

export function entityCardRepresentations(asset: Pick<EntityAsset, "coverUrl" | "data">): EntityRepresentation[] {
    const raw = Array.isArray(asset.data?.representations) ? asset.data.representations : [];
    const normalized = raw
        .map((item, index): EntityRepresentation | null => {
            const resourceId = item.resourceId?.trim() || resourceIdFromStorageKey(item.storageKey);
            const storageKey = item.storageKey?.trim() || (resourceId ? resourceStorageKey(resourceId) : undefined);
            const url = item.url?.trim() || (resourceId ? resourceFileUrl(resourceId) : "");
            if (!url && !storageKey && !resourceId) return null;
            return {
                ...item,
                id: item.id?.trim() || `rep-${index + 1}`,
                role: item.role?.trim() || "primary",
                ...(url ? { url } : {}),
                ...(storageKey ? { storageKey } : {}),
                ...(resourceId ? { resourceId } : {}),
            };
        })
        .filter((item): item is EntityRepresentation => Boolean(item));
    if (normalized.length) return normalized;
    const coverUrl = asset.coverUrl?.trim();
    if (coverUrl) {
        const resourceId = resourceIdFromCoverUrl(coverUrl);
        return [{
            id: "rep-cover",
            role: "primary",
            url: coverUrl,
            ...(resourceId ? { resourceId, storageKey: resourceStorageKey(resourceId) } : {}),
        }];
    }
    return [];
}

export function entityCardCover(asset: Pick<EntityAsset, "coverUrl" | "data">): { url: string; storageKey?: string; resourceId?: string } | null {
    const reps = entityCardRepresentations(asset);
    const preferred =
        reps.find((item) => item.role === "primary")
        || reps.find((item) => item.role === "turnaround_sheet")
        || reps.find((item) => item.role === "front")
        || reps[0];
    if (preferred) {
        const url = preferred.url || (preferred.resourceId ? resourceFileUrl(preferred.resourceId) : "");
        if (url || preferred.storageKey) {
            return { url, storageKey: preferred.storageKey, resourceId: preferred.resourceId };
        }
    }
    const fallback = asset.coverUrl?.trim();
    return fallback ? { url: fallback } : null;
}

export function entityCardVoiceSampleResourceId(voice?: EntityVoiceBinding): string | undefined {
    if (!voice) return undefined;
    return voice.sampleResourceId?.trim() || resourceIdFromStorageKey(voice.sampleStorageKey) || undefined;
}

export function entityVoiceHasBinding(voice?: EntityVoiceBinding): boolean {
    if (!voice) return false;
    return Boolean(
        voice.voiceKey?.trim()
        || entityCardVoiceSampleResourceId(voice)
        || voice.sampleUrl?.trim(),
    );
}

export function entityCardHasVoice(asset: Pick<EntityAsset, "category" | "data">): boolean {
    if (normalizeEntityCategory(asset.category) !== "character") return false;
    return entityVoiceHasBinding(asset.data?.voice);
}

export function entityCardHasVoiceSample(asset: Pick<EntityAsset, "category" | "data">): boolean {
    if (normalizeEntityCategory(asset.category) !== "character") return false;
    const voice = asset.data?.voice;
    if (!voice) return false;
    return Boolean(entityCardVoiceSampleResourceId(voice) || voice.sampleUrl?.trim());
}

/** Count how many connected character card references carry an audio voice sample (for Seed Audio / dubbing preflight). */
export function countCharacterCardVoiceSamples(
    characterReferences: ReadonlyArray<{ nodeId?: string; assetId: string }>,
    assets: ReadonlyArray<Asset>,
    nodes?: ReadonlyArray<CanvasNodeData>,
): number {
    if (!characterReferences.length) return 0;
    const entityById = new Map<string, EntityAsset>();
    for (const asset of assets) {
        if (asset.kind === "entity" && !asset.primaryVersionId) {
            entityById.set(asset.id, asset);
        }
    }
    const nodeById = nodes ? new Map(nodes.map((item) => [item.id, item])) : null;
    let count = 0;
    for (const ref of characterReferences) {
        const entity = entityById.get(ref.assetId);
        if (entity) {
            if (entityCardHasVoiceSample(entity)) count += 1;
            continue;
        }
        const node = ref.nodeId ? nodeById?.get(ref.nodeId) : undefined;
        if (
            node?.metadata?.characterVoiceStatus === "ready" &&
            node.metadata.characterVoiceProfile?.provider === "custom_sample"
        ) {
            count += 1;
        }
    }
    return count;
}

export const ENTITY_DEFINITION_FIELD_ALIASES: Record<string, readonly string[]> = {
    role: ["身份", "角色定位", "定位"],
    appearance: ["外貌", "外貌特征", "脸型", "发型", "五官"],
    physique: ["体型", "身材", "年龄"],
    clothing: ["服装", "穿搭", "服饰"],
    personality: ["性格", "气质"],
    props: ["配饰", "道具", "随身物品"],
    description: ["外观", "空间", "陈设", "描述", "类型"],
    lighting: ["光源", "光影", "打光"],
    atmosphere: ["氛围", "窗外", "环境"],
    architecture: ["家具", "结构", "建筑"],
    material: ["材质", "质感"],
    sizeScale: ["尺寸", "比例"],
    usage: ["状态", "摆放", "用途", "剧情功能"],
    consistencyPrompt: ["一致性", "禁忌", "色彩规范"],
};

function definitionFieldValue(record: Record<string, unknown> | undefined, primaryKey: string): string {
    if (!record) return "";
    const direct = trimmedField(record, primaryKey);
    if (direct) return direct;
    const aliases = ENTITY_DEFINITION_FIELD_ALIASES[primaryKey] || [];
    const parts: string[] = [];
    for (const alias of aliases) {
        const val = trimmedField(record, alias);
        if (val && !parts.includes(val)) parts.push(val);
    }
    return parts.join("；");
}

export function buildEntityDefinitionDraft(definition?: Record<string, unknown> | null): Record<string, string> {
    const def = definition || undefined;
    const draft: Record<string, string> = {
        aliasesText: entityCardAliases(def || {}).join("、"),
    };
    for (const key of Object.keys(ENTITY_DEFINITION_FIELD_ALIASES)) {
        draft[key] = definitionFieldValue(def, key);
    }
    return draft;
}

export function applyEntityDefinitionDraftField(
    nextDefinition: Record<string, unknown>,
    options: {
        mode: "create" | "edit";
        rawExistingDef?: Record<string, unknown>;
        baselineDraft: Record<string, string>;
        key: string;
        value: string;
    },
): void {
    const { mode, rawExistingDef, baselineDraft, key, value } = options;
    const trimmed = value.trim();
    const baseline = (baselineDraft[key] || "").trim();
    if (mode === "create" || trimmed !== baseline) {
        if (trimmed) nextDefinition[key] = trimmed;
        else delete nextDefinition[key];
        for (const alias of ENTITY_DEFINITION_FIELD_ALIASES[key] || []) {
            delete nextDefinition[alias];
        }
        return;
    }
    if (rawExistingDef && key in rawExistingDef) {
        if (trimmed) nextDefinition[key] = trimmed;
        else delete nextDefinition[key];
    }
}

export function entityCardSummaryLine(asset: Pick<EntityAsset, "title" | "category" | "coverUrl" | "data">): string {
    const category = normalizeEntityCategory(asset.category);
    const reps = entityCardRepresentations(asset);
    const def = asset.data?.definition || {};
    const parts: string[] = [entityCategoryLabel(category)];
    if (reps.length > 0) parts.push(`${reps.length} 张参考图`);
    if (entityCardHasVoice(asset)) parts.push("已绑音色");
    const snippet =
        definitionFieldValue(def, "role")
        || definitionFieldValue(def, "appearance")
        || definitionFieldValue(def, "description")
        || definitionFieldValue(def, "material")
        || definitionFieldValue(def, "consistencyPrompt");
    if (snippet) {
        parts.push(snippet.length > 44 ? `${snippet.slice(0, 44)}…` : snippet);
    }
    return parts.join(" · ");
}

export function entityCardAliases(definition: Record<string, unknown>): string[] {
    if (!Array.isArray(definition.aliases)) return [];
    return definition.aliases
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean);
}

function trimmedField(record: Record<string, unknown>, key: string): string {
    const value = record[key];
    return typeof value === "string" ? value.trim() : "";
}

export function compileEntityReferencePrompt(asset: Pick<EntityAsset, "title" | "category" | "data">): string {
    const category = normalizeEntityCategory(asset.category);
    const definition = asset.data?.definition || {};
    const title = asset.title?.trim() || "未命名主体";

    if (category === "environment") {
        const parts = [
            labeled("空间环境", definitionFieldValue(definition, "description")),
            labeled("光影与时段", definitionFieldValue(definition, "lighting")),
            labeled("氛围与色彩", definitionFieldValue(definition, "atmosphere")),
            labeled("建筑与陈设", definitionFieldValue(definition, "architecture")),
            labeled("一致性要求", definitionFieldValue(definition, "consistencyPrompt")),
        ].filter(Boolean);
        return [`【场景卡：${title}】`, ...parts].join("\n");
    }

    if (category === "prop") {
        const parts = [
            labeled("外观与特征", definitionFieldValue(definition, "description")),
            labeled("材质质感", definitionFieldValue(definition, "material")),
            labeled("尺寸比例", definitionFieldValue(definition, "sizeScale")),
            labeled("使用与状态", definitionFieldValue(definition, "usage")),
            labeled("一致性要求", definitionFieldValue(definition, "consistencyPrompt")),
        ].filter(Boolean);
        return [`【道具卡：${title}】`, ...parts].join("\n");
    }

    const parts = [
        definitionFieldValue(definition, "role"),
        definitionFieldValue(definition, "appearance"),
        definitionFieldValue(definition, "physique"),
        definitionFieldValue(definition, "clothing"),
        definitionFieldValue(definition, "personality"),
        definitionFieldValue(definition, "props"),
        definitionFieldValue(definition, "consistencyPrompt"),
    ].filter(Boolean);
    return [`【角色卡：${title}】`, ...parts].join("\n");
}

function labeled(label: string, value: string): string {
    return value ? `${label}：${value}` : "";
}

export function entityAssetSearchText(asset: EntityAsset): string {
    const definition = asset.data?.definition || {};
    const voice = asset.data?.voice;
    const defStrings = Object.values(definition).flatMap((value) => {
        if (typeof value === "string") return [value];
        if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
        return [];
    });
    return [
        asset.title,
        entityCategoryLabel(asset.category),
        asset.source || "",
        asset.note || "",
        typeof asset.metadata?.projectName === "string" ? asset.metadata.projectName : "",
        ...(asset.tags || []),
        ...defStrings,
        voice?.voiceName || "",
        voice?.timbre || "",
        voice?.language || "",
        voice?.instructions || "",
    ]
        .join(" ")
        .toLowerCase();
}

export function entityCardVersion(asset?: Pick<EntityAsset, "data"> | null): number {
    const raw = asset?.data?.version;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

export function entityCardVersionLabel(version?: number): string {
    const safe = typeof version === "number" && Number.isFinite(version) && version >= 1 ? Math.floor(version) : 1;
    return `v${safe}`;
}

export function entityCardIsLocked(asset?: Pick<EntityAsset, "data"> | null): boolean {
    return asset?.data?.locked === true;
}

export function entityCardIsProjectExclusive(asset?: Pick<EntityAsset, "data"> | null): boolean {
    return asset?.data?.projectExclusive === true;
}

export function parseEntityVersionNumber(version?: number, versionId?: string): number {
    if (typeof version === "number" && Number.isFinite(version) && version >= 1) return Math.floor(version);
    const trimmed = (versionId || "").trim().replace(/^v/i, "");
    if (/^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (parsed >= 1 && parsed <= 1_000_000) return parsed;
    }
    return 1;
}

function canonicalizeEntityValue(value: unknown): unknown {
    if (value == null) return undefined;
    if (typeof value === "string") {
        const trimmed = value.trim();
        return trimmed ? trimmed : undefined;
    }
    if (Array.isArray(value)) {
        const clean = value.map(canonicalizeEntityValue).filter((item) => item !== undefined);
        return clean.length ? clean : undefined;
    }
    if (typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonicalizeEntityValue(v)] as const)
            .filter(([, v]) => v !== undefined);
        return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return value;
}

function entityCoreSignature(input: {
    category?: string;
    title?: string;
    definition?: Record<string, unknown>;
    representations?: EntityRepresentation[];
    voice?: EntityVoiceBinding;
}): string {
    const cleanVoice = canonicalizeEntityValue(input.voice) ?? null;
    const cleanDef = canonicalizeEntityValue(input.definition) ?? {};
    return JSON.stringify({
        category: normalizeEntityCategory(input.category),
        title: (input.title || "").trim(),
        definition: cleanDef,
        representations: (input.representations || []).map((r) => ({
            role: (r.role || "primary").trim() || "primary",
            label: (r.label || "").trim(),
            notes: typeof (r as Record<string, unknown>).notes === "string" ? String((r as Record<string, unknown>).notes).trim() : "",
            resourceId: (r.resourceId || resourceIdFromStorageKey(r.storageKey) || "").trim(),
            storageKey: (r.storageKey || "").trim(),
            url: (r.url || "").trim(),
        })),
        voice: cleanVoice,
    });
}

export function hasEntityCardCoreContentChanged(
    previous: Pick<EntityAsset, "category" | "title" | "data"> | null | undefined,
    next: {
        category?: string;
        title?: string;
        definition?: Record<string, unknown>;
        representations?: EntityRepresentation[];
        voice?: EntityVoiceBinding;
    },
): boolean {
    if (!previous) return true;
    return (
        entityCoreSignature({
            category: previous.category,
            title: previous.title,
            definition: previous.data?.definition,
            representations: previous.data?.representations,
            voice: previous.data?.voice,
        }) !== entityCoreSignature(next)
    );
}

export type StaleEntityVersionNotice = {
    assetId: string;
    title: string;
    usedVersion: number;
    currentVersion: number;
};

export function buildBoundEntityVersionSnapshots(
    characterReferences: ReadonlyArray<{ nodeId?: string; assetId: string }>,
    assets: ReadonlyArray<Asset>,
    nodes?: ReadonlyArray<CanvasNodeData>,
): BoundEntityVersionSnapshot[] {
    if (!characterReferences.length) return [];
    const entityById = new Map<string, EntityAsset>();
    for (const asset of assets) {
        if (asset.kind === "entity" && !asset.primaryVersionId) {
            entityById.set(asset.id, asset);
        }
    }
    const nodeById = nodes ? new Map(nodes.map((item) => [item.id, item])) : null;
    const seen = new Set<string>();
    const out: BoundEntityVersionSnapshot[] = [];
    for (const ref of characterReferences) {
        const assetId = ref.assetId?.trim();
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        const entity = entityById.get(assetId);
        const node = ref.nodeId ? nodeById?.get(ref.nodeId) : undefined;
        const version = entity
            ? entityCardVersion(entity)
            : parseEntityVersionNumber(node?.metadata?.entityVersion, node?.metadata?.characterVersionId);
        const title = (entity?.title || node?.metadata?.characterName || node?.title || "").trim();
        out.push({
            assetId,
            ...(title ? { title } : {}),
            version,
            versionLabel: entityCardVersionLabel(version),
        });
    }
    return out;
}

export function detectStaleEntityVersionsForNode(
    node: CanvasNodeData,
    assets: ReadonlyArray<Asset>,
    canvasNodes?: ReadonlyArray<CanvasNodeData>,
): StaleEntityVersionNotice[] {
    const snaps = node.metadata?.boundEntityVersions;
    if (!Array.isArray(snaps) || !snaps.length) return [];
    if (!node.metadata?.content && !node.metadata?.storageKey) return [];
    const currentById = new Map<string, { title: string; version: number }>();
    for (const item of canvasNodes || []) {
        if (item.metadata?.workflowKind === "character" && item.metadata.characterAssetId?.trim()) {
            const aid = item.metadata.characterAssetId.trim();
            const ver = parseEntityVersionNumber(item.metadata.entityVersion, item.metadata.characterVersionId);
            const title = (item.metadata.characterName || item.title || "").trim();
            const prev = currentById.get(aid);
            if (!prev || ver > prev.version) currentById.set(aid, { title, version: ver });
        }
    }
    for (const asset of assets) {
        if (asset.kind === "entity" && !asset.primaryVersionId) {
            currentById.set(asset.id, { title: asset.title, version: entityCardVersion(asset) });
        }
    }
    const stale: StaleEntityVersionNotice[] = [];
    for (const snap of snaps) {
        const aid = snap.assetId?.trim();
        if (!aid) continue;
        const usedVersion = parseEntityVersionNumber(snap.version, snap.versionLabel);
        const live = currentById.get(aid);
        if (!live || live.version <= usedVersion) continue;
        stale.push({
            assetId: aid,
            title: live.title || snap.title || aid,
            usedVersion,
            currentVersion: live.version,
        });
    }
    return stale;
}

export function countCanvasShotsReferencingEntity(assetId: string, nodes: ReadonlyArray<CanvasNodeData>): number {
    const clean = assetId.trim();
    if (!clean) return 0;
    let count = 0;
    for (const node of nodes) {
        const snaps = node.metadata?.boundEntityVersions;
        if (!Array.isArray(snaps) || (!node.metadata?.content && !node.metadata?.storageKey)) continue;
        if (snaps.some((snap) => snap.assetId === clean)) count += 1;
    }
    return count;
}

export function entityAssetToInsertPayload(asset: EntityAsset): InsertAssetPayload {
    const category = normalizeEntityCategory(asset.category);
    const definition = asset.data?.definition || {};
    const reps = entityCardRepresentations(asset);
    const cover = entityCardCover(asset);
    const voice = asset.data?.voice;
    const hasVoice = entityCardHasVoice(asset);
    const version = entityCardVersion(asset);
    const locked = entityCardIsLocked(asset);
    const projectExclusive = entityCardIsProjectExclusive(asset);
    return {
        kind: "character",
        entityCategory: category,
        representationCount: reps.length,
        entityVersion: version,
        entityLocked: locked,
        entityProjectExclusive: projectExclusive,
        title: asset.title,
        assetId: asset.id,
        versionId: asset.primaryVersionId || entityCardVersionLabel(version),
        prompt: compileEntityReferencePrompt(asset),
        aliases: entityCardAliases(definition),
        definition,
        coverUrl: cover?.url || undefined,
        storageKey: cover?.storageKey,
        visualStatus: reps.length > 0 ? "ready" : "missing",
        voiceStatus: hasVoice ? "ready" : "missing",
        voiceName: hasVoice ? (voice?.voiceName || voice?.voiceKey || (entityCardVoiceSampleResourceId(voice) || voice?.sampleUrl?.trim() ? "自定义音频样本" : undefined)) : undefined,
        voiceProfile: voice && hasVoice
            ? {
                  name: voice.voiceName || voice.voiceKey || "自定义音色",
                  provider: voice.provider || (entityCardVoiceSampleResourceId(voice) ? "custom_sample" : "openai_compatible"),
                  language: voice.language || trimmedField(definition, "voiceLanguage"),
                  timbre: voice.timbre || trimmedField(definition, "voiceTimbre"),
              }
            : undefined,
        voiceInstructions: voice?.instructions || undefined,
    };
}

function sameEntityCoverUrl(left?: string, right?: string): boolean {
    const a = left?.trim() || "";
    const b = right?.trim() || "";
    if (a === b) return true;
    const aId = ownedResourceIdFromMediaRef(undefined, a);
    const bId = ownedResourceIdFromMediaRef(undefined, b);
    return Boolean(aId && bId && aId === bId);
}

function canonicalEntityRecord(value: unknown): string {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "{}";
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined && item !== null && item !== "")
        .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(Object.fromEntries(entries));
}

export function refreshCanvasEntityReferenceNodes(nodes: CanvasNodeData[], assets: Asset[]): CanvasNodeData[] {
    const entitiesById = new Map(
        assets
            .filter((asset): asset is EntityAsset => asset.kind === "entity" && !asset.primaryVersionId)
            .map((asset) => [asset.id, asset]),
    );
    if (!entitiesById.size) return nodes;
    let changed = false;
    const next = nodes.map((node) => {
        const metadata = node.metadata;
        const assetId = metadata?.workflowKind === "character" ? metadata.characterAssetId?.trim() : "";
        const entity = assetId ? entitiesById.get(assetId) : undefined;
        if (!metadata || !entity || metadata.characterVersionPolicy === "pinned") return node;
        const payload = entityAssetToInsertPayload(entity);
        if (payload.kind !== "character") return node;
        const patch = {
            entityCategory: payload.entityCategory,
            entityRepresentationCount: payload.representationCount,
            entityVersion: payload.entityVersion || 1,
            entityLocked: payload.entityLocked || undefined,
            entityProjectExclusive: payload.entityProjectExclusive || undefined,
            characterVersionId: payload.versionId,
            characterName: payload.title,
            characterPrompt: payload.prompt,
            characterAliases: payload.aliases,
            characterDefinition: payload.definition,
            characterCoverUrl: payload.coverUrl,
            storageKey: payload.storageKey,
            characterVisualStatus: payload.visualStatus,
            characterVoiceStatus: payload.voiceStatus,
            characterVoiceName: payload.voiceName,
            characterVoiceProfile: payload.voiceProfile,
            characterVoiceInstructions: payload.voiceInstructions,
        };
        if (
            node.title === payload.title
            && metadata.entityCategory === patch.entityCategory
            && metadata.entityRepresentationCount === patch.entityRepresentationCount
            && metadata.entityVersion === patch.entityVersion
            && Boolean(metadata.entityLocked) === Boolean(patch.entityLocked)
            && Boolean(metadata.entityProjectExclusive) === Boolean(patch.entityProjectExclusive)
            && metadata.characterVersionId === patch.characterVersionId
            && metadata.characterPrompt === patch.characterPrompt
            && sameEntityCoverUrl(metadata.characterCoverUrl, patch.characterCoverUrl)
            && (metadata.storageKey || undefined) === (patch.storageKey || undefined)
            && metadata.characterVisualStatus === patch.characterVisualStatus
            && metadata.characterVoiceStatus === patch.characterVoiceStatus
            && (metadata.characterVoiceName || undefined) === (patch.characterVoiceName || undefined)
            && (metadata.characterVoiceInstructions || undefined) === (patch.characterVoiceInstructions || undefined)
            && canonicalEntityRecord(metadata.characterDefinition) === canonicalEntityRecord(patch.characterDefinition)
            && canonicalEntityRecord(metadata.characterVoiceProfile) === canonicalEntityRecord(patch.characterVoiceProfile)
        ) {
            return node;
        }
        changed = true;
        return { ...node, title: payload.title, metadata: { ...metadata, ...patch } };
    });
    return changed ? next : nodes;
}

export type EntityCardInitialDraft = {
    title?: string;
    definition?: Record<string, string>;
    representation?: {
        storageKey?: string;
        url?: string;
        width?: number;
        height?: number;
        label?: string;
        role?: string;
    };
};

export function buildEntityCardDraftFromNode(node: CanvasNodeData, category: EntityCategory): EntityCardInitialDraft {
    const rawTitle = (node.title || "").trim();
    const isGenericTitle = /^(图片节点|图片|Image)\s*\d*$/i.test(rawTitle);
    const prompt = typeof node.metadata?.prompt === "string" ? node.metadata.prompt.trim() : "";
    const contentUrl = typeof node.metadata?.content === "string" ? node.metadata.content.trim() : "";
    const storageKey = typeof node.metadata?.storageKey === "string" ? node.metadata.storageKey.trim() : undefined;
    const width = typeof node.metadata?.naturalWidth === "number" ? node.metadata.naturalWidth : undefined;
    const height = typeof node.metadata?.naturalHeight === "number" ? node.metadata.naturalHeight : undefined;
    const definition: Record<string, string> = {};
    if (prompt) {
        if (category === "character") {
            definition.appearance = prompt.slice(0, 360);
        } else {
            definition.description = prompt.slice(0, 360);
        }
        definition.consistencyPrompt = prompt.slice(0, 480);
    }
    return {
        title: isGenericTitle ? "" : rawTitle,
        definition,
        representation: storageKey || contentUrl
            ? {
                  storageKey,
                  url: contentUrl || undefined,
                  width,
                  height,
                  role: "primary",
                  label: category === "character" ? "定妆主图" : "主体参考图",
              }
            : undefined,
    };
}

export type EntityCardGeneratePreset = "portrait" | "turnaround";

export function buildEntityCardGeneratePrompt(
    category: EntityCategory,
    title: string,
    definition: Record<string, string>,
    preset: EntityCardGeneratePreset,
): string {
    const label = title.trim() || ENTITY_CATEGORY_META[category].label;
    const details = [
        definition.role?.trim() ? `身份：${definition.role.trim()}` : "",
        definition.appearance?.trim() ? `外貌：${definition.appearance.trim()}` : "",
        definition.physique?.trim() ? `体型：${definition.physique.trim()}` : "",
        definition.clothing?.trim() ? `服装：${definition.clothing.trim()}` : "",
        definition.personality?.trim() ? `气质：${definition.personality.trim()}` : "",
        definition.props?.trim() ? `道具：${definition.props.trim()}` : "",
        definition.description?.trim() ? `描述：${definition.description.trim()}` : "",
        definition.lighting?.trim() ? `光影：${definition.lighting.trim()}` : "",
        definition.atmosphere?.trim() ? `氛围：${definition.atmosphere.trim()}` : "",
        definition.architecture?.trim() ? `空间结构：${definition.architecture.trim()}` : "",
        definition.material?.trim() ? `材质细节：${definition.material.trim()}` : "",
        definition.sizeScale?.trim() ? `尺寸比例：${definition.sizeScale.trim()}` : "",
        definition.usage?.trim() ? `用途：${definition.usage.trim()}` : "",
        definition.consistencyPrompt?.trim() ? `一致性约束：${definition.consistencyPrompt.trim()}` : "",
    ].filter(Boolean);
    const body = details.length ? details.join("；") : label;

    if (preset === "turnaround") {
        if (category === "character") {
            return `专业影视角色设定三视图（Character Turnaround Sheet），16:9 横屏，简洁中性浅灰纯色背景，平视均匀柔光，无文字无水印无边框。同一位角色「${label}」并排展示正面、正侧面、背面三张全身立姿，五官、发型、身高比例与穿搭细节在三个视角下严格完全一致：${body}。`;
        }
        if (category === "prop") {
            return `影视道具多角度设定三视图，16:9 横屏，简洁中性纯色影棚背景，均匀布光，无文字无水印。同一件道具「${label}」并排展示正面、45度侧面与背面/细节特写，结构、材质与比例严格一致：${body}。`;
        }
        return `影视场景多机位设定参考图，16:9 横屏，清晰展示同一场景「${label}」的全景空间布局、核心陈设与光影色温，电影写实质感，无文字无水印：${body}。`;
    }

    if (category === "character") {
        return `9:16 竖屏影视角色定妆主图，中近景人像，电影级写实质感与皮肤细节，柔和自然布光，清晰呈现面部五官、发型与服装质感，无文字无水印。角色「${label}」：${body}。`;
    }
    if (category === "prop") {
        return `1:1 影棚级影视道具主体定妆图，居中特写，清晰呈现结构、材质纹理与色泽，简洁背景，无文字无水印。道具「${label}」：${body}。`;
    }
    return `16:9 电影级场景概念定妆图，清晰呈现空间纵深、主光与辅光氛围，无人物遮挡主体空间，无文字无水印。场景「${label}」：${body}。`;
}

function resourceIdFromCoverUrl(url: string): string | undefined {
    const match = url.match(/\/(?:api\/)?resources\/([^/?#]+)\/file/i);
    if (!match?.[1]) return undefined;
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return match[1];
    }
}

// Non-persisted in-memory live snapshot of unified Subject Cards hydrated by
// CanvasEntityReferenceSync (which reads SQLite personal library via React Query
// where Zustand useAssetStore may remain empty on desktop/single-source mode).
let liveEntityCardsSnapshot: readonly EntityAsset[] = [];
const liveEntityCardListeners = new Set<() => void>();

export function subscribeLiveEntityCards(listener: () => void): () => void {
    liveEntityCardListeners.add(listener);
    return () => {
        liveEntityCardListeners.delete(listener);
    };
}

export function getLiveEntityCardsSnapshot(): readonly EntityAsset[] {
    return liveEntityCardsSnapshot;
}

export function publishLiveEntityCards(assets: ReadonlyArray<Asset>, canvasNodes?: ReadonlyArray<CanvasNodeData>): void {
    const byId = new Map<string, EntityAsset>();
    for (const node of canvasNodes || []) {
        if (node.metadata?.workflowKind !== "character") continue;
        const aid = node.metadata.characterAssetId?.trim();
        if (!aid) continue;
        const ver = parseEntityVersionNumber(node.metadata.entityVersion, node.metadata.characterVersionId);
        const title = (node.metadata.characterName || node.title || "").trim();
        const prev = byId.get(aid);
        if (!prev || ver > entityCardVersion(prev)) {
            byId.set(aid, {
                id: aid,
                kind: "entity",
                category: normalizeEntityCategory(node.metadata.entityCategory),
                status: "confirmed",
                title,
                coverUrl: node.metadata.characterCoverUrl || "",
                tags: [],
                data: {
                    version: ver,
                    locked: node.metadata.entityLocked === true,
                    projectExclusive: node.metadata.entityProjectExclusive === true,
                    definition: {},
                },
                createdAt: "",
                updatedAt: "",
            });
        }
    }
    for (const item of assets) {
        if (item.kind === "entity" && !item.primaryVersionId) {
            const prev = byId.get(item.id);
            if (!prev || entityCardVersion(item) >= entityCardVersion(prev)) {
                byId.set(item.id, item);
            }
        }
    }
    const entities = [...byId.values()];
    const prev = liveEntityCardsSnapshot;
    if (
        prev.length === entities.length &&
        prev.every((item, idx) => {
            const next = entities[idx];
            return (
                item.id === next.id &&
                item.title === next.title &&
                entityCardVersion(item) === entityCardVersion(next) &&
                entityCardIsLocked(item) === entityCardIsLocked(next)
            );
        })
    ) {
        return;
    }
    liveEntityCardsSnapshot = entities;
    for (const listener of liveEntityCardListeners) {
        listener();
    }
}
