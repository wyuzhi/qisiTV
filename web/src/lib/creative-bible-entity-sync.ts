import { createClientId } from "@/lib/client-id";
import { entityCardCover, entityCardRepresentations, entityCardVersion, hasEntityCardCoreContentChanged } from "@/lib/entity-card";
import type { CreativeBibleCharacter, CreativeBibleLocation } from "@/services/api/creative-bible";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { EntityAsset, EntityRepresentation } from "@/stores/asset-types";
import type { CanvasNodeData } from "@/types/canvas";

function str(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

export function characterFromEntityCard(entity: EntityAsset): CreativeBibleCharacter {
    const def = entity.data.definition || {};
    const voice = entity.data.voice;
    const voiceSummary = voice?.instructions?.trim()
        || voice?.timbre?.trim()
        || str(def.voiceTimbre)
        || voice?.voiceName?.trim()
        || "";
    return {
        id: `char-${createClientId().slice(0, 8)}`,
        name: entity.title,
        appearance: [str(def.appearance), str(def.physique)].filter(Boolean).join("；"),
        wardrobe: [str(def.clothing), str(def.props)].filter(Boolean).join("；"),
        voice: voiceSummary,
        notes: str(def.consistencyPrompt),
        referenceAssetId: entity.id,
    };
}

export function locationFromEntityCard(entity: EntityAsset): CreativeBibleLocation {
    const def = entity.data.definition || {};
    return {
        id: `loc-${createClientId().slice(0, 8)}`,
        name: entity.title,
        description: [str(def.description), str(def.architecture)].filter(Boolean).join("；"),
        lighting: [str(def.lighting), str(def.atmosphere)].filter(Boolean).join("；"),
        notes: str(def.consistencyPrompt),
        referenceAssetId: entity.id,
    };
}

function representationsFromNodeFallback(
    existing: EntityAsset | undefined,
    referenceNodeId: string | undefined,
    nodes: CanvasNodeData[] = [],
): EntityRepresentation[] {
    const existingReps = existing ? entityCardRepresentations(existing) : [];
    if (existingReps.length) return existingReps;
    if (!referenceNodeId) return [];
    const node = nodes.find((item) => item.id === referenceNodeId);
    if (!node) return [];
    const storageKey = node.metadata?.storageKey;
    const resourceId = resourceIdFromStorageKey(storageKey);
    const url = resourceId ? resourceFileUrl(resourceId) : node.metadata?.characterCoverUrl || node.metadata?.content || "";
    if (!url && !resourceId) return [];
    return [{
        id: `rep-${createClientId().slice(0, 8)}`,
        role: "primary",
        ...(url ? { url } : {}),
        ...(storageKey || resourceId ? { storageKey: storageKey || resourceStorageKey(resourceId!) } : {}),
        ...(resourceId ? { resourceId } : {}),
    }];
}

export function buildEntityAssetFromBibleCharacter(
    char: CreativeBibleCharacter,
    existing?: EntityAsset,
    context: { canvasId?: string; projectName?: string; nodes?: CanvasNodeData[] } = {},
): EntityAsset {
    const now = new Date().toISOString();
    const representations = representationsFromNodeFallback(existing, char.referenceNodeId, context.nodes);
    const definition: Record<string, unknown> = {
        ...(existing?.data.definition || {}),
        ...(char.appearance?.trim() ? { appearance: char.appearance.trim() } : {}),
        ...(char.wardrobe?.trim() ? { clothing: char.wardrobe.trim() } : {}),
        ...(char.notes?.trim() ? { consistencyPrompt: char.notes.trim() } : {}),
    };
    const trimmedVoiceNote = char.voice?.trim() || "";
    const voice = existing?.data.voice
        ? {
              ...existing.data.voice,
              ...(trimmedVoiceNote ? { instructions: trimmedVoiceNote } : {}),
          }
        : trimmedVoiceNote
          ? { instructions: trimmedVoiceNote }
          : undefined;
    const cover = entityCardCover({ coverUrl: existing?.coverUrl || "", data: { definition, representations } });
    const title = char.name.trim();
    const prevVersion = existing ? entityCardVersion(existing) : 1;
    const nextVersion = existing && hasEntityCardCoreContentChanged(existing, {
        category: "character",
        title,
        definition,
        representations,
        voice,
    })
        ? prevVersion + 1
        : prevVersion;
    return {
        id: existing?.id || `entity-${createClientId()}`,
        kind: "entity",
        category: "character",
        status: existing?.status || "confirmed",
        title,
        coverUrl: cover?.url || existing?.coverUrl || "",
        tags: existing?.tags || ["角色卡"],
        folderId: existing?.folderId,
        source: existing?.source || "创作设定集",
        metadata: {
            ...(existing?.metadata || {}),
            savedToLibrary: true,
            ...(context.canvasId && !existing?.metadata?.canvasId ? { canvasId: context.canvasId } : {}),
            ...(context.projectName && !existing?.metadata?.projectName ? { projectName: context.projectName } : {}),
        },
        data: {
            version: nextVersion,
            ...(existing?.data.locked ? { locked: true } : {}),
            ...(existing?.data.lockedAt ? { lockedAt: existing.data.lockedAt } : {}),
            ...(existing?.data.projectExclusive ? { projectExclusive: true } : {}),
            ...(existing?.data.lastChangeNote ? { lastChangeNote: existing.data.lastChangeNote } : {}),
            definition,
            representations,
            ...(voice ? { voice } : {}),
        },
        createdAt: existing?.createdAt || now,
        updatedAt: now,
    };
}

export function buildEntityAssetFromBibleLocation(
    loc: CreativeBibleLocation,
    existing?: EntityAsset,
    context: { canvasId?: string; projectName?: string; nodes?: CanvasNodeData[] } = {},
): EntityAsset {
    const now = new Date().toISOString();
    const representations = representationsFromNodeFallback(existing, loc.referenceNodeId, context.nodes);
    const definition: Record<string, unknown> = {
        ...(existing?.data.definition || {}),
        ...(loc.description?.trim() ? { description: loc.description.trim() } : {}),
        ...(loc.lighting?.trim() ? { lighting: loc.lighting.trim() } : {}),
        ...(loc.notes?.trim() ? { consistencyPrompt: loc.notes.trim() } : {}),
    };
    const cover = entityCardCover({ coverUrl: existing?.coverUrl || "", data: { definition, representations } });
    const title = loc.name.trim();
    const prevVersion = existing ? entityCardVersion(existing) : 1;
    const nextVersion = existing && hasEntityCardCoreContentChanged(existing, {
        category: "environment",
        title,
        definition,
        representations,
    })
        ? prevVersion + 1
        : prevVersion;
    return {
        id: existing?.id || `entity-${createClientId()}`,
        kind: "entity",
        category: "environment",
        status: existing?.status || "confirmed",
        title,
        coverUrl: cover?.url || existing?.coverUrl || "",
        tags: existing?.tags || ["场景卡"],
        folderId: existing?.folderId,
        source: existing?.source || "创作设定集",
        metadata: {
            ...(existing?.metadata || {}),
            savedToLibrary: true,
            ...(context.canvasId && !existing?.metadata?.canvasId ? { canvasId: context.canvasId } : {}),
            ...(context.projectName && !existing?.metadata?.projectName ? { projectName: context.projectName } : {}),
        },
        data: {
            version: nextVersion,
            ...(existing?.data.locked ? { locked: true } : {}),
            ...(existing?.data.lockedAt ? { lockedAt: existing.data.lockedAt } : {}),
            ...(existing?.data.projectExclusive ? { projectExclusive: true } : {}),
            ...(existing?.data.lastChangeNote ? { lastChangeNote: existing.data.lastChangeNote } : {}),
            definition,
            representations,
        },
        createdAt: existing?.createdAt || now,
        updatedAt: now,
    };
}
