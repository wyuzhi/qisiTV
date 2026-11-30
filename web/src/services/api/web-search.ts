import { http } from "./request";

export type WebSearchMode = "auto" | "custom" | "off";
export type WebSearchProvider = "deepseek" | "tavily" | "exa" | "custom";
export type WebSearchEffectiveSource = "managed" | "custom" | "disabled" | "unconfigured";

export type WebSearchConfig = {
    mode: WebSearchMode;
    provider: WebSearchProvider;
    baseUrl: string;
    hasApiKey: boolean;
    defaultBaseUrl: string;
    managedReady: boolean;
    effectiveSource: WebSearchEffectiveSource;
};

export type UpdateWebSearchConfigInput = {
    mode?: WebSearchMode;
    provider?: WebSearchProvider;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
};

export type TestWebSearchInput = UpdateWebSearchConfigInput & {
    query?: string;
};

export type TestWebSearchResult = {
    ok: boolean;
    source: string;
    provider: WebSearchProvider;
    latencyMs: number;
    resultCount: number;
    sample?: Array<{ title: string; url: string; snippet?: string }>;
};

export const WEB_SEARCH_MODE_OPTIONS: Array<{ label: string; value: WebSearchMode }> = [
    { label: "自动", value: "auto" },
    { label: "自定义", value: "custom" },
    { label: "关闭", value: "off" },
];

export const WEB_SEARCH_PROVIDER_OPTIONS: Array<{ label: string; value: WebSearchProvider; defaultUrl: string }> = [
    { label: "DeepSeek 官方搜索", value: "deepseek", defaultUrl: "https://api.deepseek.com/v1" },
    { label: "Tavily", value: "tavily", defaultUrl: "https://api.tavily.com" },
    { label: "Exa", value: "exa", defaultUrl: "https://api.exa.ai" },
    { label: "自定义兼容接口", value: "custom", defaultUrl: "" },
];

export function defaultWebSearchBaseUrl(provider: WebSearchProvider): string {
    return WEB_SEARCH_PROVIDER_OPTIONS.find((item) => item.value === provider)?.defaultUrl ?? "";
}

function searchCredentialOrigin(provider: WebSearchProvider, baseUrl: string): string | undefined {
    const value = baseUrl.trim() || defaultWebSearchBaseUrl(provider);
    if (!/^https?:\/\//i.test(value) || /[\\?#]/.test(value)) return undefined;
    try {
        const parsed = new URL(value);
        if (parsed.username || parsed.password) return undefined;
        return parsed.origin;
    } catch {
        return undefined;
    }
}

export function hasSavedWebSearchKey(config: WebSearchConfig | null, provider: WebSearchProvider, baseUrl: string): boolean {
    if (!config?.hasApiKey || config.provider !== provider) return false;
    const origin = searchCredentialOrigin(provider, baseUrl);
    return origin !== undefined && origin === searchCredentialOrigin(config.provider, config.baseUrl);
}

function normalizeWebSearchConfig(raw: unknown): WebSearchConfig {
    if (!raw || typeof raw !== "object") {
        throw new Error("联网搜索配置格式无效");
    }
    const r = raw as Record<string, unknown>;
    const mode: WebSearchMode = r.mode === "custom" || r.mode === "off" ? r.mode : "auto";
    const provider: WebSearchProvider =
        r.provider === "tavily" || r.provider === "exa" || r.provider === "custom" ? r.provider : "deepseek";
    const effectiveSource: WebSearchEffectiveSource =
        r.effectiveSource === "managed" ||
        r.effectiveSource === "custom" ||
        r.effectiveSource === "disabled" ||
        r.effectiveSource === "unconfigured"
            ? r.effectiveSource
            : "unconfigured";
    return {
        mode,
        provider,
        baseUrl: typeof r.baseUrl === "string" ? r.baseUrl : "",
        hasApiKey: Boolean(r.hasApiKey),
        defaultBaseUrl: typeof r.defaultBaseUrl === "string" ? r.defaultBaseUrl : defaultWebSearchBaseUrl(provider),
        managedReady: Boolean(r.managedReady),
        effectiveSource,
    };
}

export async function getWebSearchConfig(signal?: AbortSignal): Promise<WebSearchConfig> {
    const raw = await http.get<WebSearchConfig>("/workspace/web-search-config", { signal });
    return normalizeWebSearchConfig(raw);
}

export async function updateWebSearchConfig(input: UpdateWebSearchConfigInput): Promise<WebSearchConfig> {
    const raw = await http.put<WebSearchConfig>("/workspace/web-search-config", input);
    return normalizeWebSearchConfig(raw);
}

export async function testWebSearchConfig(input: TestWebSearchInput = {}): Promise<TestWebSearchResult> {
    return http.post<TestWebSearchResult>("/workspace/web-search-config/test", input);
}

export function webSearchStatusDescription(config: WebSearchConfig | null, loading: boolean, failed: boolean): string {
    if (!config) {
        if (failed) return "暂时无法读取联网搜索设置，请稍后重试。";
        return loading ? "正在读取联网搜索设置…" : "管理内置助手的联网搜索来源；公开网页文档读取对所有用户默认可用。";
    }
    if (config.mode === "off") {
        return "已关闭联网搜索；直接粘贴文档或网址仍可通过本机安全抓取读取。";
    }
    if (config.effectiveSource === "managed") {
        return "优先使用 BeefTV 官方算力联网搜索；也可在下方补充自定义搜索接口作为备用。";
    }
    if (config.effectiveSource === "custom") {
        const providerLabel = WEB_SEARCH_PROVIDER_OPTIONS.find((item) => item.value === config.provider)?.label ?? config.provider;
        return `当前使用自定义搜索（${providerLabel}），换任意模型都能共用联网搜索。`;
    }
    return "尚未配置搜索服务。选择 DeepSeek、Tavily、Exa 或兼容接口，填入该服务的 API Key 即可启用。";
}
