import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderPickerFolders } from "@/components/assets/asset-library-picker-parts";
import { parseAssetRecord } from "@/lib/asset-record";
import {
    buildEntityAssetFromBibleCharacter,
    buildEntityAssetFromBibleLocation,
    characterFromEntityCard,
    locationFromEntityCard,
} from "@/lib/creative-bible-entity-sync";
import {
    compileEntityReferencePrompt,
    entityAssetToInsertPayload,
    entityCardCover,
    entityCardHasVoice,
    entityCardSummaryLine,
    entityVoiceHasBinding,
    refreshCanvasEntityReferenceNodes,
} from "@/lib/entity-card";
import { applyResourceDisplayUrls } from "@/lib/workspace-asset-normalize";
import {
    buildAssetFolderTree,
    expandFolderIdsWithChildren,
    formatIndentedFolderOptions,
} from "@/services/workspace-asset-folders";
import type { EntityAsset } from "@/stores/asset-types";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeCharacterAsset(overrides: Partial<EntityAsset> = {}): EntityAsset {
    return {
        id: "entity-linwan",
        kind: "entity",
        category: "character",
        status: "confirmed",
        title: "林晚",
        coverUrl: "/api/resources/res-char-1/file",
        tags: ["女主", "现代"],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        metadata: { projectName: "雨夜短剧" },
        data: {
            definition: {
                role: "女主刑警",
                aliases: ["晚晚"],
                appearance: "齐耳短发，银框眼镜",
                clothing: "深灰长风衣",
                consistencyPrompt: "左眼角泪痣保持一致",
            },
            representations: [
                {
                    id: "rep-1",
                    role: "primary",
                    url: "/api/resources/res-char-1/file",
                    storageKey: "resource:res-char-1",
                    resourceId: "res-char-1",
                },
                {
                    id: "rep-2",
                    role: "side",
                    url: "/api/resources/res-char-2/file",
                    storageKey: "resource:res-char-2",
                    resourceId: "res-char-2",
                },
            ],
            voice: {
                profileId: "voice-1",
                voiceKey: "nova",
                voiceName: "冷静女声",
                language: "普通话",
                timbre: "清冷克制",
                sampleResourceId: "res-voice-1",
                sampleStorageKey: "resource:res-voice-1",
                instructions: "语速稍慢",
            },
        },
        ...overrides,
    };
}

