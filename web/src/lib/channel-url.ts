// 渠道地址的纯函数：拼接请求地址、解析本地后端地址、识别系统代理渠道。不依赖 store 状态。
// 这里是 backend/internal/channelurl 的逐行移植：浏览器直连渠道和后台生成任务必须拼出同一个地址，
// 否则同一个渠道在设置页能用、跑任务却 404，或反过来。
const API_PREFIXES = ["/api/plan/v3", "/api/v3", "/api/v1", "/v1beta", "/v1", "/v2", "/v3", "/v4"];

function requestApiPathPrefix(value: string) {
    const lower = value.toLowerCase();
    return API_PREFIXES.find((prefix) =>
        lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}?`) || lower.startsWith(`${prefix}#`),
    ) || "";
}

export function isRawChannelBaseUrl(value: string) {
    const trimmed = value.trim();
    return trimmed.endsWith("#") && !trimmed.slice(0, -1).includes("#");
}

export function cleanChannelBaseUrl(value: string) {
    let trimmed = value.trim();
    if (isRawChannelBaseUrl(trimmed)) trimmed = trimmed.slice(0, -1);
    if (/[?#]/.test(trimmed)) return trimmed;
    return trimmed.replace(/\/+$/, "");
}

export function normalizeChannelBaseUrl(value: string) {
    const clean = cleanChannelBaseUrl(value);
    if (!clean) return "";
    return isRawChannelBaseUrl(value) ? `${clean}#` : clean;
}

const PASTED_ENDPOINT_SUFFIXES = [
    "/chat/completions",
    "/responses",
    "/images/generations",
    "/images/edits",
    "/videos/generations",
    "/videos",
    "/audio/speech",
    "/audio/transcriptions",
    "/v1/messages",
    "/messages",
    "/models",
];

const KNOWN_CHANNEL_HOST_NAMES: ReadonlyArray<{ match: (host: string) => boolean; label: string }> = [
    { match: (h) => h === "api.openai.com", label: "OpenAI" },
    { match: (h) => h === "generativelanguage.googleapis.com", label: "Google Gemini" },
    { match: (h) => h === "api.anthropic.com", label: "Anthropic" },
    { match: (h) => h === "openrouter.ai" || h.endsWith(".openrouter.ai"), label: "OpenRouter" },
    { match: (h) => h === "api.deepseek.com", label: "DeepSeek" },
    { match: (h) => h === "api.moonshot.cn" || h === "api.moonshot.ai", label: "Kimi" },
    { match: (h) => h === "api.siliconflow.cn" || h === "api.siliconflow.com", label: "SiliconFlow" },
    { match: (h) => h === "dashscope.aliyuncs.com", label: "阿里云百炼" },
    { match: (h) => h === "open.bigmodel.cn", label: "智谱清言" },
    { match: (h) => h === "api.minimax.chat" || h === "api.minimaxi.com", label: "MiniMax" },
    { match: (h) => /^ark\.[a-z0-9-]+\.(?:volces|bytepluses)\.com$/.test(h), label: "火山方舟" },
];

function isLocalOrPrivateHost(hostWithPort: string) {
    const hasPort = /:\d+$/.test(hostWithPort);
    const host = hostWithPort.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
    return (
        host === "localhost" ||
        host.endsWith(".local") ||
        host === "::1" ||
        /^f[cd][0-9a-f]{2}:/i.test(host) ||
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host) ||
        (hasPort && !host.includes(".") && !host.includes(":"))
    );
}

/**
 * 整理用户粘贴进来的服务地址：
 * - 自动补齐缺失的 http(s)://（本机/局域网/CGNAT 补 http://，公网域名补 https://）
 * - 自动裁掉误粘贴的完整接口后缀（如 /chat/completions、/responses、/images/generations、/models、Gemini :generateContent）
 * 保留末尾 `#` 无版本前缀锁定标记，不吞掉含账号密码或查询参数的非法片段（仍交由校验层报错）。
 */
export function sanitizePastedChannelBaseUrl(rawValue: string): { value: string; changed: boolean } {
    const trimmed = rawValue.trim();
    if (!trimmed || trimmed.startsWith("/")) {
        return { value: trimmed, changed: false };
    }
    const rawFlag = isRawChannelBaseUrl(trimmed);
    let candidate = rawFlag ? trimmed.slice(0, -1).trim() : trimmed;
    let changed = false;

    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        // 仅在看起来像域名或主机端口时补协议，避免把乱码改写成伪 URL。
        const hostMatch = /^(\[[^\]]+\]|[a-z0-9.-]+)(:\d+)?(?:\/|$)/i.exec(candidate);
        const hostPart = hostMatch?.[1] || "";
        const portPart = hostMatch?.[2] || "";
        const looksLikeHost = Boolean(hostPart) && (
            hostPart.includes(".") ||
            hostPart.toLowerCase() === "localhost" ||
            hostPart.startsWith("[") ||
            Boolean(portPart)
        );
        if (!looksLikeHost) {
            return { value: trimmed, changed: false };
        }
        candidate = `${isLocalOrPrivateHost(`${hostPart}${portPart}`) ? "http://" : "https://"}${candidate}`;
        changed = true;
    }

    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        return { value: trimmed, changed: false };
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        return { value: trimmed, changed: false };
    }

    let pathname = parsed.pathname.replace(/\/+$/, "");
    // 末尾带 `#` 表示用户显式锁定原始路径，不裁剪路径后缀（仅保留协议补齐）。
    if (!rawFlag) {
        // Gemini 完整方法地址：.../v1beta/models/gemini-2.5-pro:generateContent
        const geminiMethodMatch = /\/models\/[^/]+:[a-zA-Z]+$/i.exec(pathname);
        if (geminiMethodMatch) {
            pathname = pathname.slice(0, geminiMethodMatch.index);
            changed = true;
        } else {
            const lowerPath = pathname.toLowerCase();
            for (const suffix of PASTED_ENDPOINT_SUFFIXES) {
                if (lowerPath.endsWith(suffix)) {
                    pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/, "");
                    changed = true;
                    break;
                }
            }
        }
    }

    const base = `${parsed.origin}${pathname}`;
    const value = rawFlag ? `${base}#` : base;
    return { value, changed };
}

