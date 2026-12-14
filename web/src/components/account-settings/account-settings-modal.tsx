import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react";
import { Button, Skeleton } from "antd";
import { Bug, Database, FileText, HardDrive, Plug, SlidersHorizontal, UserRound } from "lucide-react";

import { useBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { Kbd } from "@/components/ui/base/kbd";
import { AppModal } from "@/components/ui/product/app-modal";
import { getSettingsShortcutLabel } from "@/lib/settings-navigation";
import DiagnosticsPanel from "@/pages/settings/diagnostics-panel";
import { ModelDefaultGrid } from "@/pages/settings/model-default-grid";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import {
    useSettingsModalStore,
    type SettingsDiagnosticsContext,
    type SettingsModalSection,
} from "@/stores/use-settings-modal-store";
import { isBrowserWorkspace, isWebsiteWorkspace } from "@/services/browser-workspace";
import { AccountBalancePane } from "./account-balance-pane";
import { GeneralSettingsPane } from "./general-settings-pane";
import "./account-settings.css";

const ChannelSettingsPane = lazy(() => import("@/pages/settings/channel-settings-pane").then((module) => ({ default: module.ChannelSettingsPane })));
const PromptPreferencesPane = lazy(() => import("@/pages/settings/prompt-preferences-pane").then((module) => ({ default: module.PromptPreferencesPane })));
const StorageSettingsPane = lazy(() => import("@/pages/settings/storage-settings-pane").then((module) => ({ default: module.StorageSettingsPane })));
const LocalSetupPage = lazy(() => import("@/pages/local-setup"));
const AgentsIntegrationPane = lazy(() => import("@/pages/agents").then((module) => ({ default: module.AgentsIntegrationPane })));

type SettingsNavItem = {
    id: SettingsModalSection;
    label: string;
    icon: ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean | "true" | "false" }>;
};

type SettingsNavGroup = {
    id: string;
    heading: string;
    items: readonly SettingsNavItem[];
};

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
    {
        id: "core",
        heading: "基础",
        items: [
            { id: "general", label: "通用设置", icon: SlidersHorizontal },
            ...(!isWebsiteWorkspace() ? [{ id: "account" as const, label: "账号与余额", icon: UserRound }] : []),
        ],
    },
    {
        id: "creation",
        heading: "创作与存储",
        items: [
            { id: "models", label: "模型与渠道", icon: Database },
            { id: "prompts", label: "提示词偏好", icon: FileText },
            { id: "storage", label: "存储与缓存", icon: HardDrive },
        ],
    },
    {
        id: "system",
        heading: "集成与排查",
        items: [
            { id: "mcp", label: "外部工具 (MCP)", icon: Plug },
            { id: "diagnostics", label: "问题诊断", icon: Bug },
        ],
    },
] as const;

const ALL_SETTINGS_SECTIONS = SETTINGS_NAV_GROUPS.flatMap((group) => group.items);

function SettingsPaneFallback() {
    return (
        <div className="account-settings-loading">
            <Skeleton active paragraph={{ rows: 4 }} />
        </div>
    );
}

export type AccountSettingsModalProps = {
    open: boolean;
    onClose: () => void;
    initialSection?: SettingsModalSection;
    section?: SettingsModalSection;
    onSectionChange?: (section: SettingsModalSection) => void;
    diagnosticsContext?: SettingsDiagnosticsContext | null;
};

export type SettingsWorkspaceContentProps = {
    active: SettingsModalSection;
    onSelect: (section: SettingsModalSection) => void;
    activeModalOpen?: boolean;
    showShortcut?: boolean;
    diagnosticsContext?: SettingsDiagnosticsContext | null;
    onOpenDiagnostics?: () => void;
};

