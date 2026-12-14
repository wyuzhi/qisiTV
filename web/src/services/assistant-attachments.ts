import { nanoid } from "nanoid";
import localforage from "localforage";
import { parseAssetRecord } from "@/lib/asset-record";
import { getActiveUserScope } from "@/lib/user-scope";
import { readUploadImageSize } from "@/lib/canvas/canvas-file-upload";
import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { probeMediaMetadata, type MediaMetadata } from "@/lib/media-metadata";
import { ownedResourceIdFromMediaRef, resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { putWorkspaceAsset } from "@/services/api/workspace-data";
import { runAssetStoreProjection, useAssetStore } from "@/stores/use-asset-store";
import { mergeWorkspaceAssetReceipt } from "@/services/workspace-asset-repository";
import { getExternalAssetSnapshot, rememberExternalAssetSnapshot } from "@/hooks/use-external-asset-sources";
import {
    canvasExternalAssetMentionToken,
    canvasResourceMentionToken,
    referencedExternalAssetIdsInPrompt,
    type CanvasResourceReference,
} from "@/lib/canvas/canvas-resource-references";
import {
    normalizeProviderExternalAssetRef,
    parseExternalAssetScheme,
    stripExternalAssetPrefix,
    type ProviderExternalAssetSnapshot,
} from "@/lib/provider-external-assets";
import type {
    AgentChatReference,
    AssistantAttachment,
    AssistantAttachmentPurpose,
    AssistantSkillSelection,
} from "@/services/api/agent-assistant";

export const ASSISTANT_ATTACHMENT_PURPOSES: { value: AssistantAttachmentPurpose; label: string }[] = [
    { value: "analysis", label: "仅分析" }, { value: "reference", label: "参考资料" }, { value: "character", label: "人物参考" }, { value: "scene", label: "场景参考" },
    { value: "style", label: "风格参考" }, { value: "motion", label: "运镜参考" }, { value: "first-frame", label: "首帧" },
    { value: "last-frame", label: "尾帧" }, { value: "rhythm", label: "节奏参考" }, { value: "sound", label: "声音参考" },
];
export function assistantAttachmentPurposes(kind: "audio" | "file") {
    const allowed: Record<typeof kind, AssistantAttachmentPurpose[]> = {
        audio: ["analysis", "rhythm", "sound"],
        file: ["analysis", "reference"],
    };
    return ASSISTANT_ATTACHMENT_PURPOSES.filter(item => allowed[kind].includes(item.value));
}
export function attachmentKind(mimeType: string): AssistantAttachment["kind"] {
    const normalized = (mimeType || "").trim().toLowerCase();
    if (normalized.startsWith("image/")) return "image";
    if (normalized.startsWith("video/")) return "video";
    if (normalized.startsWith("audio/")) return "audio";
    return "file";
}
export function isAssistantVisualAttachment(attachment: AssistantAttachment) {
    return attachment.kind === "image" || attachment.kind === "video";
}

export function assistantAttachmentMentionToken(attachment: AssistantAttachment) {
    const identity = attachment.mentionId || `${attachment.resourceId}:${attachment.assetId || attachment.nodeId || ""}`;
    return `@[attachment:${identity}]`;
}

export function restoreAssistantDraftAttachments(attachments: AssistantAttachment[]) {
    const seen = new Set<string>();
    return attachments.map(attachment => {
        if (!isAssistantVisualAttachment(attachment)) return attachment;
        const token = assistantAttachmentMentionToken(attachment);
        const { start: _start, end: _end, ...visual } = attachment;
        const restored: AssistantAttachment = { ...visual, purpose: "analysis" };
        if (seen.has(token)) restored.mentionId = nanoid();
        seen.add(assistantAttachmentMentionToken(restored));
        return restored;
    });
}

export function assistantAttachmentMentionReferences(attachments: AssistantAttachment[]): CanvasResourceReference[] {
    const references = new Map<string, CanvasResourceReference>();
    attachments.filter(isAssistantVisualAttachment).forEach((attachment, index) => {
        const mentionToken = assistantAttachmentMentionToken(attachment);
        if (references.has(mentionToken)) return;
        const label = `${attachment.kind === "video" ? "视频" : "图片"} ${index + 1}`;
        const storageKey = resourceStorageKey(attachment.resourceId);
        references.set(mentionToken, {
            id: mentionToken,
            nodeId: "",
            kind: attachment.kind === "video" ? "video" : "image",
            label,
            title: label,
            text: attachment.name,
            active: true,
            mentionToken,
            storageKey,
            ...(attachment.kind === "video" ? { videoPreviewSource: { metadata: { storageKey } } } : {}),
        });
    });
    return [...references.values()];
}

export function attachmentRangeError(attachment: AssistantAttachment): string | null {
    if (attachment.kind !== "audio") return null;
    if (attachment.start === undefined && attachment.end === undefined) return null;
    const start = attachment.start ?? 0, end = attachment.end;
    if (!Number.isFinite(start) || start < 0 || end === undefined || !Number.isFinite(end) || end <= start) return "请填写有效的起止时间（秒）";
    if (attachment.durationMs && end * 1000 > attachment.durationMs + 50) return "结束时间超过素材时长";
    return null;
}
export async function uploadAssistantAttachment(file: File, identity = nanoid()): Promise<AssistantAttachment> {
    const kind = attachmentKind(file.type);
    if (kind === "file") {
        const resource = await uploadResourceFile(file, "file", { fileName: file.name, idempotencyKey: `assistant:${identity}` });
        if (!resource.id || resource.status !== "ready") throw new Error("文件尚未保存成功，请重试上传");
        return {
            resourceId: resource.id,
            kind: "file",
            name: file.name,
            mimeType: resource.mimeType || file.type || "application/octet-stream",
            bytes: resource.size || file.size,
            purpose: "analysis",
        };
    }
    const metadata: MediaMetadata | undefined = kind === "image" ? await readUploadImageSize(file) : await probeMediaMetadata(file);
    const resource = await uploadResourceFile(file, kind, { ...metadata, fileName: file.name, idempotencyKey: `assistant:${identity}` });
    if (!resource.id || resource.status !== "ready") throw new Error("素材文件尚未保存成功，请重试上传");
    const url = resourceFileUrl(resource.id), now = new Date().toISOString();
    const positive = (value?: number) => value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
    const durationMs = positive(resource.durationMs) ?? metadata?.durationMs;
    const asset = parseAssetRecord({ id: identity, kind, title: file.name, coverUrl: kind === "image" ? url : "", category: "material", tags: [], status: "confirmed",
        source: "创作助手", createdAt: now, updatedAt: now,
        data: { ...(kind === "image" ? { dataUrl: url } : { url }), storageKey: resourceStorageKey(resource.id),
            width: metadata?.width ?? positive(resource.width) ?? 0, height: metadata?.height ?? positive(resource.height) ?? 0,
            durationMs, bytes: resource.size || file.size, mimeType: resource.mimeType || file.type },
    });
    const receipt = await putWorkspaceAsset(identity, asset);
    if (receipt.asset?.id !== identity) throw new Error("素材登记没有完成，请重新读取素材库后再试");
    // This is an accepted canonical write, not a second asset or a new local draft.
    runAssetStoreProjection(() => useAssetStore.setState(state => {
        const live = state.assets.find(item => item.id === identity);
        const saved = live || parseAssetRecord({ ...asset, ...mergeWorkspaceAssetReceipt(asset, asset, receipt.asset),
            createdAt: receipt.asset.createdAt || asset.createdAt, updatedAt: receipt.asset.updatedAt || asset.updatedAt });
        return { assets: live ? state.assets : [...state.assets, saved] };
    }));
    return { resourceId: resource.id, assetId: identity, kind, name: file.name, mimeType: resource.mimeType || file.type, bytes: resource.size || file.size, durationMs, purpose: "analysis" };
}
const EXTERNAL_ASSET_CANONICAL_ID_PATTERN = /^external:[A-Za-z0-9._:/-]{1,180}$/;

function isValidCanonicalExternalAssetId(id: string): boolean {
    if (!EXTERNAL_ASSET_CANONICAL_ID_PATTERN.test(id)) return false;
    const rest = id.slice("external:".length);
    if (!rest || rest.startsWith("/") || rest.endsWith("/") || rest.includes("//") || rest.includes("..")) {
        return false;
    }
    return true;
}

export type AssistantExternalChatReference = Extract<AgentChatReference, { kind: "external" }>;

export type AssistantCanvasReferenceSelection =
    | { kind: "attachment"; attachment: AssistantAttachment }
    | { kind: "external"; key: string; mentionToken: string; snapshot: ProviderExternalAssetSnapshot };

export function resolveAssistantAssetSelection(payload: InsertAssetPayload) {
    const { assetId, title, kind } = payload;
    if (!assetId) throw new Error(`无法引用素材「${title}」`);
    const storageKey = "storageKey" in payload ? payload.storageKey : undefined;
    const localPreviewUrl = kind === "image"
        ? payload.dataUrl
        : kind === "character"
            ? payload.coverUrl
            : undefined;
    const reference: CanvasResourceReference = {
        id: `asset:${assetId}`,
        nodeId: "",
        assetId,
        kind,
        title,
        label: title,
        ...(localPreviewUrl ? { previewUrl: localPreviewUrl } : {}),
        ...(kind === "video" ? {
            mediaUrl: payload.url,
            videoPreviewSource: { metadata: { content: payload.url, storageKey } },
        } : {}),
        ...(storageKey ? { storageKey } : {}),
        active: false,
    };
    if (!assetId.startsWith("external:")) return { token: canvasResourceMentionToken(reference), reference };
    const providerAsset = "providerAsset" in payload ? payload.providerAsset : undefined;
    if (!providerAsset) throw new Error(`请先将「${title}」保存到 BeefTV 资产库，再添加到对话。`);
    const externalPreviewUrl = kind === "image"
        ? payload.dataUrl
        : kind === "character"
            ? payload.coverUrl
            : kind === "text"
                ? undefined
                : payload.url;
    const external = snapshotFromExternalMentionReference({ ...reference, externalAssetId: assetId, providerAsset, previewUrl: externalPreviewUrl });
    if (!external) throw new Error(`外部素材「${title}」缺少可用引用。`);
    return { token: canvasExternalAssetMentionToken(external.key), reference, external };
}

export function snapshotFromExternalMentionReference(
    reference: CanvasResourceReference,
): { key: string; snapshot: ProviderExternalAssetSnapshot } | null {
    const rawKey = reference.externalAssetId
        ? stripExternalAssetPrefix(reference.externalAssetId.trim())
        : reference.providerAsset?.uri
            ? `${(reference.providerAsset.sourceId || "canvas").trim().replace(/[^A-Za-z0-9._:-]+/g, "-") || "canvas"}:${(reference.nodeId || reference.id || "item").trim().replace(/[^A-Za-z0-9._:-]+/g, "-") || "item"}`
            : "";
    if (!rawKey) return null;
    const existing = getExternalAssetSnapshot(rawKey);
    const providerAsset = normalizeProviderExternalAssetRef(reference.providerAsset || existing?.providerAsset, {
        sourceId: reference.externalSourceId,
        sourceName: reference.externalSourceName,
    });
    if (!providerAsset || !parseExternalAssetScheme(providerAsset.uri)) return null;
    const kind = reference.kind === "video" || reference.kind === "audio"
        ? reference.kind
        : existing?.kind || "image";
    const previewUrl = reference.previewUrl || existing?.previewUrl;
    const snapshot: ProviderExternalAssetSnapshot = {
        ...(existing || {}),
        id: rawKey,
        title: (reference.title || existing?.title || reference.label || rawKey).trim(),
        kind,
        ...(previewUrl ? { previewUrl } : {}),
        providerAsset,
    };
    rememberExternalAssetSnapshot(snapshot);
    return { key: rawKey, snapshot };
}

export function resolveCanvasReferenceForAssistant(reference: CanvasResourceReference): AssistantCanvasReferenceSelection {
    if (!["image", "video", "audio"].includes(reference.kind)) throw new Error("请选择图片、视频或音频素材");
    const resourceId = ownedResourceIdFromMediaRef(reference.storageKey, reference.mediaUrl || reference.previewUrl);
    if (resourceId) {
        return {
            kind: "attachment",
            attachment: {
                resourceId,
                kind: reference.kind as AssistantAttachment["kind"],
                name: reference.title || reference.label,
                mimeType: "",
                bytes: 0,
                purpose: "analysis",
                ...(reference.kind !== "audio" ? { mentionId: nanoid() } : {}),
                ...(reference.assetId ? { assetId: reference.assetId } : { nodeId: reference.nodeId }),
            },
        };
    }
    if (reference.providerAsset?.uri) {
        if (!parseExternalAssetScheme(reference.providerAsset.uri)) {
            throw new Error("这个外部素材标识格式无效，请重新从外部素材库选择");
        }
        const resolved = snapshotFromExternalMentionReference(reference);
        if (!resolved) {
            throw new Error("这个外部素材缺少有效标识，请重新从外部素材库选择");
        }
        return {
            kind: "external",
            key: resolved.key,
            mentionToken: canvasExternalAssetMentionToken(resolved.key),
            snapshot: resolved.snapshot,
        };
    }
    throw new Error("这个素材还没有保存到工作区，请先保存素材");
}

export function resolveAssistantExternalChatReferences(
    text: string,
    externalReferences: Record<string, ProviderExternalAssetSnapshot> = {},
): { ok: true; references: AssistantExternalChatReference[] } | { ok: false; error: string } {
    const mentionedIds = referencedExternalAssetIdsInPrompt(text);
    if (!mentionedIds.length) return { ok: true, references: [] };
    const references: AssistantExternalChatReference[] = [];
    for (const rawId of mentionedIds) {
        const key = stripExternalAssetPrefix(rawId.trim());
        const canonicalId = key ? `external:${key}` : "";
        if (!isValidCanonicalExternalAssetId(canonicalId)) {
            return { ok: false, error: `引用的外部素材标识无效（${rawId}），请重新通过 @ 菜单选择外部素材后再发送。` };
        }
        const snapshot = externalReferences[key] || externalReferences[canonicalId] || getExternalAssetSnapshot(key);
        if (!snapshot) {
            return { ok: false, error: `引用的外部素材（${key}）缺少有效快照，请重新通过 @ 菜单选择外部素材后再发送。` };
        }
        if (snapshot.kind !== "image" && snapshot.kind !== "video" && snapshot.kind !== "audio") {
            return { ok: false, error: `引用的外部素材「${snapshot.title || key}」类型不受支持，请重新选择后再发送。` };
        }
        const providerAsset = normalizeProviderExternalAssetRef(snapshot.providerAsset);
        if (!providerAsset || !parseExternalAssetScheme(providerAsset.uri)) {
            return { ok: false, error: `引用的外部素材「${snapshot.title || key}」缺少有效的外部素材标识，请重新通过 @ 菜单选择后再发送。` };
        }
        references.push({
            kind: "external",
            id: canonicalId,
            externalAsset: {
                ...snapshot,
                id: canonicalId,
                title: (snapshot.title || key).trim(),
                kind: snapshot.kind,
                providerAsset,
            },
        });
    }
    return { ok: true, references };
}

export function attachmentFromCanvasReference(reference: CanvasResourceReference): AssistantAttachment {
    const resolved = resolveCanvasReferenceForAssistant(reference);
    if (resolved.kind !== "attachment") {
        throw new Error("请通过外部素材引用使用该渠道素材");
    }
    return resolved.attachment;
}
const drafts = localforage.createInstance({ name: "beeftv-assistant-input", storeName: "drafts" });
const draftWrites = new Map<string, Promise<unknown>>();
const DRAFT_READ_TIMEOUT_MS = 8_000;
export const CREATE_LAUNCHPAD_DRAFT_KEY = "__create_launchpad__";
export type AssistantInputDraft = { text: string; attachments: AssistantAttachment[]; skills: AssistantSkillSelection[];
    externalReferences?: Record<string, ProviderExternalAssetSnapshot>;
    requestedSkillId?: string;
    template?: { prompt: string; starterId?: string; skillId?: string };
    automaticSkillId?: string;
    resultSelection?: { sessionId: string; nodeIds: string[] } | null };
export type PreparedAssistantInputDraft = {
    identity: string;
    scope: string;
    draft: AssistantInputDraft | null | undefined;
};
export async function readAssistantInputDraft(canvasId: string) {
    const key = `${getActiveUserScope()}:${canvasId}`;
    const pendingWrite = draftWrites.get(key)?.catch(() => undefined);
    const read = Promise.resolve(pendingWrite).then(() => drafts.getItem<AssistantInputDraft>(key));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            read,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("读取草稿超时")), DRAFT_READ_TIMEOUT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
export async function saveAssistantInputDraft(canvasId: string, draft: AssistantInputDraft) {
    const key = `${getActiveUserScope()}:${canvasId}`;
    const write = (draftWrites.get(key) || Promise.resolve()).catch(() => undefined).then(() => drafts.setItem(key, draft));
    draftWrites.set(key, write);
    try { await write; } finally { if (draftWrites.get(key) === write) draftWrites.delete(key); }
}
