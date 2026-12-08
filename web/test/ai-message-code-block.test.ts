import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AiMessageCodeBlock, highlightCodeBlock, resolveSupportedCodeLanguage } from "@/components/ai/ai-message-code-block";

describe("AiMessageCodeBlock on-demand shiki/core highlighting", () => {
    test("highlights practical languages and aliases with dual-theme CSS variables", async () => {
        expect(resolveSupportedCodeLanguage("sh")).toBe("shellscript");
        expect(resolveSupportedCodeLanguage("TS")).toBe("typescript");
        expect(resolveSupportedCodeLanguage("dockerfile")).toBe("docker");
        expect(resolveSupportedCodeLanguage("py")).toBe("python");

        for (const [lang, sample] of [
            ["json", '{"ok": true}'],
            ["ts", "const count: number = 42;"],
            ["bash", "echo hello"],
            ["go", "package main\nfunc main() {}"],
            ["yaml", "name: beeftv\nenabled: true"],
            ["dockerfile", "FROM node:22-alpine"],
        ] as const) {
            const html = await highlightCodeBlock(sample, lang);
            expect(html).not.toBeNull();
            expect(html!).toContain('class="shiki');
            expect(html!).toContain("--shiki-light:");
            expect(html!).toContain("--shiki-dark:");
        }
    });

    test("falls back cleanly to plain text for unlisted, prototype-key, or empty languages", async () => {
        expect(resolveSupportedCodeLanguage("unknown-lang")).toBeNull();
        expect(resolveSupportedCodeLanguage("constructor")).toBeNull();
        expect(resolveSupportedCodeLanguage("toString")).toBeNull();
        expect(resolveSupportedCodeLanguage("__proto__")).toBeNull();
        expect(await highlightCodeBlock("+++[>+++<-]", "brainfuck")).toBeNull();
        expect(await highlightCodeBlock("const a = 1;", "constructor")).toBeNull();
        expect(await highlightCodeBlock("plain text", "")).toBeNull();
        expect(await highlightCodeBlock("   ", "ts")).toBeNull();

        const html = renderToStaticMarkup(
            createElement(
                AiMessageCodeBlock,
                { isStreaming: true },
                createElement("code", { className: "language-typescript" }, "const x = 1;"),
            ),
        );
        expect(html).toContain("ai-message-codeblock");
        expect(html).toContain("typescript");
        expect(html).toContain("const x = 1;");
    });
});
