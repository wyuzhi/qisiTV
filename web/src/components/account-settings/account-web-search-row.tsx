import { App, Button, Input, Segmented, Select } from "antd";
import "./account-settings.css";
import { useEffect, useState } from "react";

import { useWebSearchSetting } from "@/hooks/use-web-search-setting";
import {
    defaultWebSearchBaseUrl,
    hasSavedWebSearchKey,
    WEB_SEARCH_MODE_OPTIONS,
    WEB_SEARCH_PROVIDER_OPTIONS,
    webSearchStatusDescription,
    type WebSearchMode,
    type WebSearchProvider,
} from "@/services/api/web-search";

export function AccountWebSearchRow({ enabled }: { enabled: boolean }) {
    const { message } = App.useApp();
    const { config, loading, saving, testing, error, refresh, save, test } = useWebSearchSetting(enabled);

    const [draftMode, setDraftMode] = useState<WebSearchMode | null>(null);
    const [provider, setProvider] = useState<WebSearchProvider>("deepseek");
    const [baseUrl, setBaseUrl] = useState("");
    const [apiKey, setApiKey] = useState("");
    const [testNote, setTestNote] = useState("");
    const [showCustomForm, setShowCustomForm] = useState(false);

    useEffect(() => {
        if (!config) return;
        setDraftMode(null);
        setProvider(config.provider);
        setBaseUrl(config.baseUrl);
        setApiKey("");
        if (config.mode === "custom" || config.hasApiKey) {
            setShowCustomForm(true);
        }
    }, [config]);

    const effectiveMode: WebSearchMode = draftMode ?? config?.mode ?? "auto";

    const handleModeChange = async (nextMode: WebSearchMode) => {
        if (!config || effectiveMode === nextMode || saving) return;
        setTestNote("");
        if (nextMode === "custom") {
            setShowCustomForm(true);
            if (provider === "custom" && !baseUrl.trim()) {
                setDraftMode("custom");
                return;
            }
        }
        setDraftMode(null);
        const saved = await save({ mode: nextMode });
        if (saved) {
            message.success(
                nextMode === "off"
                    ? "已关闭联网搜索"
                    : nextMode === "custom"
                      ? "已切换为自定义联网搜索"
                      : "已切换为自动联网搜索"
            );
        }
    };

    const handleSaveCustom = async () => {
        if (saving) return;
        setTestNote("");
        const targetMode: WebSearchMode = effectiveMode === "off" ? "custom" : effectiveMode;
        const saved = await save({
            mode: targetMode,
            provider,
            baseUrl: baseUrl.trim(),
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        });
        if (saved) {
            setDraftMode(null);
            setApiKey("");
            message.success("联网搜索配置已保存，立即生效");
        }
    };

    const handleClearKey = async () => {
        if (saving) return;
        setTestNote("");
        const saved = await save({ clearApiKey: true });
        if (saved) {
            setApiKey("");
            message.success("已清除联网搜索 API Key");
        }
    };

    const handleTest = async (preferCustom: boolean) => {
        if (testing) return;
        setTestNote("");
        const result = await test(
            preferCustom
                ? {
                      mode: "custom",
                      provider,
                      baseUrl: baseUrl.trim(),
                      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                  }
                : { mode: effectiveMode === "off" ? "auto" : effectiveMode }
        );
        if (result?.ok) {
            const providerLabel =
                WEB_SEARCH_PROVIDER_OPTIONS.find((item) => item.value === result.provider)?.label ?? result.provider;
            const sourceLabel = result.source === "managed" ? "BeefTV 官方算力" : providerLabel;
            const summary = `连通正常（${sourceLabel}，返回 ${result.resultCount} 条结果，耗时 ${result.latencyMs}ms）`;
            setTestNote(summary);
            message.success(summary);
        }
    };

    const defaultPlaceholder = defaultWebSearchBaseUrl(provider);
    const hasSavedKey = hasSavedWebSearchKey(config, provider, baseUrl);
    const busy = saving || testing;
    const shouldRenderForm =
        Boolean(config) &&
        effectiveMode !== "off" &&
        (effectiveMode === "custom" || showCustomForm || !config!.managedReady);

    return (
        <div className="account-web-search-block">
            <div className="account-setting-row">
                <div>
                    <h3>联网搜索</h3>
                    <p>{webSearchStatusDescription(config, loading, Boolean(error))}</p>
                    {error ? <p role="alert" className="account-setting-error">{error}</p> : null}
                    {testNote ? <p role="status">{testNote}</p> : null}
                </div>
                {!config && error ? (
                    <Button loading={loading} onClick={() => void refresh()}>重试</Button>
                ) : (
                    <Segmented
                        className="account-proxy-control"
                        aria-label="联网搜索模式"
                        value={effectiveMode}
                        disabled={loading || busy || !config}
                        options={WEB_SEARCH_MODE_OPTIONS}
                        onChange={(value) => void handleModeChange(value as WebSearchMode)}
                    />
                )}
            </div>
            {config && effectiveMode === "auto" && config.managedReady && !shouldRenderForm ? (
                <div className="account-web-search-toggle">
                    <Button size="small" onClick={() => setShowCustomForm(true)}>配置备用搜索接口</Button>
                    <Button size="small" loading={testing} onClick={() => void handleTest(false)}>测试搜索</Button>
                </div>
            ) : null}
            {shouldRenderForm ? (
                <div className="account-web-search-panel">
                    <div className="account-web-search-grid">
                        <label className="account-web-search-field">
                            <span>搜索服务</span>
                            <Select
                                value={provider}
                                disabled={busy}
                                options={WEB_SEARCH_PROVIDER_OPTIONS.map(({ label, value }) => ({ label, value }))}
                                onChange={(val) => {
                                    setProvider(val);
                                    setBaseUrl("");
                                    setApiKey("");
                                    setTestNote("");
                                }}
                            />
                        </label>
                        <label className="account-web-search-field">
                            <span>接口地址（URL）</span>
                            <Input
                                value={baseUrl}
                                disabled={busy}
                                placeholder={defaultPlaceholder ? `留空默认 ${defaultPlaceholder}` : "例如 https://search.example.com/v1"}
                                onChange={(e) => {
                                    setBaseUrl(e.target.value);
                                    setApiKey("");
                                    setTestNote("");
                                }}
                            />
                        </label>
                    </div>
                    <label className="account-web-search-field">
                        <span>API Key</span>
                        <Input.Password
                            value={apiKey}
                            disabled={busy}
                            autoComplete="off"
                            placeholder={
                                hasSavedKey
                                    ? "已加密保存密钥，留空保持不变"
                                    : "填入搜索服务 API Key（加密保存，升级保留）"
                            }
                            onChange={(e) => setApiKey(e.target.value)}
                        />
                    </label>
                    <div className="account-web-search-actions">
                        <Button type="primary" size="small" loading={saving} disabled={testing} onClick={() => void handleSaveCustom()}>
                            保存搜索配置
                        </Button>
                        <Button size="small" loading={testing} disabled={saving} onClick={() => void handleTest(true)}>
                            测试搜索
                        </Button>
                        {hasSavedKey ? (
                            <Button size="small" disabled={busy} onClick={() => void handleClearKey()}>
                                清除密钥
                            </Button>
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