/** 根据服务地址生成易认的默认连接名，供空白名称占位或保存兜底。 */
export function suggestChannelNameFromBaseUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim();
    if (!trimmed) return "";
    const sanitized = sanitizePastedChannelBaseUrl(trimmed).value;
    const clean = cleanChannelBaseUrl(sanitized);
    try {
        const parsed = new URL(clean);
        const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        if (!host) return "";
        const known = KNOWN_CHANNEL_HOST_NAMES.find((item) => item.match(host));
        if (known) return known.label;
        if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
            if (parsed.port === "11434") return "Ollama 本地";
            if (parsed.port === "8188") return "ComfyUI 本地";
            return parsed.port ? `本地服务 (${parsed.port})` : "本地模型服务";
        }
        const labels = host.split(".").filter(Boolean);
        if (labels.length >= 3 && (labels[0] === "api" || labels[0] === "www")) {
            return labels.slice(1).join(".");
        }
        return host;
    } catch {
        return "";
    }
}

function baseApiPathPrefix(value: string) {
    const lower = cleanChannelBaseUrl(value).toLowerCase();
    return API_PREFIXES.find((prefix) => lower === prefix || lower.endsWith(prefix)) || "";
}

function unversionedEndpointCandidates(rest: string) {
    const candidates: string[] = [];
    const add = (path: string) => {
        if (!path || path === "/") return;
        candidates.push(path);
        const slash = path.slice(1).indexOf("/");
        if (slash > 0) candidates.push(path.slice(0, 1 + slash));
    };
    add(rest);
    if (rest.startsWith("/query/")) add(rest.slice("/query".length));
    return candidates;
}

