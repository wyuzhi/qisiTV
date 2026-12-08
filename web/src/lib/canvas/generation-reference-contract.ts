import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { assertCanvasImageReferenceTable, findCanvasImageReferenceTableError, type CanvasImageTableReference } from "@/lib/canvas/canvas-reference-table";

export type BoundMediaMention = {
    token: string;
    kind: "image" | "video" | "audio";
    referenceId: string;
};

export type CharacterReferenceBinding = {
    role: number;
    name: string;
    entityCategory?: "character" | "environment" | "prop";
    imageIds: string[];
    audioIds: string[];
};

type ReferenceContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    boundMediaMentions?: BoundMediaMention[];
    imageReferenceTableReferences?: CanvasImageTableReference[];
};

function prepareBoundMediaReferences<T extends ReferenceContext>(context: T, strict: boolean) {
    const bindings = new Map((context.boundMediaMentions || []).map((binding) => [binding.token, binding]));
    const occurrences = Array.from(context.prompt.matchAll(/@\[(?:node|asset|external):[^\]]+\]/gu));
    const mentions = occurrences.flatMap((match) => {
        const binding = bindings.get(match[0]);
        if (!binding) {
            if (strict) throw new Error(`引用 ${match[0]} 没有对应的素材，请重新选择后再生成`);
            return [];
        }
        return [binding];
    });
    const { referenceImages, referenceVideos, referenceAudios } = context;
    const labels = new Map<string, string>();
    const boundImageSlots = new Map<string, number>();
    const arrays = { image: referenceImages, video: referenceVideos, audio: referenceAudios };
    const names = { image: "图片", video: "视频", audio: "音频" };
    mentions.forEach((binding) => {
        const index = arrays[binding.kind].findIndex((item) => item.id === binding.referenceId);
        if (index < 0) {
            if (strict) throw new Error("引用的素材已不可用，请重新选择后再生成");
            return;
        }
        labels.set(binding.token, `@${names[binding.kind]}${index + 1}`);
        if (binding.kind === "image") boundImageSlots.set(binding.token.slice(1), index + 1);
    });
    const tableReferencesById = new Map((context.imageReferenceTableReferences || []).map((image) => [image.id, image]));
    const tableReferences = referenceImages.map((image, index) => tableReferencesById.get(image.id) || {
        title: image.name,
        label: `图片${index + 1}`,
    });
    return { referenceImages, referenceVideos, referenceAudios, labels, boundImageSlots, tableReferences };
}

/** Check explicit IMAGE table bindings for bound video references without throwing on incomplete edits. */
export function findBoundMediaImageTableError(context: ReferenceContext): string {
    const { tableReferences, boundImageSlots } = prepareBoundMediaReferences(context, false);
    return findCanvasImageReferenceTableError(context.prompt, tableReferences, boundImageSlots);
}

/** Render only bound tokens against shelf order; free text and positional slots keep their original meaning. */
export function compileBoundMediaReferences<T extends ReferenceContext>(context: T): T {
    const { referenceImages, referenceVideos, referenceAudios, labels, boundImageSlots, tableReferences } = prepareBoundMediaReferences(
        context,
        true,
    );
    // Check the original table's explicit bindings against the final upload order.
    // Saved labels/names remain useful here; synthetic file names cannot replace them.
    assertCanvasImageReferenceTable(context.prompt, tableReferences, boundImageSlots);
    return {
        ...context,
        prompt: context.prompt.replace(/@\[(?:node|asset|external):[^\]]+\]/gu, (token) => labels.get(token)!),
        referenceImages,
        referenceVideos,
        referenceAudios,
    };
}

export function renderCharacterReferenceBindings(bindings: CharacterReferenceBinding[], context: ReferenceContext) {
    const labels = (ids: string[], items: { id: string }[], kind: string) => ids.map((id) => {
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) throw new Error("主体参考素材已不可用，请重新选择后再生成");
        return `@${kind}${index + 1}`;
    });
    return `【角色与参考素材】\n${bindings.map((binding) => {
        const images = labels(binding.imageIds, context.referenceImages, "图片");
        const audios = labels(binding.audioIds, context.referenceAudios, "音频");
        const kindWord = binding.entityCategory === "environment" ? "场景" : binding.entityCategory === "prop" ? "道具" : "角色";
        return [
            `@${kindWord}${binding.role} 与「${binding.name}」指同一${kindWord}。`,
            images.length && `该${kindWord}外观参考 ${images.join("、")}，这些图片均属于同一${kindWord}。`,
            audios.length && `该${kindWord}音色参考 ${audios.join("、")}。`,
        ].filter(Boolean).join("");
    }).join("\n")}`;
}

export function renderAudioCharacterVoiceBindings(bindings: CharacterReferenceBinding[], context: ReferenceContext): string {
    const lines = bindings.flatMap((binding) => {
        const audios = binding.audioIds
            .map((id) => {
                const index = context.referenceAudios.findIndex((item) => item.id === id);
                return index >= 0 ? `@音频${index + 1}` : "";
            })
            .filter(Boolean);
        if (!audios.length) return [];
        return [`@角色${binding.role}（「${binding.name}」）音色参考 ${audios.join("、")}。`];
    });
    return lines.length ? `【角色音色参考】\n${lines.join("\n")}` : "";
}
