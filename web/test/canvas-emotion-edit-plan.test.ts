import { describe, expect, test } from "bun:test";

import { buildEmotionPrompt } from "../src/lib/canvas/canvas-emotion";
import { squareCropImageStyle } from "../src/components/canvas/canvas-node-emotion-panel";
import { formatMaskEditPrompt, imageEditPlan } from "../src/lib/canvas/canvas-image-edit-plan";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";

const faceBox = { id: "face-1", x: 120, y: 80, width: 160, height: 180, source: "detected" as const };

describe("emotion edit prompt and mask plan", () => {
    test("uses full-image original wording without provider mask promises, crop, or second-image references", () => {
        const prompt = buildEmotionPrompt(
            { presetId: "emotion-0-0", intimacy: 0, arousal: 0, characterName: "角色1", faceBox },
            { x: 0, y: 0, width: 512, height: 512 },
        );

        expect(prompt).toContain("目标人脸框（相对于原图）");
        expect(prompt).not.toContain("透明蒙版");
        expect(prompt).not.toContain("白色蒙版");
        expect(prompt).not.toContain("第二张输入图");
        expect(prompt).not.toContain("裁切");
    });

    test("selects native provider-mask or local-composite through imageEditPlan", () => {
        const nativeProfile = {
            ...defaultImageCapabilityConfig("openai-image", "gpt-image-1"),
            references: { maxImages: 4, maskSupported: true },
        };
        const compositeProfile = {
            ...defaultImageCapabilityConfig("gemini-image", "gemini-edit"),
            references: { maxImages: 1, maskSupported: false },
            fixedOutputs: 4,
            maxOutputs: 4,
        };
        expect(imageEditPlan(nativeProfile, 1)).toEqual({ mode: "provider-mask", count: 1, outputsPerRequest: 1 });
        expect(imageEditPlan(compositeProfile, 1)).toEqual({ mode: "local-composite", count: 4, outputsPerRequest: 4 });
    });

    test("formats native-mask prompt prefix idempotently and strips it for local-composite", () => {
        const nativePrompt = formatMaskEditPrompt("给人物加上温和微笑", false);
        expect(nativePrompt).toBe("只修改蒙版透明区域，其他区域保持不变。给人物加上温和微笑");
        expect(formatMaskEditPrompt(nativePrompt, false)).toBe(nativePrompt);
        expect(formatMaskEditPrompt(nativePrompt, true)).toBe("给人物加上温和微笑");
    });

    test("preserves natural aspect ratio and clamps offsets in squareCropImageStyle for 9:16, 16:9, and edge boxes", () => {
        const cases = [
            { imageWidth: 1080, imageHeight: 1920, box: { x: 270, y: 230, width: 540, height: 1075 } },
            { imageWidth: 1920, imageHeight: 1080, box: { x: 480, y: 130, width: 960, height: 605 } },
            { imageWidth: 1080, imageHeight: 1920, box: { x: 900, y: 1700, width: 160, height: 200 } },
            { imageWidth: 1080, imageHeight: 1920, box: { x: 0, y: 0, width: 120, height: 180 } },
        ];
        for (const { imageWidth, imageHeight, box } of cases) {
            const style = squareCropImageStyle(imageWidth, imageHeight, box);
            const widthPct = Number.parseFloat(style.width);
            const heightPct = Number.parseFloat(style.height);
            const leftPct = Number.parseFloat(style.left);
            const topPct = Number.parseFloat(style.top);
            expect(widthPct / heightPct).toBeCloseTo(imageWidth / imageHeight, 5);
            expect(widthPct).toBeGreaterThanOrEqual(100);
            expect(heightPct).toBeGreaterThanOrEqual(100);
            expect(leftPct).toBeLessThanOrEqual(0);
            expect(leftPct).toBeGreaterThanOrEqual(100 - widthPct - 1e-6);
            expect(topPct).toBeLessThanOrEqual(0);
            expect(topPct).toBeGreaterThanOrEqual(100 - heightPct - 1e-6);
        }
    });
});
