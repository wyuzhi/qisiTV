import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("模型 Logo 选择器", () => {
    test("使用按需精选图标清单避免全量通配符打包且每个图标源码存在", () => {
        const source = readFileSync(resolve(import.meta.dir, "../src/components/model-logo.tsx"), "utf8");
        const iconPaths = [...source.matchAll(/@lobehub\/icons\/es\/([^/"]+)\/components\/Mono/g)].map((match) => match[1]!);

        expect(source).not.toContain("import.meta.glob");
        expect(iconPaths.length).toBeGreaterThanOrEqual(50);
        expect(iconPaths).toContain("OpenAI");
        expect(iconPaths).toContain("Anthropic");
        expect(iconPaths).toContain("Gemini");
        expect(iconPaths).toContain("DeepSeek");
        expect(iconPaths).toContain("Qwen");
        expect(iconPaths).toContain("Doubao");
        expect(iconPaths).toContain("Kling");
        for (const iconId of iconPaths) {
            expect(existsSync(resolve(import.meta.dir, `../node_modules/@lobehub/icons/es/${iconId}/components/Mono.js`))).toBe(true);
        }
    });
});
