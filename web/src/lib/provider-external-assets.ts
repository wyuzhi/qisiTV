import type { PluginInstallation } from "@/lib/plugins/plugin-types";

export type ProviderExternalAssetRef = {
    /** 外部渠道原生素材引用 URI，例如 asset://asset-xxx、qasset://... */
    uri: string;
    /** 允许透传该外部素材引用的协议 ID 列表（如 ["ysdui-video"]）；缺省时按协议声明的 passthroughMediaSchemes 判断 */
    protocols?: string[];
    /** 可选：进一步限定允许使用该素材的模型名称列表（如 ["doubao-seedance-2-0"]） */
    models?: string[];
    /** 所属插件或外部素材源 ID */
    sourceId?: string;
    /** 面向用户展示的外部素材源名称（如「银盛云枢壹算素材库」） */
    sourceName?: string;
};

export type ProviderExternalAssetSnapshot = {
    id: string;
    title: string;
    kind: "image" | "video" | "audio";
    /** 仅用于画布/弹窗预览，绝不能作为非 providerAsset 外部素材的生成源 */
    previewUrl?: string;
    /** 非 providerAsset 外部素材的真实媒体文件地址 */
    fileUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    bytes?: number;
    durationMs?: number;
    providerAsset?: ProviderExternalAssetRef;
};

const PASSTHROUGH_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{1,23}$/;
const PASSTHROUGH_ID_PATTERN = /^[A-Za-z0-9._:-]+(?:\x2f[A-Za-z0-9._:-]+)*$/;
const RESERVED_MEDIA_SCHEMES = new Set([
    "http",
    "https",
    "file",
    "data",
    "blob",
    "javascript",
    "vbscript",
    "ftp",
    "ftps",
    "ws",
    "wss",
    "about",
    "mailto",
    "tel",
    "resource",
]);

const BUILTIN_PASSTHROUGH_SCHEMES: Readonly<Record<string, readonly string[]>> = {
    "volcengine-ark-video": ["asset"],
    "volcengine-ark-agent-plan-video": ["asset"],
    "seedance-videos-compatible": ["asset"],
};

export function externalAssetRefKey(sourceId: string, itemId: string): string {
    return `${sourceId}:${itemId}`;
}

export function externalAssetCanonicalId(sourceId: string, itemId: string): string {
    return `external:${externalAssetRefKey(sourceId, itemId)}`;
}

export function stripExternalAssetPrefix(id: string): string {
    return id.startsWith("external:") ? id.slice("external:".length) : id;
}

export function normalizeExternalAssetScheme(raw: string): string {
    return raw.trim().toLowerCase().replace(/:\/\/$/, "").replace(/:$/, "");
}

