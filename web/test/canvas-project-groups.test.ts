import { describe, expect, test } from "bun:test";

import {
    groupCanvasesByProject,
    readProjectSortModes,
    resolveSidebarFolderExpanded,
    sortCanvasesInProject,
    subscribeProjectSortModes,
    suggestNextCanvasTitleInProject,
    writeProjectSortMode,
} from "@/lib/canvas/canvas-project-groups";
import type { CanvasFolder } from "@/stores/canvas/use-canvas-store";

type MockCanvas = {
    id: string;
    title: string;
    folderId?: string;
    createdAt: string;
    updatedAt: string;
};

function makeCanvas(id: string, title: string, overrides: Partial<MockCanvas> = {}): MockCanvas {
    return {
        id,
        title,
        createdAt: "2026-12-10T10:00:00Z",
        updatedAt: "2026-12-10T10:00:00Z",
        ...overrides,
    };
}

describe("canvas-project-groups", () => {
    test("sorts episode canvases in natural numeric order instead of lexicographic order", () => {
        const episodes = [
            makeCanvas("c-100", "第 100 集 · 大结局", { updatedAt: "2026-12-11T09:00:00Z" }),
            makeCanvas("c-10", "第 10 集 · 谈判", { updatedAt: "2026-12-11T12:00:00Z" }),
            makeCanvas("c-2", "第 2 集 · 反转", { updatedAt: "2026-12-11T08:00:00Z" }),
            makeCanvas("c-1", "第 1 集 · 退婚", { updatedAt: "2026-12-11T07:00:00Z" }),
        ];

        expect(sortCanvasesInProject(episodes, "name").map((item) => item.id)).toEqual([
            "c-1",
            "c-2",
            "c-10",
            "c-100",
        ]);

        expect(sortCanvasesInProject(episodes, "updated").map((item) => item.id)).toEqual([
            "c-10",
            "c-100",
            "c-2",
            "c-1",
        ]);
    });

    test("suggests next sequential episode or canvas title while preserving zero-padding", () => {
        expect(
            suggestNextCanvasTitleInProject([
                makeCanvas("e1", "第 01 集 · 雨夜退婚"),
                makeCanvas("e6", "第 06 集 · 宴会摊牌"),
            ]),
        ).toBe("第 07 集");

        expect(
            suggestNextCanvasTitleInProject([
                makeCanvas("e1", "第1集"),
                makeCanvas("e9", "第9集"),
            ]),
        ).toBe("第10集");

        expect(
            suggestNextCanvasTitleInProject([
                makeCanvas("ep1", "EP01 Opening"),
                makeCanvas("ep3", "EP03 Climax"),
            ]),
        ).toBe("EP04");

        expect(
            suggestNextCanvasTitleInProject([
                makeCanvas("a", "开场定妆"),
                makeCanvas("b", "女主定妆"),
            ]),
        ).toBe("画布 3");
    });

    test("groups canvases under known folders and falls back orphaned folderIds to ungrouped", () => {
        const folders: CanvasFolder[] = [
            { id: "f-drama", name: "豪门逆袭短剧", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" },
            { id: "f-tvc", name: "品牌广告", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z" },
        ];
        const canvases: MockCanvas[] = [
            makeCanvas("ep-2", "第 02 集 · 反转", { folderId: "f-drama", updatedAt: "2026-12-11T10:00:00Z" }),
            makeCanvas("ep-1", "第 01 集 · 退婚", { folderId: "f-drama", updatedAt: "2026-12-11T09:00:00Z" }),
            makeCanvas("tvc-1", "15s 竖版", { folderId: "f-tvc", updatedAt: "2026-12-10T08:00:00Z" }),
            makeCanvas("orphan", "遗留画布", { folderId: "deleted-folder", updatedAt: "2026-12-09T00:00:00Z" }),
            makeCanvas("solo", "随手测试", { updatedAt: "2026-12-11T11:00:00Z" }),
        ];

        const grouped = groupCanvasesByProject(folders, canvases);
        expect(grouped.projectGroups.map((g) => g.folder.id)).toEqual(["f-drama", "f-tvc"]);
        expect(grouped.projectGroups[0]!.canvases.map((item) => item.id)).toEqual(["ep-1", "ep-2"]);
        expect(grouped.ungroupedCanvases.map((item) => item.id)).toEqual(["orphan", "solo"]);
    });

    test("resolveSidebarFolderExpanded stays consistent across rendering and toggle clicks", () => {
        // Browsing a canvas inside project B: B defaults expanded, A defaults collapsed.
        // Clicking collapsed A must flip it to expanded on the very first click.
        expect(resolveSidebarFolderExpanded({}, "f-a", "f-b", "f-a")).toBe(false);
        expect(resolveSidebarFolderExpanded({}, "f-b", "f-b", "f-a")).toBe(true);

        const afterFirstClick = { "f-a": !resolveSidebarFolderExpanded({}, "f-a", "f-b", "f-a") };
        expect(resolveSidebarFolderExpanded(afterFirstClick, "f-a", "f-b", "f-a")).toBe(true);

        // Explicit collapse beats active-folder default.
        expect(resolveSidebarFolderExpanded({ "f-b": false }, "f-b", "f-b", "f-a")).toBe(false);

        // When no canvas is active (e.g. /project), first folder defaults expanded.
        expect(resolveSidebarFolderExpanded({}, "f-a", "", "f-a")).toBe(true);
        expect(resolveSidebarFolderExpanded({}, "f-b", "", "f-a")).toBe(false);
    });

    test("writeProjectSortMode notifies subscribers so sidebar, topbar, and library stay live-synced", () => {
        let notifications = 0;
        const unsubscribe = subscribeProjectSortModes(() => {
            notifications += 1;
        });
        try {
            const folderId = `f-sync-${Date.now()}`;
            writeProjectSortMode(folderId, "updated");
            expect(notifications).toBe(1);
            expect(readProjectSortModes()[folderId]).toBe("updated");

            // Same value is a no-op and does not fire redundant notifications.
            writeProjectSortMode(folderId, "updated");
            expect(notifications).toBe(1);

            writeProjectSortMode(folderId, "name");
            expect(notifications).toBe(2);
            expect(readProjectSortModes()[folderId]).toBe("name");
        } finally {
            unsubscribe();
        }
    });
});
