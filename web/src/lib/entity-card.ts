import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { Asset, EntityAsset, EntityCategory, EntityRepresentation, EntityVoiceBinding } from "@/stores/asset-types";
import type { CanvasNodeData } from "@/types/canvas";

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

export function entityCardSummaryLine(asset: Pick<EntityAsset, "title" | "category" | "coverUrl" | "data">): string {
    const category = normalizeEntityCategory(asset.category);
    const reps = entityCardRepresentations(asset);
    const def = asset.data?.definition || {};
    const parts: string[] = [entityCategoryLabel(category)];
    if (reps.length > 0) parts.push(`${reps.length} 张参考图`);
    if (entityCardHasVoice(asset)) parts.push("已绑音色");
    const snippet =
        trimmedField(def, "role")
        || trimmedField(def, "appearance")
        || trimmedField(def, "description")
        || trimmedField(def, "material")
        || trimmedField(def, "consistencyPrompt");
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
            labeled("空间环境", trimmedField(definition, "description")),
            labeled("光影与时段", trimmedField(definition, "lighting")),
            labeled("氛围与色彩", trimmedField(definition, "atmosphere")),
            labeled("建筑与陈设", trimmedField(definition, "architecture")),
            labeled("一致性要求", trimmedField(definition, "consistencyPrompt")),
        ].filter(Boolean);
        return [`【场景卡：${title}】`, ...parts].join("\n");
    }

    if (category === "prop") {
        const parts = [
            labeled("外观与特征", trimmedField(definition, "description")),
            labeled("材质质感", trimmedField(definition, "material")),
            labeled("尺寸比例", trimmedField(definition, "sizeScale")),
            labeled("使用与状态", trimmedField(definition, "usage")),
            labeled("一致性要求", trimmedField(definition, "consistencyPrompt")),
        ].filter(Boolean);
        return [`【道具卡：${title}】`, ...parts].join("\n");
    }

    const parts = [
        trimmedField(definition, "role"),
        trimmedField(definition, "appearance"),
        trimmedField(definition, "physique"),
        trimmedField(definition, "clothing"),
        trimmedField(definition, "personality"),
        trimmedField(definition, "props"),
        trimmedField(definition, "consistencyPrompt"),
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

export function entityAssetToInsertPayload(asset: EntityAsset): InsertAssetPayload {
    const category = normalizeEntityCategory(asset.category);
    const definition = asset.data?.definition || {};
    const reps = entityCardRepresentations(asset);
    const cover = entityCardCover(asset);
    const voice = asset.data?.voice;
    const hasVoice = entityCardHasVoice(asset);
    return {
        kind: "character",
        entityCategory: category,
        representationCount: reps.length,
        title: asset.title,
        assetId: asset.id,
        versionId: asset.primaryVersionId || asset.updatedAt || "unified-v1",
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
            && metadata.characterPrompt === patch.characterPrompt
            && metadata.characterCoverUrl === patch.characterCoverUrl
            && metadata.storageKey === patch.storageKey
            && metadata.characterVisualStatus === patch.characterVisualStatus
            && metadata.characterVoiceStatus === patch.characterVoiceStatus
            && metadata.characterVoiceName === patch.characterVoiceName
            && metadata.characterVoiceInstructions === patch.characterVoiceInstructions
            && JSON.stringify(metadata.characterDefinition) === JSON.stringify(patch.characterDefinition)
            && JSON.stringify(metadata.characterVoiceProfile) === JSON.stringify(patch.characterVoiceProfile)
        ) {
            return node;
        }
        changed = true;
        return { ...node, title: payload.title, metadata: { ...metadata, ...patch } };
    });
    return changed ? next : nodes;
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
