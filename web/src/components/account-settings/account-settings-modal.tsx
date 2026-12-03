import { App, Button, Segmented, Switch } from "antd";
import { Bug, Database, Plug, Settings2, UserRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { AppChangelogButton, APP_VERSION, formatAppVersionLabel } from "@/components/layout/app-changelog-modal";
import { useBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { AppModal } from "@/components/ui/product/app-modal";
import { useDesktopUpdate } from "@/hooks/use-desktop-update";
import { useNetworkProxySetting } from "@/hooks/use-network-proxy-setting";
import {
    getTaskCompletionSoundEnabled,
    onTaskCompletionSoundChange,
    playTaskCompletionChime,
} from "@/lib/task-completion-sound";
import DiagnosticsPanel from "@/pages/settings/diagnostics-panel";
import { ModelDefaultGrid } from "@/pages/settings/model-default-grid";
import { NETWORK_PROXY_OPTIONS, networkProxyDescription, networkProxySavedNotice, type NetworkProxyMode } from "@/services/api/network-proxy";
import type { VideoDefaultAudioPreference } from "@/services/api/workspace-settings";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useThemeStore, type ThemePreference } from "@/stores/use-theme-store";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import { AccountBuiltinPlugins } from "./account-builtin-plugins";
import { AccountBalancePane } from "./account-balance-pane";
import { AccountWebSearchRow } from "./account-web-search-row";
import "./account-settings.css";

const sections = [
    { id: "account", label: "账号与余额", icon: UserRound },
    { id: "general", label: "通用设置", icon: Settings2 },
    { id: "models", label: "模型", icon: Database },
    { id: "plugins", label: "内置插件", icon: Plug },
    { id: "diagnostics", label: "问题诊断", icon: Bug },
] as const;
export type AccountSettingsSection = typeof sections[number]["id"];

export function AccountSettingsModal({
    open,
    initialSection = "account",
    onClose,
}: {
    open: boolean;
    initialSection?: AccountSettingsSection;
    onClose: () => void;
}) {
    const { message } = App.useApp();
    const [active, setActive] = useState<AccountSettingsSection>(initialSection);
    const [soundEnabled, setSoundEnabled] = useState<boolean>(() => getTaskCompletionSoundEnabled());
    const contentRef = useRef<HTMLElement>(null);
    const navigate = useNavigate();
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const theme = useThemeStore((state) => state.preference);
    const videoDefaultAudio = useWorkspaceSettingsStore((state) => state.preferences.videoDefaultAudio);
    const settingsRevision = useWorkspaceSettingsStore((state) => state.revision);
    const updateWorkspaceSettings = useWorkspaceSettingsStore((state) => state.updateSettings);
    const { state: updateState } = useDesktopUpdate();
    const installedVersion = formatAppVersionLabel(updateState.currentVersion || APP_VERSION);
    const { connection, syncing, catalogSyncFailed, retryCatalog, busy } = useBeefTVConnection();
    const {
        status: proxyStatus,
        loading: proxyLoading,
        saving: proxySaving,
        error: proxyError,
        refresh: refreshProxy,
        saveMode: saveProxyMode,
    } = useNetworkProxySetting(open && active === "general");
    useEffect(() => onTaskCompletionSoundChange(() => setSoundEnabled(getTaskCompletionSoundEnabled())), []);
    useEffect(() => { if (open) setActive(initialSection); }, [open, initialSection]);
    useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [active]);
    useEffect(() => {
        if (open && active === "general" && settingsRevision > 0) {
            void refreshProxy();
        }
    }, [open, active, settingsRevision, refreshProxy]);
    const goTo = (path: string) => { onClose(); navigate(path); };
    const handleProxyModeChange = async (mode: NetworkProxyMode) => {
        if (proxyStatus?.mode === mode || proxySaving) return;
        const next = await saveProxyMode(mode);
        if (next) {
            message.success(networkProxySavedNotice(mode, next.assistantRestartPending));
        }
    };
    return <AppModal flush open={open} aria-label="账户设置" width="min(960px, calc(100vw - 32px))" className="account-settings-modal" footer={null} onCancel={onClose}>
        <div className="account-settings-layout">
            <nav className="account-settings-nav" aria-label="账户设置分类">
                {sections.map(({ id, label, icon: Icon }) => <button key={id} type="button" aria-current={active === id ? "page" : undefined} onClick={() => setActive(id)}>
                    <Icon size={18} strokeWidth={1.8} aria-hidden="true" /><span>{label}</span>
                </button>)}
            </nav>
            <section ref={contentRef} className="account-settings-content" aria-label={sections.find((section) => section.id === active)?.label} tabIndex={0}>
                <h2>{sections.find((section) => section.id === active)?.label}</h2>
                {active === "account" ? <AccountBalancePane /> : null}
                {active === "general" ? <>
                    <div className="account-setting-row"><h3>外观</h3><Segmented className="account-appearance-control" aria-label="外观模式" value={theme} options={[{ label: "浅色", value: "light" }, { label: "深色", value: "dark" }, { label: "跟随系统", value: "system" }]} onChange={(value) => { const next = value as ThemePreference; void updateWorkspaceSettings({ theme: next }).then((saved) => { if (!saved) message.error("外观设置保存失败，请重试"); }); }} /></div>
                    <div className="account-setting-row">
                        <div><h3>任务完成提示音</h3><p>画布或创作任务生成完成后播放轻柔提示音</p></div>
                        <Switch
                            checked={soundEnabled}
                            aria-label="任务完成提示音"
                            onChange={(checked) => {
                                setSoundEnabled(checked);
                                void updateWorkspaceSettings({ taskCompletionSound: checked }).then((saved) => {
                                    if (!saved) {
                                        setSoundEnabled(useWorkspaceSettingsStore.getState().preferences.taskCompletionSound);
                                        message.error("提示音设置保存失败，请重试");
                                        return;
                                    }
                                    if (checked) playTaskCompletionChime({ force: true });
                                });
                            }}
                        />
                    </div>
                    <div className="account-setting-row">
                        <div>
                            <h3>视频默认生成声音</h3>
                            <p>控制新建视频节点或切换模型时的默认声音开关；节点内随时可单独切换</p>
                        </div>
                        <Segmented
                            className="account-appearance-control"
                            aria-label="视频默认生成声音"
                            value={videoDefaultAudio}
                            options={[
                                { label: "跟随模型", value: "model" },
                                { label: "默认开启", value: "on" },
                                { label: "默认关闭", value: "off" },
                            ]}
                            onChange={(value) => {
                                void updateWorkspaceSettings({ videoDefaultAudio: value as VideoDefaultAudioPreference }).then((saved) => {
                                    if (!saved) message.error("视频声音默认设置保存失败，请重试");
                                });
                            }}
                        />
                    </div>
                    <div className="account-setting-row">
                        <div>
                            <h3>网络代理</h3>
                            <p>{networkProxyDescription(proxyStatus, proxyLoading, Boolean(proxyError))}</p>
                            {proxyStatus?.assistantRestartPending ? <p role="status">助手当前正忙或正在重启，空闲后将自动应用新设置。</p> : null}
                            {proxyError ? <p role="alert" className="account-setting-error">{proxyError}</p> : null}
                        </div>
                        {!proxyStatus && proxyError ? (
                            <Button loading={proxyLoading} onClick={() => void refreshProxy()}>重试</Button>
                        ) : (
                            <Segmented
                                className="account-proxy-control"
                                aria-label="网络代理"
                                value={proxyStatus?.mode ?? "direct"}
                                disabled={proxyLoading || proxySaving || !proxyStatus}
                                options={NETWORK_PROXY_OPTIONS}
                                onChange={(value) => void handleProxyModeChange(value as NetworkProxyMode)}
                            />
                        )}
                    </div>
                    <AccountWebSearchRow enabled={open && active === "general"} />
                    <div className="account-setting-row"><div><h3>提示词与反推指令</h3><p>自定义图片反推、视频反推默认指令及平台提示词模板</p></div><Button onClick={() => goTo("/settings?section=prompts")}>打开</Button></div>
                    <div className="account-setting-row"><div><h3>存储设置</h3><p>管理素材、缓存与本地存储位置</p></div><Button onClick={() => goTo("/settings?section=storage")}>打开</Button></div>
                    <div className="account-setting-row"><div><h3>版本与更新日志</h3><p>{installedVersion ? `当前版本 ${installedVersion}，查看版本记录与第三方许可` : "查看版本记录与第三方许可"}</p></div><AppChangelogButton appearance="button" version={installedVersion} label="查看" /></div>
                </> : null}
                {active === "models" ? <>
                    <div className="account-setting-row account-model-connection"><div><h3>BeefTV 官方渠道</h3><p role="status">{syncing ? "正在同步模型…" : catalogSyncFailed ? "模型同步失败" : connection?.state === "connected" ? "已连接，模型已同步到本地" : "登录后自动连接官方模型"}</p></div>
                        {catalogSyncFailed ? <Button loading={busy} onClick={() => void retryCatalog()}>重试同步</Button> : <Button onClick={() => goTo("/settings?section=channels")}>管理渠道</Button>}
                    </div>
                    <ModelDefaultGrid config={config} onChange={(key, value) => updateConfig(key, value)} onOpenChannels={() => goTo("/settings?section=channels")} />
                </> : null}
                {active === "plugins" ? <AccountBuiltinPlugins onManage={() => goTo("/plugins")} /> : null}
                {active === "diagnostics" ? <DiagnosticsPanel embedded /> : null}
            </section>
        </div>
    </AppModal>;
}