/** 提取自定义外部素材 URI 的合法协议前缀（如 asset、qasset），排除 http/https/data/file 等常规协议。 */
export function parseExternalAssetScheme(rawUri: string | undefined): string | null {
    const trimmed = (rawUri || "").trim();
    if (!trimmed || trimmed.length > 512) return null;
    const sep = trimmed.indexOf("://");
    if (sep <= 0) return null;
    const scheme = trimmed.slice(0, sep).toLowerCase();
    if (!PASSTHROUGH_SCHEME_PATTERN.test(scheme) || RESERVED_MEDIA_SCHEMES.has(scheme)) return null;
    const rest = trimmed.slice(sep + 3);
    if (!rest || rest.includes("..") || /[\s?#@\\]/.test(rest) || !PASSTHROUGH_ID_PATTERN.test(rest)) return null;
    return scheme;
}

export function normalizeProviderExternalAssetRef(
    value: ProviderExternalAssetRef | undefined,
    fallback?: { sourceId?: string; sourceName?: string; protocols?: string[]; models?: string[] },
): ProviderExternalAssetRef | undefined {
    const uri = value?.uri?.trim();
    if (!uri) return undefined;
    const protocols = (value?.protocols?.length ? value.protocols : fallback?.protocols)
        ?.map((item) => item.trim())
        .filter(Boolean);
    const models = (value?.models?.length ? value.models : fallback?.models)
        ?.map((item) => item.trim())
        .filter(Boolean);
    const sourceId = (value?.sourceId || fallback?.sourceId || "").trim() || undefined;
    const sourceName = (value?.sourceName || fallback?.sourceName || "").trim() || undefined;
    return {
        uri,
        ...(protocols?.length ? { protocols: [...new Set(protocols)] } : {}),
        ...(models?.length ? { models: [...new Set(models)] } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(sourceName ? { sourceName } : {}),
    };
}

/** 汇总指定协议允许透传的外部素材协议头（内置协议 + 已启用插件声明）。 */
export function protocolPassthroughMediaSchemes(
    interfaceType: string | undefined,
    installations: ReadonlyArray<PluginInstallation>,
): string[] {
    const protocolId = (interfaceType || "").trim();
    if (!protocolId) return [];
    const schemes = new Set<string>(BUILTIN_PASSTHROUGH_SCHEMES[protocolId] || []);
    for (const item of installations) {
        if (!item.enabled) continue;
        const providers = item.manifest?.contributes?.providers || [];
        for (const provider of providers) {
            const legacyAliases = (provider as { legacyAliases?: string[] }).legacyAliases || [];
            if (provider.id !== protocolId && !legacyAliases.includes(protocolId)) continue;
            for (const raw of provider.passthroughMediaSchemes || []) {
                const scheme = normalizeExternalAssetScheme(raw);
                if (scheme && PASSTHROUGH_SCHEME_PATTERN.test(scheme) && !RESERVED_MEDIA_SCHEMES.has(scheme)) {
                    schemes.add(scheme);
                }
            }
        }
    }
    return [...schemes];
}

export type ExternalAssetCompatibilityResult =
    | { ok: true; uri: string; scheme: string }
    | { ok: false; message: string };

/** 单一真源：判断带外部素材 ID 的参考素材能否发往当前选中的模型渠道。 */
export function evaluateProviderExternalAssetCompatibility(
    ref: ProviderExternalAssetRef,
    target: { interfaceType?: string; model?: string; isManagedBeefTV?: boolean },
    installations: ReadonlyArray<PluginInstallation>,
    itemLabel?: string,
): ExternalAssetCompatibilityResult {
    const uri = ref.uri.trim();
    const displayName = itemLabel?.trim() ? `「${itemLabel.trim()}」` : "该参考素材";
    const sourceLabel = ref.sourceName?.trim() || "外部素材库";
    const scheme = parseExternalAssetScheme(uri);
    if (!scheme) {
        return {
            ok: false,
            message: `${displayName}的外部素材标识格式无效（${uri || "空"}），请重新从${sourceLabel}选择素材`,
        };
    }
    if (target.isManagedBeefTV) {
        return {
            ok: false,
            message: `${displayName}来自${sourceLabel}（${scheme}://），不支持提交到 BeefTV 官方算力；请切回对应渠道模型，或改用本地素材`,
        };
    }
    const interfaceType = (target.interfaceType || "").trim();
    if (ref.protocols?.length && (!interfaceType || !ref.protocols.includes(interfaceType))) {
        return {
            ok: false,
            message: `${displayName}来自${sourceLabel}，仅支持在对应渠道的兼容模型下使用；请切回对应模型，或改用本地素材`,
        };
    }
    const modelName = (target.model || "").trim().toLowerCase();
    if (ref.models?.length && (!modelName || !ref.models.some((item) => item.trim().toLowerCase() === modelName))) {
        return {
            ok: false,
            message: `${displayName}来自${sourceLabel}，不支持当前所选模型；请切回对应渠道的兼容模型，或改用本地素材`,
        };
    }
    const allowedSchemes = protocolPassthroughMediaSchemes(interfaceType, installations);
    if (!allowedSchemes.includes(scheme)) {
        return {
            ok: false,
            message: `${displayName}使用了外部素材标识（${scheme}://），当前模型渠道不支持该来源；请切回对应渠道模型，或改用本地素材`,
        };
    }
    return { ok: true, uri, scheme };
}