export function SettingsWorkspaceContent({
    active,
    onSelect,
    activeModalOpen = true,
    showShortcut = true,
    diagnosticsContext = null,
    onOpenDiagnostics,
}: SettingsWorkspaceContentProps) {
    const contentRef = useRef<HTMLElement>(null);
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const { connection, syncing, catalogSyncFailed, retryCatalog, busy } = useBeefTVConnection();

    useEffect(() => {
        contentRef.current?.scrollTo({ top: 0 });
    }, [active]);

    const currentSection = ALL_SETTINGS_SECTIONS.find((item) => item.id === active) ?? ALL_SETTINGS_SECTIONS[0];
    const shortcutLabel = getSettingsShortcutLabel();

    return (
        <div className="account-settings-layout">
            <aside className="account-settings-sidebar">
                <div className="account-settings-sidebar-header">
                    <span className="account-settings-sidebar-title">设置</span>
                    {showShortcut ? <Kbd className="account-settings-shortcut-kbd">{shortcutLabel}</Kbd> : null}
                </div>
                <nav className="account-settings-nav" aria-label="设置分类">
                    {SETTINGS_NAV_GROUPS.map((group) => (
                        <div key={group.id} className="account-settings-nav-group">
                            <span className="account-settings-nav-group-label">{group.heading}</span>
                            <div className="account-settings-nav-items">
                                {group.items.map(({ id, label, icon: Icon }) => (
                                    <button
                                        key={id}
                                        type="button"
                                        aria-current={active === id ? "page" : undefined}
                                        onClick={() => onSelect(id)}
                                    >
                                        <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    ))}
                </nav>
            </aside>

            <section
                ref={contentRef}
                className="account-settings-content"
                aria-label={currentSection.label}
                tabIndex={0}
            >
                <header className="account-settings-content-header">
                    <h2>{currentSection.label}</h2>
                </header>

                <div hidden={active !== "general"}>
                    <GeneralSettingsPane active={activeModalOpen && active === "general"} />
                </div>

                {active === "account" && !isWebsiteWorkspace() ? <AccountBalancePane /> : null}

                {active === "models" ? (
                    <div className="account-settings-models-pane">
                        {!isWebsiteWorkspace() && (syncing || catalogSyncFailed || connection?.state === "connected") ? (
                            <div className="account-setting-row account-model-connection">
                                <div>
                                    <h3>Topaz 算力服务</h3>
                                    <p role="status">
                                        {syncing
                                            ? "正在同步模型…"
                                            : catalogSyncFailed
                                                ? "模型同步失败"
                                                : "已连接，模型已同步到本地"}
                                    </p>
                                </div>
                                {catalogSyncFailed ? (
                                    <Button loading={busy} onClick={() => void retryCatalog()}>重试同步</Button>
                                ) : null}
                            </div>
                        ) : null}
                        <Suspense fallback={<SettingsPaneFallback />}>
                            <ChannelSettingsPane embedded onOpenDiagnostics={onOpenDiagnostics ?? (() => onSelect("diagnostics"))} />
                        </Suspense>
                        <div className="account-settings-subsection">
                            <h3>默认模型</h3>
                            <ModelDefaultGrid
                                config={config}
                                onChange={(key, value) => {
                                    updateConfig(key, value);
                                    if (key === "imageModel") {
                                        useCreationPreferencesStore.getState().clearRememberedModel("image");
                                    } else if (key === "videoModel") {
                                        useCreationPreferencesStore.getState().clearRememberedModel("video");
                                    }
                                }}
                            />
                        </div>
                    </div>
                ) : null}

                {active === "prompts" ? (
                    <Suspense fallback={<SettingsPaneFallback />}>
                        <div className="account-settings-embedded-pane">
                            <PromptPreferencesPane />
                        </div>
                    </Suspense>
                ) : null}

                {active === "storage" ? (
                    <Suspense fallback={<SettingsPaneFallback />}>
                        <div className="account-settings-embedded-pane">
                            {isBrowserWorkspace() ? <LocalSetupPage /> : <StorageSettingsPane />}
                        </div>
                    </Suspense>
                ) : null}

                {active === "mcp" ? (
                    <Suspense fallback={<SettingsPaneFallback />}>
                        <div className="agents-page account-settings-embedded-pane account-settings-embedded-agents">
                            {isBrowserWorkspace() ? <LocalSetupPage /> : <AgentsIntegrationPane embedded />}
                        </div>
                    </Suspense>
                ) : null}

                {active === "diagnostics" ? (
                    <DiagnosticsPanel
                        embedded
                        taskId={diagnosticsContext?.taskId}
                        projectId={diagnosticsContext?.projectId}
                    />
                ) : null}
            </section>
        </div>
    );
}

export function AccountSettingsModal({
    open,
    onClose,
    initialSection = "general",
    section,
    onSectionChange,
    diagnosticsContext = null,
}: AccountSettingsModalProps) {
    const [uncontrolledActive, setUncontrolledActive] = useState<SettingsModalSection>(initialSection);
    const active = section ?? uncontrolledActive;
    const setActive = (next: SettingsModalSection) => {
        if (onSectionChange) onSectionChange(next);
        else setUncontrolledActive(next);
    };
    const prevOpenRef = useRef(false);

    useEffect(() => {
        if (open && !prevOpenRef.current && !section) {
            setUncontrolledActive(initialSection);
        }
        prevOpenRef.current = open;
    }, [open, initialSection, section]);

    return (
        <AppModal
            flush
            open={open}
            aria-label="设置"
            width="min(1040px, calc(100vw - 32px))"
            className="account-settings-modal"
            footer={null}
            onCancel={onClose}
        >
            <SettingsWorkspaceContent
                active={active}
                onSelect={setActive}
                activeModalOpen={open}
                diagnosticsContext={diagnosticsContext}
            />
        </AppModal>
    );
}

export function WorkspaceSettingsModalHost() {
    const open = useSettingsModalStore((state) => state.open);
    const section = useSettingsModalStore((state) => state.section);
    const diagnosticsContext = useSettingsModalStore((state) => state.diagnosticsContext);
    const setSection = useSettingsModalStore((state) => state.setSection);
    const closeSettings = useSettingsModalStore((state) => state.closeSettings);
    const setHostMounted = useSettingsModalStore((state) => state.setHostMounted);

    useEffect(() => {
        setHostMounted(true);
        return () => setHostMounted(false);
    }, [setHostMounted]);

    return (
        <AccountSettingsModal
            open={open}
            section={section}
            onSectionChange={setSection}
            diagnosticsContext={diagnosticsContext}
            onClose={closeSettings}
        />
    );
}
