import { Alert, App, Button } from "antd";
import { ArrowLeft, Bug, Database, FileText, HardDrive, Plug, SlidersHorizontal } from "lucide-react";
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";

import { GeneralSettingsPane } from "@/components/account-settings/general-settings-pane";
import "@/components/account-settings/account-settings.css";
import { PageHeader } from "@/components/layout/workspace-page";
import LocalSetupPage from "@/pages/local-setup";
import { AgentsIntegrationPane } from "@/pages/agents";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { ChannelSettingsPane, channelValidationError, focusInvalidChannelField, isChannelReady } from "./channel-settings-pane";
import DiagnosticsPanel from "./diagnostics-panel";
import { ModelDefaultGrid } from "./model-default-grid";
import { PromptPreferencesPane } from "./prompt-preferences-pane";
import { StorageSettingsPane } from "./storage-settings-pane";
import { isBrowserWorkspace } from "@/services/browser-workspace";

type ConfigSectionKey = "general" | "channels" | "prompts" | "storage" | "diagnostics" | "mcp";

export function isConfigSection(value: string | null): value is ConfigSectionKey {
    return (
        value === "general" ||
        value === "channels" ||
        value === "prompts" ||
        value === "storage" ||
        value === "diagnostics" ||
        value === "mcp"
    );
}

function resolveRequestedSection(value: string | null): ConfigSectionKey {
    if (value === "models") return "channels";
    if (value === "preferences") return "prompts";
    return isConfigSection(value) ? value : "channels";
}

const pageNavItems: Array<{
    id: ConfigSectionKey;
    label: string;
    icon: typeof Database;
}> = [
    { id: "general", label: "通用设置", icon: SlidersHorizontal },
    { id: "channels", label: "模型与渠道", icon: Database },
    { id: "prompts", label: "提示词偏好", icon: FileText },
    { id: "storage", label: "存储与缓存", icon: HardDrive },
    { id: "mcp", label: "外部工具 (MCP)", icon: Plug },
    { id: "diagnostics", label: "问题诊断", icon: Bug },
];

export default function SettingsPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const requestedSection = searchParams.get("section");
    const customChannelsEnabled = useUserStore((state) => state.features.customChannelsEnabled);
    const initialSection = resolveRequestedSection(requestedSection);
    const [activeTab, setActiveTab] = useState<ConfigSectionKey>(initialSection);
    const [saveError, setSaveError] = useState("");
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const shouldPromptContinue = searchParams.get("continue") === "1";
    useEffect(() => { setSaveError(""); }, [config.channels]);
    const userChannels = config.channels.filter((channel) => channel.scope !== "system");

    useLayoutEffect(() => {
        document.body.classList.add("app-user-overlays");
        return () => document.body.classList.remove("app-user-overlays");
    }, []);

    useEffect(() => {
        setActiveTab(resolveRequestedSection(requestedSection));
    }, [requestedSection]);

    const selectSection = (section: ConfigSectionKey) => {
        setActiveTab(section);
        const next = new URLSearchParams(searchParams);
        next.set("section", section);
        setSearchParams(next, { replace: true });
    };

    const finishConfig = () => {
        const invalidChannel = customChannelsEnabled ? userChannels.find((channel) => channelValidationError(channel)) : undefined;
        if (invalidChannel) {
            selectSection("channels");
            setSaveError(`${invalidChannel.name || "未命名渠道"}：${channelValidationError(invalidChannel)}`);
            focusInvalidChannelField(invalidChannel);
            return;
        }
        if (!effectiveConfig.channels.some(isChannelReady)) {
            selectSection("channels");
            setSaveError(customChannelsEnabled ? (shouldPromptContinue ? "请先完成至少一个渠道的 Base URL、API Key 和模型配置" : "当前没有可用渠道，请先完成连接信息和模型配置") : "当前没有可用的系统模型，请联系管理员配置系统渠道");
            return;
        }
        message.success("配置已保存，正在返回创作页面");
        navigate(-1);
    };

    const panes: Record<Exclude<ConfigSectionKey, "diagnostics">, ReactNode> = {
        general: (
            <SettingsPane>
                <PageHeader title="通用设置" />
                <GeneralSettingsPane active={activeTab === "general"} />
            </SettingsPane>
        ),
        channels: (
            <SettingsPane>
                {saveError ? <Alert type="error" showIcon title={saveError} className="mb-3" /> : null}
                <ChannelSettingsPane onOpenDiagnostics={() => selectSection("diagnostics")} />
                <div className="settings-section model-default-section">
                    <div className="settings-pane-header">
                        <div className="min-w-0">
                            <h2>默认模型</h2>
                        </div>
                    </div>
                    <ModelDefaultGrid config={effectiveConfig} onChange={(key, model) => updateConfig(key, model)} />
                </div>
            </SettingsPane>
        ),
        prompts: (
            <SettingsPane>
                <PageHeader title="提示词偏好" />
                <PromptPreferencesPane />
            </SettingsPane>
        ),
        storage: (
            <SettingsPane>
                <PageHeader title="存储与缓存" />
                {isBrowserWorkspace() ? <LocalSetupPage /> : <StorageSettingsPane />}
            </SettingsPane>
        ),
        mcp: (
            <SettingsPane>
                <div className="agents-page">
                    {isBrowserWorkspace() ? <LocalSetupPage /> : <AgentsIntegrationPane />}
                </div>
            </SettingsPane>
        ),
    };

    if (requestedSection === "assistant") {
        return <Navigate to="/skills" replace />;
    }

    return (
        <main className="settings-page app-workspace-page app-user-workspace app-section-page flex h-full min-h-0 flex-col text-foreground">
            {shouldPromptContinue ? (
                <div className="settings-topbar shrink-0">
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                        <Button icon={<ArrowLeft className="size-4" />} onClick={() => navigate(-1)}>返回创作</Button>
                        <Button type="primary" onClick={finishConfig}>保存并返回</Button>
                    </div>
                </div>
            ) : null}
            <div className="settings-library-frame flex min-h-0 flex-1 flex-col md:flex-row">
                <nav className="settings-page-nav" aria-label="设置分类">
                    {pageNavItems.map(({ id, label, icon: Icon }) => (
                        <button
                            key={id}
                            type="button"
                            className="settings-page-nav-button"
                            aria-current={activeTab === id ? "page" : undefined}
                            onClick={() => selectSection(id)}
                        >
                            <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
                            <span>{label}</span>
                        </button>
                    ))}
                </nav>
                <section className="settings-content flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="app-workspace-scroll app-section-page-content min-h-0 flex-1 overflow-y-auto overscroll-contain">
                        <div className="settings-pane-root mx-auto w-full max-w-none">
                            {panes[activeTab === "diagnostics" ? "channels" : activeTab]}
                        </div>
                    </div>
                </section>
            </div>
            <DiagnosticsPanel
                open={activeTab === "diagnostics"}
                onClose={() => selectSection("channels")}
                taskId={searchParams.get("taskId") || undefined}
                projectId={searchParams.get("projectId") || undefined}
            />
        </main>
    );
}

function SettingsPane({ children, fill = false }: { children: ReactNode; fill?: boolean }) {
    return <div className={fill ? "settings-pane h-full" : "settings-pane"}>{children}</div>;
}
