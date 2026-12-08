import { describe, expect, test } from "bun:test";

import { colorGradeCssFilter, DEFAULT_COLOR_GRADE, isNeutralColorGrade } from "../src/lib/canvas/canvas-color-grade";
import { NODE_DEFAULT_SIZE, NODE_SPECS } from "../src/constant/canvas";
import { getNodeGenerationMode, getNodeInputKind, getNodeLabel, getNodeResourceKind } from "../src/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

const EXTENSION_TYPES = [
    CanvasNodeType.Markdown,
    CanvasNodeType.Svg,
    CanvasNodeType.Html,
    CanvasNodeType.Panorama,
    CanvasNodeType.Compare,
    CanvasNodeType.Chart,
    CanvasNodeType.ColorGrade,
] as const;

function node(type: CanvasNodeType, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id: `${type}-1`, type, title: "", position: { x: 0, y: 0 }, width: 100, height: 100, metadata };
}

describe("扩展节点注册完整性", () => {
    test("7 个扩展节点在四张表里都有登记", () => {
        EXTENSION_TYPES.forEach((type) => {
            expect(getNodeLabel(type), `${type} 缺少注册表定义`).toBeTruthy();
            expect(NODE_DEFAULT_SIZE[type], `${type} 缺少默认尺寸`).toBeTruthy();
            expect(NODE_SPECS[type], `${type} 缺少节点规格`).toBeTruthy();
        });
    });

    test("展示节点不参与生成，自身不发起生成行为", () => {
        EXTENSION_TYPES.forEach((type) => {
            expect(getNodeGenerationMode(node(type)), `${type} 不应有生成模式`).toBeNull();
        });
    });
});

describe("扩展节点的素材与输入判据", () => {
    test("文本类扩展节点有内容才算素材", () => {
        [CanvasNodeType.Markdown, CanvasNodeType.Svg, CanvasNodeType.Html].forEach((type) => {
            expect(getNodeResourceKind(node(type, { content: "x" }))).toBe("text");
            expect(getNodeResourceKind(node(type, {}))).toBeNull();
            expect(getNodeInputKind(type)).toBe("text");
        });
    });

    test("查看器类节点消费图片但自身不是素材", () => {
        [CanvasNodeType.Panorama, CanvasNodeType.Compare].forEach((type) => {
            expect(getNodeResourceKind(node(type, { content: "x" })), `${type} 不应作为素材`).toBeNull();
            expect(getNodeInputKind(type)).toBe("image");
        });
    });

    test("图表节点吃文本但不产出素材", () => {
        expect(getNodeResourceKind(node(CanvasNodeType.Chart, { content: "[]" }))).toBeNull();
        expect(getNodeInputKind(CanvasNodeType.Chart)).toBe("text");
    });

    test("调色节点即使自身没有 content 也必须算图片素材", () => {
        // 它的图来自上游。若按「有没有 content」判断，它会永远进不了生成输入——
        // 这是个不报错的静默失效，所以单独钉住。
        expect(getNodeResourceKind(node(CanvasNodeType.ColorGrade, {}))).toBe("image");
        expect(getNodeInputKind(CanvasNodeType.ColorGrade)).toBe("image");
    });
});

describe("调色参数", () => {
    test("缺省参数视为未调色", () => {
        expect(isNeutralColorGrade(DEFAULT_COLOR_GRADE)).toBe(true);
        expect(isNeutralColorGrade({ ...DEFAULT_COLOR_GRADE, brightness: 120 })).toBe(false);
        expect(isNeutralColorGrade({ ...DEFAULT_COLOR_GRADE, hueRotate: -10 })).toBe(false);
    });

    test("预览与导出共用同一个 filter 字符串", () => {
        expect(colorGradeCssFilter({ brightness: 110, contrast: 90, saturate: 120, hueRotate: -15 }))
            .toBe("brightness(110%) contrast(90%) saturate(120%) hue-rotate(-15deg)");
    });
});
