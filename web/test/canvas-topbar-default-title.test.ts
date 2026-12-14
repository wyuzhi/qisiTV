import { describe, expect, test } from "bun:test";
import { formatCanvasTopBarTitle } from "@/pages/canvas/canvas-project-top-bar";

describe("qisiTV canvas top bar", () => {
    test("maps the local project placeholder to the workspace label", () => {
        expect(formatCanvasTopBarTitle("未命名项目")).toBe("未命名工作区");
        expect(formatCanvasTopBarTitle("未命名画布")).toBe("未命名工作区");
        expect(formatCanvasTopBarTitle("")).toBe("未命名工作区");
        expect(formatCanvasTopBarTitle(undefined)).toBe("未命名工作区");
        expect(formatCanvasTopBarTitle("雨夜侦探")).toBe("雨夜侦探");
    });
});
