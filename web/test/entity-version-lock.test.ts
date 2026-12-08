import { describe, expect, test } from "bun:test";

import { parseAssetRecord } from "../src/lib/asset-record";
import { buildEntityAssetFromBibleCharacter } from "../src/lib/creative-bible-entity-sync";
import {
    applyEntityDefinitionDraftField,
    buildBoundEntityVersionSnapshots,
    buildEntityDefinitionDraft,
    countCanvasShotsReferencingEntity,
    detectStaleEntityVersionsForNode,
    entityCardIsLocked,
    entityCardIsProjectExclusive,
    entityCardVersion,
    getLiveEntityCardsSnapshot,
    hasEntityCardCoreContentChanged,
    publishLiveEntityCards,
    refreshCanvasEntityReferenceNodes,
} from "../src/lib/entity-card";
import type { EntityAsset } from "../src/stores/asset-types";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function makeEntity(overrides: Partial<EntityAsset> = {}): EntityAsset {
    return {
        id: "entity-linwan",
        kind: "entity",
        category: "character",
        status: "confirmed",
        title: "林晚",
        coverUrl: "/api/resources/res-1/file",
        tags: ["女主"],
        data: {
            version: 1,
            locked: false,
            projectExclusive: false,
            definition: { role: "女主", appearance: "齐肩黑发" },
            representations: [{ id: "rep-1", role: "primary", resourceId: "res-1", storageKey: "resource:res-1", url: "/api/resources/res-1/file" }],
        },
        createdAt: "2026-12-05T00:00:00Z",
        updatedAt: "2026-12-05T00:00:00Z",
        ...overrides,
    };
}

