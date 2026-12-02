import { nanoid } from "nanoid";
import localforage from "localforage";
import { parseAssetRecord } from "@/lib/asset-record";
import { getActiveUserScope } from "@/lib/user-scope";
import { readUploadImageSize } from "@/lib/canvas/canvas-file-upload";
import { probeMediaMetadata, type MediaMetadata } from "@/lib/media-metadata";
import { ownedResourceIdFromMediaRef, resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { putWorkspaceAsset } from "@/services/api/workspace-data";
import { runAssetStoreProjection, useAssetStore } from "@/stores/use-asset-store";
import { mergeWorkspaceAssetReceipt } from "@/services/workspace-asset-repository";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { AssistantAttachment, AssistantAttachmentPurpose, AssistantSkillSelection } from "@/services/api/agent-assistant";

export const ASSISTANT_ATTACHMENT_PURPOSES: { value: AssistantAttachmentPurpose; label: string }[] = [
    { value: "analysis", label: "仅分析" }, { value: "reference", label: "参考资料" }, { value: "character", label: "人物参考" }, { value: "scene", label: "场景参考" },
    { value: "style", label: "风格参考" }, { value: "motion", label: "运镜参考" }, { value: "first-frame", label: "首帧" },
    { value: "last-frame", label: "尾帧" }, { value: "rhythm", label: "节奏参考" }, { value: "sound", label: "声音参考" },
];
export function assistantAttachmentPurposes(kind: AssistantAttachment["kind"]) {
    const allowed: Record<AssistantAttachment["kind"], AssistantAttachmentPurpose[]> = {
        image: ["analysis", "character", "scene", "style", "first-frame", "last-frame"],
        video: ["analysis", "character", "scene", "style", "motion", "rhythm"],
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
export function attachmentRangeError(attachment: AssistantAttachment): string | null {
    if (attachment.kind === "file" || attachment.kind === "image") return null;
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
export function attachmentFromCanvasReference(reference: CanvasResourceReference): AssistantAttachment {
    if (!["image", "video", "audio"].includes(reference.kind)) throw new Error("请选择图片、视频或音频素材");
    const resourceId = ownedResourceIdFromMediaRef(reference.storageKey, reference.mediaUrl || reference.previewUrl);
    if (!resourceId) throw new Error("这个素材还没有保存到工作区，请先保存素材");
    return { resourceId, kind: reference.kind as AssistantAttachment["kind"], name: reference.title || reference.label, mimeType: "", bytes: 0,
        purpose: "analysis", ...(reference.assetId ? { assetId: reference.assetId } : { nodeId: reference.nodeId }) };
}
const drafts = localforage.createInstance({ name: "beeftv-assistant-input", storeName: "drafts" });
const draftWrites = new Map<string, Promise<unknown>>();
export type AssistantInputDraft = { text: string; attachments: AssistantAttachment[]; skills: AssistantSkillSelection[];
    requestedSkillId?: string;
    resultSelection?: { sessionId: string; nodeIds: string[] } | null };
export async function readAssistantInputDraft(canvasId: string) {
    const key = `${getActiveUserScope()}:${canvasId}`;
    await draftWrites.get(key)?.catch(() => undefined);
    return drafts.getItem<AssistantInputDraft>(key);
}
export async function saveAssistantInputDraft(canvasId: string, draft: AssistantInputDraft) {
    const key = `${getActiveUserScope()}:${canvasId}`;
    const write = (draftWrites.get(key) || Promise.resolve()).catch(() => undefined).then(() => drafts.setItem(key, draft));
    draftWrites.set(key, write);
    try { await write; } finally { if (draftWrites.get(key) === write) draftWrites.delete(key); }
}
