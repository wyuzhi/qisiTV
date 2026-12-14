import { describe, expect, test } from "bun:test";

import {
    filterAssistantSlashPrompts,
    findAssistantSlashSkillTrigger,
    isLeadingAssistantSlashTrigger,
    replaceAssistantSlashTriggerWithPrompt,
} from "@/pages/canvas/canvas-assistant-slash-skill";

describe("assistant slash prompt templates", () => {
    const prompts = [
        { name: "storyboard", description: "生成 6 镜头分镜表", content: "围绕 $1 生成分镜" },
        { name: "shot-polish", description: "优化画面光影与运镜", content: "润色 $ARGUMENTS" },
    ];

    test("filters prompts by name and description case-insensitively", () => {
        expect(filterAssistantSlashPrompts(prompts, "").map((p) => p.name)).toEqual(["storyboard", "shot-polish"]);
        expect(filterAssistantSlashPrompts(prompts, "STORY").map((p) => p.name)).toEqual(["storyboard"]);
        expect(filterAssistantSlashPrompts(prompts, "光影").map((p) => p.name)).toEqual(["shot-polish"]);
        expect(filterAssistantSlashPrompts(prompts, "missing")).toEqual([]);
    });

    test("only marks triggers at the start of input as leading slash commands", () => {
        const leading = findAssistantSlashSkillTrigger("/sto", 4);
        expect(leading).not.toBeNull();
        expect(isLeadingAssistantSlashTrigger("/sto", leading!)).toBe(true);

        const leadingWithSpaces = findAssistantSlashSkillTrigger("  /sto", 6);
        expect(leadingWithSpaces).not.toBeNull();
        expect(isLeadingAssistantSlashTrigger("  /sto", leadingWithSpaces!)).toBe(true);

        const midSentence = findAssistantSlashSkillTrigger("帮我看看 /sto", 9);
        expect(midSentence).not.toBeNull();
        expect(isLeadingAssistantSlashTrigger("帮我看看 /sto", midSentence!)).toBe(false);
    });

    test("replaces slash trigger cleanly at token end and mid-token without leaving suffix fragments", () => {
        const trigger = findAssistantSlashSkillTrigger("/st", 3)!;
        expect(replaceAssistantSlashTriggerWithPrompt("/st", trigger, "storyboard")).toEqual({
            nextValue: "/storyboard ",
            cursor: 12,
        });

        const withTrailing = findAssistantSlashSkillTrigger("/st 赛博朋克", 3)!;
        expect(replaceAssistantSlashTriggerWithPrompt("/st 赛博朋克", withTrailing, "storyboard")).toEqual({
            nextValue: "/storyboard 赛博朋克",
            cursor: 12,
        });

        // Caret mid-token (`/sto|ryboard 赛博`) replaces the entire token cleanly.
        const midToken = findAssistantSlashSkillTrigger("/storyboard 赛博", 4)!;
        expect(replaceAssistantSlashTriggerWithPrompt("/storyboard 赛博", midToken, "shot-polish")).toEqual({
            nextValue: "/shot-polish 赛博",
            cursor: 13,
        });
    });
});
