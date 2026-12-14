import { describe, expect, test } from "bun:test";

import { buildAngleLabel, buildAnglePrompt, describeAngleDistance } from "@/lib/canvas/canvas-angle";

describe("canvas multi-angle prompt and label", () => {
    test("maps camera distance thresholds to shot scale labels", () => {
        expect(describeAngleDistance(1)).toBe("近景");
        expect(describeAngleDistance(3)).toBe("近景");
        expect(describeAngleDistance(4.8)).toBe("中景");
        expect(describeAngleDistance(6.9)).toBe("中景");
        expect(describeAngleDistance(7)).toBe("全景");
        expect(describeAngleDistance(10)).toBe("全景");
    });

    test("describes positive horizontal angle as camera orbiting right so subject faces frame-left", () => {
        const params = { horizontalAngle: 45, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false };
        const label = buildAngleLabel(params);
        const prompt = buildAnglePrompt(params);

        expect(label).toBe("AI 多角度：右侧机位 45°，水平视角，中景（4.8），标准镜头");
        expect(prompt).toContain("朝画面右侧水平绕行 45 度");
        expect(prompt).toContain("在画面右前方位置向内拍摄");
        expect(prompt).toContain("呈现原图右半侧这一面的半侧面视角");
        expect(prompt).toContain("主体原地不动");
        expect(prompt).toContain("成片中主体面向画面左前方");
        expect(prompt).not.toContain("向右旋转");
    });

    test("describes negative horizontal angle as camera orbiting left so subject faces frame-right", () => {
        const params = { horizontalAngle: -45, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false };
        const label = buildAngleLabel(params);
        const prompt = buildAnglePrompt(params);

        expect(label).toBe("AI 多角度：左侧机位 45°，水平视角，中景（4.8），标准镜头");
        expect(prompt).toContain("朝画面左侧水平绕行 45 度");
        expect(prompt).toContain("在画面左前方位置向内拍摄");
        expect(prompt).toContain("呈现原图左半侧这一面的半侧面视角");
        expect(prompt).toContain("成片中主体面向画面右前方");
        expect(prompt).not.toContain("向左旋转");
    });

    test("covers pure side, rear-quarter, front, back, pitch, and wide lens combinations", () => {
        const rightSide = buildAnglePrompt({ horizontalAngle: 90, pitchAngle: 0, cameraDistance: 2.5, wideAngle: true });
        expect(rightSide).toContain("正右侧位置向内拍摄纯侧面视角");
        expect(rightSide).toContain("面向画面左侧");
        expect(rightSide).toContain("景别为近景（镜头距离 2.5），广角镜头");

        const leftSide = buildAnglePrompt({ horizontalAngle: -90, pitchAngle: 0, cameraDistance: 7.5, wideAngle: false });
        expect(leftSide).toContain("正左侧位置向内拍摄纯侧面视角");
        expect(leftSide).toContain("面向画面右侧");
        expect(leftSide).toContain("景别为全景（镜头距离 7.5），标准镜头");

        const rightRear = buildAnglePrompt({ horizontalAngle: 135, pitchAngle: 30, cameraDistance: 4.8, wideAngle: false });
        expect(rightRear).toContain("在画面右后方位置向内拍摄侧后视角");
        expect(rightRear).toContain("朝向画面左后方");
        expect(rightRear).toContain("向下俯视 30 度");

        const leftRear = buildAnglePrompt({ horizontalAngle: -135, pitchAngle: -45, cameraDistance: 4.8, wideAngle: false });
        expect(leftRear).toContain("在画面左后方位置向内拍摄侧后视角");
        expect(leftRear).toContain("朝向画面右后方");
        expect(leftRear).toContain("向上仰视 45 度");

        const front = buildAnglePrompt({ horizontalAngle: 0, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false });
        expect(front).toContain("主体正前方方位");
        expect(front).toContain("水平平视高度");

        const topDown = buildAnglePrompt({ horizontalAngle: 0, pitchAngle: 60, cameraDistance: 4.8, wideAngle: false });
        expect(topDown).toContain("主体正前方方位");
        expect(topDown).toContain("向下俯视 60 度");
        expect(topDown).not.toContain("平拍");

        const lowAngle = buildAnglePrompt({ horizontalAngle: 0, pitchAngle: -60, cameraDistance: 4.8, wideAngle: false });
        expect(lowAngle).toContain("主体正前方方位");
        expect(lowAngle).toContain("向上仰视 60 度");
        expect(lowAngle).not.toContain("平拍");

        const backPos = buildAngleLabel({ horizontalAngle: 180, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false });
        const backNeg = buildAngleLabel({ horizontalAngle: -180, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false });
        expect(backPos).toContain("背面视角");
        expect(backNeg).toContain("背面视角");
        expect(buildAnglePrompt({ horizontalAngle: -180, pitchAngle: 0, cameraDistance: 4.8, wideAngle: false })).toContain("完全背面视角");
    });

    test("sanitizes non-finite angles and clamps pitch bounds", () => {
        const label = buildAngleLabel({ horizontalAngle: Number.NaN, pitchAngle: 120, cameraDistance: 4.8, wideAngle: false });
        expect(label).toContain("正面视角");
        expect(label).toContain("俯拍 60°");
    });
});
