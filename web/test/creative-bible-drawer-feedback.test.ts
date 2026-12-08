import { describe, expect, test } from "bun:test";

import { creativeBibleDraftSnapshot } from "@/components/project/creative-bible-drawer";

describe("Bug 2: Creative Bible dirty snapshot comparison", () => {
    const baseDraft = {
        title: "霓虹雨夜",
        logline: "侦探追查记忆走私案",
        visualStyle: "35mm 胶片实拍",
        colorPalette: "青蓝 + 琥珀",
        cameraRules: "慢推镜为主",
        taboos: "禁止字幕水印",
        lockNote: "",
        characters: [{ id: "char-1", name: "林岚", appearance: "短发", wardrobe: "风衣", voice: "沉稳", notes: "" }],
        locations: [{ id: "loc-1", name: "雨夜码头甲板", description: "潮湿木甲板", lighting: "雾夜暖灯", notes: "" }],
    };

    test("treats whitespace-only edits and unnamed blank rows as clean (not dirty)", () => {
        const baseline = creativeBibleDraftSnapshot(baseDraft);
        const withWhitespaceAndBlankRow = creativeBibleDraftSnapshot({
            ...baseDraft,
            title: "  霓虹雨夜  ",
            visualStyle: "35mm 胶片实拍 ",
            characters: [
                { id: "char-1", name: " 林岚 ", appearance: "短发", wardrobe: "风衣", voice: "沉稳", notes: "   " },
                { id: "char-2", name: "   ", appearance: "", wardrobe: "", voice: "", notes: "" },
            ],
            locations: [
                ...baseDraft.locations,
                { id: "loc-2", name: "", description: "", lighting: "", notes: "" },
            ],
        });
        expect(withWhitespaceAndBlankRow).toBe(baseline);
    });

    test("detects real edits across world fields, characters, and locations", () => {
        const baseline = creativeBibleDraftSnapshot(baseDraft);
        expect(creativeBibleDraftSnapshot({ ...baseDraft, visualStyle: "水彩手绘" })).not.toBe(baseline);
        expect(
            creativeBibleDraftSnapshot({
                ...baseDraft,
                characters: [{ ...baseDraft.characters[0], wardrobe: "黑色大衣" }],
            }),
        ).not.toBe(baseline);
        expect(
            creativeBibleDraftSnapshot({
                ...baseDraft,
                locations: [...baseDraft.locations, { id: "loc-2", name: "档案室", description: "", lighting: "", notes: "" }],
            }),
        ).not.toBe(baseline);
    });
});