function matchedRequestPathOverlap(base: string, fullRequestPath: string) {
    let pathOnly = fullRequestPath;
    const cut = pathOnly.search(/[?#]/);
    if (cut >= 0) pathOnly = pathOnly.slice(0, cut);
    pathOnly = pathOnly.replace(/\/+$/, "");
    if (!pathOnly || pathOnly === "/") return 0;
    const lowerBase = base.toLowerCase();
    const lowerPath = pathOnly.toLowerCase();
    if (lowerBase.endsWith(lowerPath)) return pathOnly.length;
    const prefix = requestApiPathPrefix(lowerPath);
    if (prefix && lowerPath.length > prefix.length + 1) {
        const rest = lowerPath.slice(prefix.length);
        for (const endpoint of unversionedEndpointCandidates(rest)) {
            if (lowerBase.endsWith(prefix + endpoint)) return prefix.length + endpoint.length;
            for (const versionPrefix of API_PREFIXES) {
                if (lowerBase.endsWith(versionPrefix + endpoint)) return versionPrefix.length + endpoint.length;
            }
            if (lowerBase.endsWith(endpoint)) return endpoint.length;
        }
    }
    return 0;
}

export function joinChannelUrl(baseUrl: string, path: string, defaultPrefix = "/v1") {
    const raw = isRawChannelBaseUrl(baseUrl);
    const base = cleanChannelBaseUrl(baseUrl);
    let requestPath = path.trim();
    if (!requestPath) return base;
    if (!requestPath.startsWith("/")) requestPath = `/${requestPath}`;

    const requestPrefix = requestApiPathPrefix(requestPath);
    if (raw) {
        const unversioned = requestPrefix ? requestPath.slice(requestPrefix.length) : requestPath;
        if (!unversioned) return base;
        if (unversioned.startsWith("/")) {
            const overlap = matchedRequestPathOverlap(base, unversioned);
            if (overlap > 0) return base.slice(0, base.length - overlap) + unversioned;
        }
        return base + unversioned;
    }
    const basePrefix = baseApiPathPrefix(base);
    if (requestPrefix) {
        if (basePrefix === requestPrefix) return base + requestPath.slice(requestPrefix.length);
        const trimmedBase = basePrefix ? base.slice(0, -basePrefix.length) : base;
        const overlap = matchedRequestPathOverlap(trimmedBase, requestPath);
        if (overlap > 0) return trimmedBase.slice(0, trimmedBase.length - overlap) + requestPath;
        return trimmedBase + requestPath;
    }
    if (basePrefix) {
        const overlap = matchedRequestPathOverlap(base, requestPath);
        if (overlap > 0) return base.slice(0, base.length - overlap) + requestPath;
        return base + requestPath;
    }
    const prefixedPath = defaultPrefix + requestPath;
    let overlap = matchedRequestPathOverlap(base, prefixedPath);
    if (overlap > 0) return base.slice(0, base.length - overlap) + prefixedPath;
    overlap = matchedRequestPathOverlap(base, requestPath);
    if (overlap > 0) return base.slice(0, base.length - overlap) + requestPath;
    return base + prefixedPath;
}

export function buildApiUrl(baseUrl: string, path: string) {
    let normalizedBaseUrl = normalizeChannelBaseUrl(resolveBackendApiUrl(baseUrl));
    normalizedBaseUrl = normalizeArkPlanBaseUrl(normalizedBaseUrl);
    const requestPath = path.startsWith("/") ? path : `/${path}`;
    if (isSystemProxyBaseUrl(normalizedBaseUrl)) return `${normalizedBaseUrl}${requestPath}`;
    return joinChannelUrl(normalizedBaseUrl, requestPath, "/v1");
}

export function resolveBackendApiUrl(value: string) {
    const url = value.trim();
    if (!url.startsWith("/api/")) return url;
    const backendBaseUrl = String(import.meta.env.VITE_CANVAS_BACKEND_URL || "/api")
        .trim()
        .replace(/\/+$/, "");
    return backendBaseUrl === "/api" ? url : `${backendBaseUrl}${url.slice("/api".length)}`;
}

export function isSystemProxyBaseUrl(baseUrl: string) {
    return Boolean(systemProxyChannelId(baseUrl));
}

export function systemProxyChannelId(baseUrl: string) {
    const value = baseUrl.trim();
    const lowerValue = value.toLowerCase();
    // `/api/<id>` 只认相对路径；第三方绝对地址（如 https://open.bigmodel.cn/api/paas）同样以 /api/<词> 结尾，必须仍按用户渠道处理。
    const markers = value.startsWith("/") && !value.startsWith("//") ? ["/api/ai/system/", "/api/"] : ["/api/ai/system/"];
    for (const marker of markers) {
        const index = lowerValue.lastIndexOf(marker);
        if (index < 0) continue;
        const remainder = value.slice(index + marker.length);
        if (/[/?#]/.test(remainder)) continue;
        const channelId = remainder.trim();
        if (channelId && !channelId.includes("\\") && !["v1", "v1beta", "v2", "v3", "plan", "ai"].includes(channelId.toLowerCase())) return channelId;
    }
    return "";
}

export const BEEFTV_OFFICIAL_HOSTS = ["beeftv.cn", "beeftv.app"] as const;
const MANAGED_GATEWAY_DOMAINS = BEEFTV_OFFICIAL_HOSTS;

export function isManagedGatewayEndpoint(baseUrl?: string): boolean {
    if (!baseUrl) return false;
    try {
        const raw = baseUrl.trim();
        if (!raw) return false;
        const url = new URL(isRawChannelBaseUrl(raw) ? cleanChannelBaseUrl(raw) : raw);
        if (url.protocol !== "https:" && url.protocol !== "http:") return false;
        if (url.username || url.password) return false;
        const host = url.hostname.toLowerCase().replace(/\.+$/, "");
        if (!host) return false;
        return MANAGED_GATEWAY_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    } catch {
        return false;
    }
}

function normalizeArkPlanBaseUrl(baseUrl: string) {
    const raw = isRawChannelBaseUrl(baseUrl);
    try {
        const url = new URL(raw ? cleanChannelBaseUrl(baseUrl) : baseUrl);
        const path = url.pathname.replace(/\/+$/, "");
        const lowerPath = path.toLowerCase();
        const arkPlanIndex = lowerPath.indexOf("/api/plan/v3");
        if (arkPlanIndex < 0) return baseUrl;
        const end = arkPlanIndex + "/api/plan/v3".length;
        if (lowerPath.length !== end && lowerPath[end] !== "/") return baseUrl;
        url.pathname = path.slice(0, end);
        url.search = "";
        url.hash = "";
        const normalized = url.toString().replace(/\/+$/, "");
        return raw ? `${normalized}#` : normalized;
    } catch {
        return baseUrl;
    }
}