describe("Subject Card version lock & stale-shot detection", () => {
    test("parseAssetRecord preserves version, locked, lockedAt, projectExclusive, lastChangeNote", () => {
        const raw = {
            ...makeEntity(),
            data: {
                ...makeEntity().data,
                version: 3,
                locked: true,
                lockedAt: "2026-12-06T00:00:00Z",
                projectExclusive: true,
                lastChangeNote: "定妆三版确认",
            },
        };
        const parsed = parseAssetRecord(raw);
        expect(parsed.kind).toBe("entity");
        if (parsed.kind === "entity") {
            expect(entityCardVersion(parsed)).toBe(3);
            expect(entityCardIsLocked(parsed)).toBe(true);
            expect(parsed.data.lockedAt).toBe("2026-12-06T00:00:00Z");
            expect(entityCardIsProjectExclusive(parsed)).toBe(true);
            expect(parsed.data.lastChangeNote).toBe("定妆三版确认");
        }
    });

    test("hasEntityCardCoreContentChanged detects core edits and ignores identical content", () => {
        const prev = makeEntity();
        expect(
            hasEntityCardCoreContentChanged(prev, {
                category: prev.category,
                title: prev.title,
                definition: prev.data.definition,
                representations: prev.data.representations,
                voice: prev.data.voice,
            }),
        ).toBe(false);

        expect(
            hasEntityCardCoreContentChanged(prev, {
                category: prev.category,
                title: prev.title,
                definition: { ...prev.data.definition, appearance: "齐肩黑发，左眼角泪痣" },
                representations: prev.data.representations,
                voice: prev.data.voice,
            }),
        ).toBe(true);

        // Key-order differences, empty strings, rep.id changes, and all-empty voice objects MUST NOT falsely trigger a bump.
        expect(
            hasEntityCardCoreContentChanged(prev, {
                category: prev.category,
                title: `  ${prev.title}  `,
                definition: {
                    appearance: "齐肩黑发",
                    clothing: "   ",
                    role: "女主",
                },
                representations: [
                    {
                        id: "rep-renamed-local-id",
                        role: "primary",
                        resourceId: "res-1",
                        storageKey: "resource:res-1",
                        url: "/api/resources/res-1/file",
                    },
                ],
                voice: { voiceName: "   ", instructions: "" },
            }),
        ).toBe(false);

        // Changing representation notes MUST count as a core change.
        expect(
            hasEntityCardCoreContentChanged(prev, {
                category: prev.category,
                title: prev.title,
                definition: prev.data.definition,
                representations: [
                    {
                        ...prev.data.representations![0],
                        notes: "左肩新增伤疤",
                    },
                ],
                voice: prev.data.voice,
            }),
        ).toBe(true);
    });

    test("buildBoundEntityVersionSnapshots, detectStaleEntityVersionsForNode & countCanvasShotsReferencingEntity", () => {
        const v1Entity = makeEntity();
        const v2Entity: EntityAsset = {
            ...v1Entity,
            data: { ...v1Entity.data, version: 2, locked: true, projectExclusive: true },
        };

        const snapshots = buildBoundEntityVersionSnapshots(
            [{ nodeId: "card-node-1", assetId: v1Entity.id }],
            [v1Entity],
        );
        expect(snapshots).toEqual([
            { assetId: v1Entity.id, title: "林晚", version: 1, versionLabel: "v1" },
        ]);

        const renderedShot: CanvasNodeData = {
            id: "shot-1",
            type: CanvasNodeType.Image,
            title: "镜头1",
            position: { x: 0, y: 0 },
            width: 300,
            height: 450,
            metadata: { storageKey: "resource:res-shot-1", boundEntityVersions: snapshots },
        };
        const emptyShot: CanvasNodeData = {
            id: "shot-empty",
            type: CanvasNodeType.Image,
            title: "未生成镜头",
            position: { x: 0, y: 0 },
            width: 300,
            height: 450,
            metadata: { boundEntityVersions: snapshots },
        };

        expect(countCanvasShotsReferencingEntity(v1Entity.id, [renderedShot, emptyShot])).toBe(1);
        expect(detectStaleEntityVersionsForNode(renderedShot, [v1Entity])).toEqual([]);
        expect(detectStaleEntityVersionsForNode(emptyShot, [v2Entity])).toEqual([]);
        expect(detectStaleEntityVersionsForNode(renderedShot, [v2Entity])).toEqual([
            { assetId: v1Entity.id, title: "林晚", usedVersion: 1, currentVersion: 2 },
        ]);
    });

    test("refreshCanvasEntityReferenceNodes syncs entityVersion, entityLocked, entityProjectExclusive and vN", () => {
        const v2Locked = makeEntity({
            data: {
                ...makeEntity().data,
                version: 2,
                locked: true,
                projectExclusive: true,
            },
        });
        const cardNode: CanvasNodeData = {
            id: "card-node-1",
            type: CanvasNodeType.Text,
            title: "林晚",
            position: { x: 0, y: 0 },
            width: 280,
            height: 320,
            metadata: {
                workflowKind: "character",
                characterAssetId: v2Locked.id,
                characterVersionId: "v1",
                entityVersion: 1,
            },
        };
        const refreshed = refreshCanvasEntityReferenceNodes([cardNode], [v2Locked]);
        expect(refreshed[0].metadata?.entityVersion).toBe(2);
        expect(refreshed[0].metadata?.characterVersionId).toBe("v2");
        expect(refreshed[0].metadata?.entityLocked).toBe(true);
        expect(refreshed[0].metadata?.entityProjectExclusive).toBe(true);
    });

    test("buildEntityAssetFromBibleCharacter bumps version when core fields change and keeps lock flags", () => {
        const existing = makeEntity({
            data: { ...makeEntity().data, version: 2, projectExclusive: true },
        });
        const updated = buildEntityAssetFromBibleCharacter(
            { id: "c1", name: "林晚", appearance: "长发微卷，银框眼镜", wardrobe: "米白风衣" },
            existing,
        );
        expect(updated.data.version).toBe(3);
        expect(updated.data.projectExclusive).toBe(true);
    });

    test("publishLiveEntityCards updates non-persisted live snapshot for desktop single-source stale-shot badges", () => {
        const v2 = makeEntity({ data: { ...makeEntity().data, version: 2, locked: true } });
        publishLiveEntityCards([v2]);
        expect(getLiveEntityCardsSnapshot().map((item) => `${item.id}:v${entityCardVersion(item)}`)).toEqual([
            "entity-linwan:v2",
        ]);
    });

    test("buildEntityDefinitionDraft & applyEntityDefinitionDraftField hydrate Chinese aliases, clean them on edit/clear, and keep untouched cards stable", () => {
        const legacyDef: Record<string, unknown> = {
            身份: "古董钟表修复师",
            脸型: "清冷鹅蛋脸",
            发型: "低丸子头",
            服装: "藏青灯芯绒",
        };
        const baseline = buildEntityDefinitionDraft(legacyDef);
        expect(baseline.role).toBe("古董钟表修复师");
        expect(baseline.appearance).toBe("清冷鹅蛋脸；低丸子头");
        expect(baseline.clothing).toBe("藏青灯芯绒");

        // 1. Untouched save preserves original definition so core content does NOT spuriously change.
        const untouchedNext: Record<string, unknown> = { ...legacyDef };
        for (const key of ["role", "appearance", "clothing"] as const) {
            applyEntityDefinitionDraftField(untouchedNext, {
                mode: "edit",
                rawExistingDef: legacyDef,
                baselineDraft: baseline,
                key,
                value: baseline[key],
            });
        }
        expect(untouchedNext).toEqual(legacyDef);

        // 2. Editing appearance writes canonical key and deletes old Chinese alias keys (no dual contradicting keys).
        const editedNext: Record<string, unknown> = { ...legacyDef };
        applyEntityDefinitionDraftField(editedNext, {
            mode: "edit",
            rawExistingDef: legacyDef,
            baselineDraft: baseline,
            key: "appearance",
            value: "短发，细银框眼镜",
        });
        expect(editedNext.appearance).toBe("短发，细银框眼镜");
        expect(editedNext["脸型"]).toBeUndefined();
        expect(editedNext["发型"]).toBeUndefined();
        expect(editedNext["服装"]).toBe("藏青灯芯绒");

        // 3. Clearing a hydrated alias field removes both canonical and Chinese alias keys (no resurrection on reopen).
        const clearedNext: Record<string, unknown> = { ...legacyDef };
        applyEntityDefinitionDraftField(clearedNext, {
            mode: "edit",
            rawExistingDef: legacyDef,
            baselineDraft: baseline,
            key: "clothing",
            value: "   ",
        });
        expect(clearedNext.clothing).toBeUndefined();
        expect(clearedNext["服装"]).toBeUndefined();
        expect(buildEntityDefinitionDraft(clearedNext).clothing).toBe("");
    });
});