describe("unified entity card contracts", () => {
    test("parseAssetRecord preserves entity representations and voice binding and enforces max 8 images", () => {
        const parsed = parseAssetRecord(makeCharacterAsset());
        expect(parsed.kind).toBe("entity");
        if (parsed.kind !== "entity") throw new Error("expected entity");
        expect(parsed.data.representations?.length).toBe(2);
        expect(parsed.data.voice?.voiceKey).toBe("nova");
        expect(parsed.data.voice?.sampleResourceId).toBe("res-voice-1");

        const refreshed = applyResourceDisplayUrls(parsed);
        expect(refreshed.kind).toBe("entity");
        if (refreshed.kind === "entity") {
            expect(refreshed.data.voice?.sampleUrl).toContain("/resources/res-voice-1/file");
        }

        const tooMany = makeCharacterAsset({
            data: {
                definition: { role: "女主" },
                representations: Array.from({ length: 9 }, (_, index) => ({
                    id: `rep-${index}`,
                    role: "front",
                    url: `https://example.com/${index}.png`,
                })),
            },
        });
        expect(() => parseAssetRecord(tooMany)).toThrow("最多保存 8 张");
    });

    test("canonical voice binding predicate rejects voiceName-only and agrees with insert payload", () => {
        expect(entityVoiceHasBinding({ voiceName: "仅名字未绑音色" })).toBe(false);
        expect(entityVoiceHasBinding({ language: "普通话", timbre: "清冷" })).toBe(false);
        expect(entityVoiceHasBinding({ voiceKey: "nova" })).toBe(true);
        expect(entityVoiceHasBinding({ sampleResourceId: "res-voice-1" })).toBe(true);
        expect(entityVoiceHasBinding({ sampleUrl: "https://cdn.example.com/v.mp3" })).toBe(true);

        const voiceNameOnly = makeCharacterAsset({
            data: {
                definition: { role: "女主" },
                voice: { voiceName: "残留名称" },
            },
        });
        expect(entityCardHasVoice(voiceNameOnly)).toBe(false);
        const payload = entityAssetToInsertPayload(voiceNameOnly);
        if (payload.kind !== "character") throw new Error("expected character payload");
        expect(payload.voiceStatus).toBe("missing");
        expect(payload.voiceName).toBeUndefined();
    });

    test("compiles category-specific prompts, concise summary, cover, and live canvas node refresh", () => {
        const character = makeCharacterAsset();
        expect(entityCardHasVoice(character)).toBe(true);
        expect(entityCardCover(character)?.resourceId).toBe("res-char-1");
        const charPrompt = compileEntityReferencePrompt(character);
        expect(charPrompt).toContain("【角色卡：林晚】");
        expect(charPrompt).toContain("齐耳短发");
        expect(charPrompt).toContain("左眼角泪痣保持一致");
        const summary = entityCardSummaryLine(character);
        expect(summary).toContain("角色卡");
        expect(summary).toContain("2 张参考图");
        expect(summary).toContain("已绑音色");
        expect(summary).not.toContain("\n");

        const env: EntityAsset = {
            id: "entity-store",
            kind: "entity",
            category: "environment",
            title: "雨夜便利店",
            coverUrl: "",
            tags: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            data: {
                definition: {
                    description: "街角 24 小时便利店",
                    lighting: "青橙霓虹冷光",
                    consistencyPrompt: "雨滴打在玻璃橱窗上",
                },
            },
        };
        expect(entityCardHasVoice(env)).toBe(false);
        const envPrompt = compileEntityReferencePrompt(env);
        expect(envPrompt).toContain("【场景卡：雨夜便利店】");
        expect(envPrompt).toContain("青橙霓虹冷光");

        const prop: EntityAsset = {
            id: "entity-watch",
            kind: "entity",
            category: "prop",
            title: "旧怀表",
            coverUrl: "",
            tags: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            data: { definition: { material: "做旧黄铜", description: "破裂表盘" } },
        };
        expect(compileEntityReferencePrompt(prop)).toContain("【道具卡：旧怀表】");

        const existingNode: CanvasNodeData = {
            id: "node-char-1",
            type: CanvasNodeType.Text,
            title: "旧名字",
            position: { x: 0, y: 0 },
            width: 320,
            height: 260,
            metadata: {
                workflowKind: "character",
                characterAssetId: character.id,
                characterName: "旧名字",
                characterVisualStatus: "missing",
            },
        };
        const refreshed = refreshCanvasEntityReferenceNodes([existingNode], [character]);
        expect(refreshed[0]?.title).toBe("林晚");
        expect(refreshed[0]?.metadata?.characterVisualStatus).toBe("ready");
        expect(refreshed[0]?.metadata?.entityRepresentationCount).toBe(2);
        expect(refreshed[0]?.metadata?.characterVoiceName).toBe("冷静女声");

        // Legacy versioned project characters (primaryVersionId set) are never overwritten by refresh.
        const legacyVersioned = makeCharacterAsset({ id: "legacy-1", primaryVersionId: "ver-1", title: "新名字" });
        const legacyNode: CanvasNodeData = {
            ...existingNode,
            metadata: { ...existingNode.metadata, characterAssetId: "legacy-1", characterName: "原项目名" },
        };
        const untouched = refreshCanvasEntityReferenceNodes([legacyNode], [legacyVersioned]);
        expect(untouched).toBe(untouched);
        expect(untouched[0]?.metadata?.characterName).toBe("原项目名");
    });

    test("2-level folder helpers and picker folder renderer aggregate child counts into parent", () => {
        const folders = [
            { id: "r1", name: "雨夜短剧", position: 0, createdAt: "", updatedAt: "" },
            { id: "c1", parentId: "r1", name: "主角定妆", position: 1, createdAt: "", updatedAt: "" },
            { id: "c2", parentId: "r1", name: "场景参考", position: 2, createdAt: "", updatedAt: "" },
            { id: "r2", name: "通用素材", position: 3, createdAt: "", updatedAt: "" },
        ];
        const tree = buildAssetFolderTree(folders);
        expect(tree.length).toBe(2);
        expect(tree[0]?.children.map((item) => item.id)).toEqual(["c1", "c2"]);
        expect(formatIndentedFolderOptions(folders).map((item) => item.label)).toEqual([
            "雨夜短剧",
            "└ 主角定妆",
            "└ 场景参考",
            "通用素材",
        ]);
        expect([...expandFolderIdsWithChildren(folders, "r1")].sort()).toEqual(["c1", "c2", "r1"]);
        expect([...expandFolderIdsWithChildren(folders, "c1")]).toEqual(["c1"]);

        const markup = renderToStaticMarkup(
            <div>
                {renderPickerFolders(
                    folders.map(({ id, parentId, name }) => ({ id, parentId, name })),
                    [],
                    "all",
                    () => {},
                    "",
                    0,
                    new Set(),
                    { r1: 1, c1: 2, c2: 3, r2: 4 },
                )}
            </div>,
        );
        // Parent r1 shows aggregated count 1 + 2 + 3 = 6; child c1 shows 2.
        expect(markup).toContain(">雨夜短剧</span><span class=\"assets-filter-count\">6</span>");
        expect(markup).toContain(">主角定妆</span><span class=\"assets-filter-count\">2</span>");
    });

    test("creative bible sync round-trips idempotently without duplicating voice text", () => {
        const charEntity = makeCharacterAsset();
        const bibleChar = characterFromEntityCard(charEntity);
        expect(bibleChar.referenceAssetId).toBe(charEntity.id);
        expect(bibleChar.name).toBe("林晚");
        expect(bibleChar.appearance).toContain("银框眼镜");
        expect(bibleChar.voice).toBe("语速稍慢");

        const syncedOnce = buildEntityAssetFromBibleCharacter(
            { ...bibleChar, wardrobe: "黑色雨衣" },
            charEntity,
            { canvasId: "canvas-1", projectName: "雨夜短剧" },
        );
        const bibleRound2 = characterFromEntityCard(syncedOnce);
        const syncedTwice = buildEntityAssetFromBibleCharacter(bibleRound2, syncedOnce, { canvasId: "canvas-1" });
        expect(syncedTwice.id).toBe(charEntity.id);
        expect(syncedTwice.data.representations?.length).toBe(2);
        expect(syncedTwice.data.definition.clothing).toBe("黑色雨衣");
        expect(syncedTwice.data.voice?.voiceKey).toBe("nova");
        expect(syncedTwice.data.voice?.instructions).toBe("语速稍慢");

        const locEntity = buildEntityAssetFromBibleLocation(
            { id: "loc-1", name: "雨夜便利店", description: "窄长过道", lighting: "冷白荧光灯", notes: "雨滴反光" },
            undefined,
            { canvasId: "canvas-1" },
        );
        expect(locEntity.category).toBe("environment");
        const backLoc = locationFromEntityCard(locEntity);
        expect(backLoc.referenceAssetId).toBe(locEntity.id);
        expect(backLoc.lighting).toContain("冷白荧光灯");
    });
});
