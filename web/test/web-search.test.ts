import { describe, expect, test } from "bun:test";
import {
    defaultWebSearchBaseUrl,
    hasSavedWebSearchKey,
    webSearchStatusDescription,
    type WebSearchConfig,
} from "../src/services/api/web-search";

describe("web-search settings helpers", () => {
    test("maps provider presets to expected default base URLs", () => {
        expect(defaultWebSearchBaseUrl("deepseek")).toBe("https://api.deepseek.com/v1");
        expect(defaultWebSearchBaseUrl("tavily")).toBe("https://api.tavily.com");
        expect(defaultWebSearchBaseUrl("exa")).toBe("https://api.exa.ai");
        expect(defaultWebSearchBaseUrl("custom")).toBe("");
    });

    test("only the saved provider and effective origin may reuse a stored key", () => {
        const saved: WebSearchConfig = { provider: "deepseek", baseUrl: "", defaultBaseUrl: defaultWebSearchBaseUrl("deepseek"), hasApiKey: true, mode: "custom", managedReady: false, effectiveSource: "custom" };
        expect(hasSavedWebSearchKey(saved, "deepseek", "https://API.DEEPSEEK.COM/v2/")).toBe(true);
        expect(hasSavedWebSearchKey(saved, "deepseek", "https://api.deepseek.com:443/v1")).toBe(true);
        for (const base of ["http://api.deepseek.com/v1", "https://api.deepseek.com:18182/v1", "https://other.example/v1", "/v1"]) {
            expect(hasSavedWebSearchKey(saved, "deepseek", base)).toBe(false);
        }
        expect(hasSavedWebSearchKey(saved, "tavily", saved.defaultBaseUrl)).toBe(false);
        expect(hasSavedWebSearchKey({ ...saved, hasApiKey: false }, "deepseek", "")).toBe(false);
    });

    test("renders clear plain-language status copy across modes", () => {
        expect(webSearchStatusDescription(null, true, false)).toContain("正在读取");
        expect(webSearchStatusDescription(null, false, true)).toContain("暂时无法读取");

        const base: WebSearchConfig = {
            mode: "auto",
            provider: "deepseek",
            baseUrl: "",
            hasApiKey: false,
            defaultBaseUrl: "https://api.deepseek.com/v1",
            managedReady: false,
            effectiveSource: "unconfigured",
        };
        expect(webSearchStatusDescription(base, false, false)).toContain("尚未配置");
        expect(webSearchStatusDescription({ ...base, managedReady: true, effectiveSource: "managed" }, false, false)).toContain("BeefTV 官方算力");
        expect(webSearchStatusDescription({ ...base, mode: "custom", hasApiKey: true, effectiveSource: "custom" }, false, false)).toContain("DeepSeek 官方搜索");
        expect(webSearchStatusDescription({ ...base, mode: "off", effectiveSource: "disabled" }, false, false)).toContain("已关闭");
    });
});
