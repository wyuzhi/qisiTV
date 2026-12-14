import { useEffect, useState } from "react";
import { App, Button, Input, InputNumber, Segmented, Select, Slider, Switch } from "antd";
import { Volume2 } from "lucide-react";

import { AppChangelogButton, APP_VERSION, formatAppVersionLabel } from "@/components/layout/app-changelog-modal";
import { requestDesktopUpdateRestart, requestDesktopUpdateSaveWarning } from "@/components/layout/desktop-update-ready-toast";
import { useDesktopUpdate } from "@/hooks/use-desktop-update";
import {
    desktopUpdateDetailLabel,
    desktopUpdateProgressPercent,
    formatDesktopVersionLabel,
    userFacingDesktopUpdateError,
} from "@/services/desktop-update";
import { useNetworkProxySetting } from "@/hooks/use-network-proxy-setting";
import {
    getTaskCompletionSoundEnabled,
    getTaskCompletionSoundPreset,
    getTaskCompletionSoundVolume,
    normalizeTaskCompletionSoundVolume,
    onTaskCompletionSoundChange,
    playTaskCompletionChime,
    TASK_COMPLETION_SOUND_PRESETS,
    type TaskCompletionSoundPreset,
} from "@/lib/task-completion-sound";
import { NETWORK_PROXY_OPTIONS, networkProxyDescription, networkProxySavedNotice, type NetworkProxyMode } from "@/services/api/network-proxy";
import {
    clampTaskWorkerConcurrency,
    MAX_TASK_WORKER_CONCURRENCY,
    MIN_TASK_WORKER_CONCURRENCY,
    normalizeCloseWindowBehavior,
    normalizeTaskWorkerConcurrency,
    type CloseWindowBehavior,
    type VideoDefaultAudioPreference,
} from "@/services/api/workspace-settings";
import { useThemeStore, type ThemePreference } from "@/stores/use-theme-store";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import { AccountWebSearchRow } from "./account-web-search-row";
import { CloudSyncConcurrencyRow } from "./cloud-sync-concurrency-row";
import "./account-settings.css";

export function GeneralSettingsPane({ active = true }: { active?: boolean }) {
    const { message } = App.useApp();
    const [soundEnabled, setSoundEnabled] = useState<boolean>(() => getTaskCompletionSoundEnabled());
    const [soundPreset, setSoundPreset] = useState<TaskCompletionSoundPreset>(() => getTaskCompletionSoundPreset());
    const [soundVolume, setSoundVolume] = useState<number>(() => getTaskCompletionSoundVolume());
    const theme = useThemeStore((state) => state.preference);
    const videoDefaultAudio = useWorkspaceSettingsStore((state) => state.preferences.videoDefaultAudio);
    const savedTaskWorkerConcurrency = useWorkspaceSettingsStore((state) =>
        normalizeTaskWorkerConcurrency(state.preferences.taskWorkerConcurrency),
    );
    const [taskWorkerConcurrencyDraft, setTaskWorkerConcurrencyDraft] = useState<number | null>(savedTaskWorkerConcurrency);
    const savedWhisperUrl = useWorkspaceSettingsStore((state) => state.preferences.localWhisperBaseUrl || "");
    const autoDownloadUpdates = useWorkspaceSettingsStore((state) => state.preferences.autoDownloadUpdates !== false);
    const closeWindowBehavior = useWorkspaceSettingsStore((state) =>
        normalizeCloseWindowBehavior(state.preferences.closeWindowBehavior),
    );
    const platformKind = (() => {
        if (typeof navigator === "undefined") return "other";
        const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
        if (/mac/i.test(ua)) return "mac";
        if (/win/i.test(ua)) return "windows";
        return "linux";
    })();
    const [whisperUrlDraft, setWhisperUrlDraft] = useState(savedWhisperUrl);
    const [whisperSaving, setWhisperSaving] = useState(false);
    const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(savedWhisperUrl));
    const settingsRevision = useWorkspaceSettingsStore((state) => state.revision);
    const updateWorkspaceSettings = useWorkspaceSettingsStore((state) => state.updateSettings);

    useEffect(() => {
        setTaskWorkerConcurrencyDraft(savedTaskWorkerConcurrency);
    }, [savedTaskWorkerConcurrency]);

    useEffect(() => {
        setWhisperUrlDraft(savedWhisperUrl);
        if (savedWhisperUrl) setAdvancedOpen(true);
    }, [savedWhisperUrl]);

    const commitTaskWorkerConcurrency = async (nextValue: number) => {
        const next = clampTaskWorkerConcurrency(nextValue);
        setTaskWorkerConcurrencyDraft(next);
        const current = normalizeTaskWorkerConcurrency(
            useWorkspaceSettingsStore.getState().preferences.taskWorkerConcurrency,
        );
        if (next === current) return;
        const saved = await updateWorkspaceSettings({ taskWorkerConcurrency: next });
        if (!saved) {
            const fallback = normalizeTaskWorkerConcurrency(
                useWorkspaceSettingsStore.getState().preferences.taskWorkerConcurrency,
            );
            setTaskWorkerConcurrencyDraft(fallback);
            message.error("同时生成任务数保存失败，请重试");
        }
    };

    const saveLocalWhisperUrl = async (nextRaw: string) => {
        if (whisperSaving) return;
        const trimmed = nextRaw.trim();
        setWhisperSaving(true);
        try {
            const saved = await updateWorkspaceSettings({ localWhisperBaseUrl: trimmed });
            if (!saved) {
                setWhisperUrlDraft(savedWhisperUrl);
                message.error("本地 Whisper 地址无效或保存失败（仅支持本机或局域网 http/https，如 http://127.0.0.1:8178）");
                return;
            }
            message.success(trimmed ? "本地 Whisper 字幕服务地址已保存" : "已清除本地 Whisper 地址");
        } finally {
            setWhisperSaving(false);
        }
    };
    const updater = useDesktopUpdate();
    const {
        state: updateState,
        runtime: updateRuntime,
        persistBusy: updatePersistBusy,
        actionBusy: updateActionBusy,
        backgroundDownload,
        backgroundDownloadError,
    } = updater;
    const installedVersion = formatAppVersionLabel(updateState.currentVersion || APP_VERSION);
    const latestVersion = formatDesktopVersionLabel(updateState.latestVersion);
    const updateEnabled = updateRuntime === "desktop" && updateState.status !== "disabled";
    const updateBusy = updatePersistBusy || updateActionBusy || updateState.status === "checking" || updateState.status === "downloading" || updateState.status === "installing";
    const updatePercent = desktopUpdateProgressPercent(updateState);
    const updateStatusSummary = (() => {
        if (!updateEnabled) {
            return installedVersion ? `当前版本 ${installedVersion}，查看版本记录与第三方许可` : "查看版本记录与第三方许可";
        }
        if (updatePersistBusy) return `当前版本 ${installedVersion} · 正在保存工作区，完成后自动安装`;
        switch (updateState.status) {
            case "checking":
                return `当前版本 ${installedVersion} · 正在检查新版本…`;
            case "downloading": {
                const detail = desktopUpdateDetailLabel(updateState);
                const pct = updatePercent !== null ? `（${updatePercent}%）` : "";
                const prefix = backgroundDownload ? "正在后台下载" : "正在下载";
                return `当前版本 ${installedVersion} · ${prefix} ${latestVersion || "新版本"}${pct}${detail ? ` · ${detail}` : ""}`;
            }
            case "ready":
                return `当前版本 ${installedVersion} · 新版本 ${latestVersion} 已下载就绪，重启即可完成更新`;
            case "available":
                return backgroundDownloadError
                    ? `当前版本 ${installedVersion} · 发现新版本 ${latestVersion}（后台下载暂未完成：${backgroundDownloadError}）`
                    : `当前版本 ${installedVersion} · 发现新版本 ${latestVersion}`;
            case "installing":
                return `当前版本 ${installedVersion} · 正在准备更新，请保持应用开启`;
            case "error":
                return `当前版本 ${installedVersion} · ${userFacingDesktopUpdateError(updateState.error)}`;
            case "idle":
                if (latestVersion && latestVersion === installedVersion) {
                    return `当前版本 ${installedVersion} · 已是最新版本`;
                }
                return installedVersion ? `当前版本 ${installedVersion}，查看版本记录与第三方许可` : "查看版本记录与第三方许可";
            default:
                return installedVersion ? `当前版本 ${installedVersion}，查看版本记录与第三方许可` : "查看版本记录与第三方许可";
        }
    })();

    const handleDesktopUpdateAction = () => {
        if (!updateEnabled || updateBusy) return;
        if (updateState.status === "ready") {
            requestDesktopUpdateRestart(updater.install);
            return;
        }
        if (updateState.status === "available") {
            void updater.download();
            return;
        }
        if (updateState.status === "error") {
            if (updater.canForceInstall && requestDesktopUpdateSaveWarning()) {
                return;
            }
            void updater.retry();
            return;
        }
        void updater.check();
    };

    const updateActionText = updatePersistBusy
        ? "正在保存"
        : updateState.status === "ready"
            ? "重启并更新"
            : updateState.status === "available"
                ? "下载更新"
                : updateState.status === "downloading"
                    ? "正在下载"
                    : updateState.status === "checking"
                        ? "检查中"
                        : updateState.status === "installing"
                            ? "正在安装"
                            : updateState.status === "error"
                                ? "重试更新"
                                : "检查更新";
    const {
        status: proxyStatus,
        loading: proxyLoading,
        saving: proxySaving,
        error: proxyError,
        refresh: refreshProxy,
        saveMode: saveProxyMode,
    } = useNetworkProxySetting(active);

    useEffect(() => onTaskCompletionSoundChange(() => {
        setSoundEnabled(getTaskCompletionSoundEnabled());
        setSoundPreset(getTaskCompletionSoundPreset());
        setSoundVolume(getTaskCompletionSoundVolume());
    }), []);
    useEffect(() => {
        if (active && settingsRevision > 0) {
            void refreshProxy();
        }
    }, [active, settingsRevision, refreshProxy]);

    const handleProxyModeChange = async (mode: NetworkProxyMode) => {
        if (proxyStatus?.mode === mode || proxySaving) return;
        const next = await saveProxyMode(mode);
        if (next) {
            message.success(networkProxySavedNotice(mode, next.assistantRestartPending));
        }
    };

    return (
        <div className="account-settings-rows">
            <div className="account-setting-row">
                <div>
                    <h3>外观</h3>
                    <p>切换浅色、深色或自动跟随系统主题</p>
                </div>
                <Segmented
                    className="account-appearance-control"
                    aria-label="外观模式"
                    value={theme}
                    options={[
                        { label: "浅色", value: "light" },
                        { label: "深色", value: "dark" },
                        { label: "跟随系统", value: "system" },
                    ]}
                    onChange={(value) => {
                        void updateWorkspaceSettings({ theme: value as ThemePreference }).then((saved) => {
                            if (!saved) message.error("外观设置保存失败，请重试");
                        });
                    }}
                />
            </div>
            <div className="account-setting-row">
                <div>
                    <h3>任务完成提示音</h3>
                    <p>画布生成或创作助手完成后播放提示音，可选样式并调节本地音量</p>
                </div>
                <div className="account-sound-stack">
                    <div className="account-sound-controls">
                        <Select
                            className="account-sound-select"
                            aria-label="提示音样式"
                            value={soundPreset}
                            options={TASK_COMPLETION_SOUND_PRESETS.map((item) => ({
                                value: item.value,
                                label: item.label,
                                title: item.description,
                            }))}
                            onChange={(value) => {
                                const next = value as TaskCompletionSoundPreset;
                                setSoundPreset(next);
                                playTaskCompletionChime({ force: true, preset: next, volume: soundVolume });
                                void updateWorkspaceSettings({ taskCompletionSoundPreset: next }).then((saved) => {
                                    if (!saved) {
                                        setSoundPreset(getTaskCompletionSoundPreset());
                                        message.error("提示音样式保存失败，请重试");
                                    }
                                });
                            }}
                        />
                        <Button
                            aria-label="试听提示音"
                            disabled={soundVolume === 0}
                            title={soundVolume === 0 ? "当前音量为 0%（静音），调高音量后可试听" : undefined}
                            icon={<Volume2 size={14} strokeWidth={1.8} aria-hidden="true" />}
                            onClick={() => playTaskCompletionChime({ force: true, preset: soundPreset, volume: soundVolume })}
                        >
                            试听
                        </Button>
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
                                    if (checked) {
                                        playTaskCompletionChime({
                                            force: true,
                                            preset: saved.preferences.taskCompletionSoundPreset ?? getTaskCompletionSoundPreset(),
                                            volume: saved.preferences.taskCompletionSoundVolume ?? getTaskCompletionSoundVolume(),
                                        });
                                    }
                                });
                            }}
                        />
                    </div>
                    <div className="account-sound-volume-row">
                        <span className="account-sound-volume-label">音量</span>
                        <Slider
                            className="account-sound-volume-slider"
                            min={0}
                            max={100}
                            step={5}
                            value={soundVolume}
                            ariaLabelForHandle="提示音音量"
                            ariaValueTextFormatterForHandle={(value) => (value === 0 ? "静音" : `${value ?? 0}%`)}
                            tooltip={{ formatter: (value) => (value === 0 ? "静音" : `${value ?? 0}%`) }}
                            onChange={(value) => {
                                setSoundVolume(normalizeTaskCompletionSoundVolume(value));
                            }}
                            onChangeComplete={(value) => {
                                const next = normalizeTaskCompletionSoundVolume(value);
                                setSoundVolume(next);
                                if (next > 0) {
                                    playTaskCompletionChime({ force: true, preset: soundPreset, volume: next });
                                }
                                void updateWorkspaceSettings({ taskCompletionSoundVolume: next }).then((saved) => {
                                    if (!saved) {
                                        setSoundVolume(getTaskCompletionSoundVolume());
                                        message.error("提示音音量保存失败，请重试");
                                    }
                                });
                            }}
                        />
                        <span className="account-sound-volume-value">{soundVolume}%</span>
                    </div>
                </div>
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
                    <h3>同时生成任务数</h3>
                    <p>控制本机同时运行的生成任务上限，修改后立即生效；实际仍受渠道并发限制</p>
                </div>
                <div className="account-concurrency-controls">
                    <Slider
                        className="account-concurrency-slider"
                        min={MIN_TASK_WORKER_CONCURRENCY}
                        max={MAX_TASK_WORKER_CONCURRENCY}
                        step={1}
                        value={taskWorkerConcurrencyDraft ?? savedTaskWorkerConcurrency}
                        ariaLabelForHandle="同时生成任务数滑块"
                        ariaValueTextFormatterForHandle={(value) => `${value ?? savedTaskWorkerConcurrency} 个`}
                        tooltip={{ formatter: (value) => `${value ?? savedTaskWorkerConcurrency} 个` }}
                        onChange={(value) => {
                            setTaskWorkerConcurrencyDraft(clampTaskWorkerConcurrency(value));
                        }}
                        onChangeComplete={(value) => {
                            void commitTaskWorkerConcurrency(value);
                        }}
                    />
                    <InputNumber
                        className="account-concurrency-input"
                        aria-label="同时生成任务数"
                        size="small"
                        min={MIN_TASK_WORKER_CONCURRENCY}
                        max={MAX_TASK_WORKER_CONCURRENCY}
                        precision={0}
                        changeOnWheel={false}
                        value={taskWorkerConcurrencyDraft}
                        onChange={(value) => {
                            if (value === null) {
                                setTaskWorkerConcurrencyDraft(null);
                                return;
                            }
                            if (typeof value === "number" && Number.isFinite(value)) {
                                setTaskWorkerConcurrencyDraft(value);
                            }
                        }}
                        onStep={(value) => {
                            if (typeof value === "number" && Number.isFinite(value)) {
                                void commitTaskWorkerConcurrency(value);
                            }
                        }}
                        onBlur={(event) => {
                            const raw = event.target instanceof HTMLInputElement ? event.target.value.trim() : "";
                            if (raw !== "") {
                                const parsed = Number(raw);
                                if (Number.isFinite(parsed)) {
                                    void commitTaskWorkerConcurrency(parsed);
                                    return;
                                }
                            }
                            if (taskWorkerConcurrencyDraft === null) {
                                setTaskWorkerConcurrencyDraft(savedTaskWorkerConcurrency);
                                return;
                            }
                            void commitTaskWorkerConcurrency(taskWorkerConcurrencyDraft);
                        }}
                        onPressEnter={(event) => {
                            const raw = event.target instanceof HTMLInputElement ? event.target.value.trim() : "";
                            if (raw !== "") {
                                const parsed = Number(raw);
                                if (Number.isFinite(parsed)) {
                                    void commitTaskWorkerConcurrency(parsed);
                                    return;
                                }
                            }
                            if (taskWorkerConcurrencyDraft !== null) {
                                void commitTaskWorkerConcurrency(taskWorkerConcurrencyDraft);
                            }
                        }}
                    />
                    <span className="account-concurrency-unit">个</span>
                </div>
            </div>
            <CloudSyncConcurrencyRow />
            <div className="account-setting-row">
                <div>
                    <h3>网络代理</h3>
                    <p>{networkProxyDescription(proxyStatus, proxyLoading, Boolean(proxyError))}</p>
                    {proxyStatus?.assistantRestartPending ? (
                        <p role="status">助手当前正忙或正在重启，空闲后将自动应用新设置。</p>
                    ) : null}
                    {proxyError ? (
                        <p role="alert" className="account-setting-error">{proxyError}</p>
                    ) : null}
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
            <AccountWebSearchRow enabled={active} />
            <div className="account-setting-row">
                <div>
                    <h3>关闭主窗口时</h3>
                    <p>
                        {platformKind === "mac"
                            ? "仅桌面端生效：默认隐藏到后台继续运行任务，点程序坞图标可重新打开；⌘Q 始终退出"
                            : platformKind === "windows"
                                ? "仅桌面端生效：默认最小化到系统托盘继续运行任务，点托盘图标可重新打开或退出"
                                : "仅桌面端生效：默认最小化窗口在后台继续运行任务，也可改为直接退出"}
                    </p>
                </div>
                <Segmented
                    className="account-appearance-control"
                    aria-label="关闭主窗口时"
                    value={closeWindowBehavior}
                    options={[
                        {
                            label: platformKind === "mac" ? "保留后台运行" : platformKind === "windows" ? "最小化到托盘" : "最小化窗口",
                            value: "tray",
                        },
                        { label: "直接退出", value: "quit" },
                    ]}
                    onChange={(value) => {
                        void updateWorkspaceSettings({ closeWindowBehavior: value as CloseWindowBehavior }).then((saved) => {
                            if (!saved) message.error("关闭窗口行为保存失败，请重试");
                        });
                    }}
                />
            </div>
            <div className="account-setting-row">
                <div>
                    <h3>自动下载更新</h3>
                    <p>发现新版本时在后台静默下载，下载校验完成后提示重启更新</p>
                </div>
                <Switch
                    checked={autoDownloadUpdates}
                    aria-label="自动下载更新"
                    onChange={(checked) => {
                        void updateWorkspaceSettings({ autoDownloadUpdates: checked }).then((saved) => {
                            if (!saved) {
                                message.error("自动下载更新设置保存失败，请重试");
                            }
                        });
                    }}
                />
            </div>
            <div className="account-setting-row">
                <div>
                    <h3>版本与更新日志</h3>
                    <p>{updateStatusSummary}</p>
                </div>
                <div className="account-setting-row-actions">
                    {updateEnabled ? (
                        <Button
                            type={updateState.status === "ready" ? "primary" : "default"}
                            loading={updateBusy}
                            onClick={handleDesktopUpdateAction}
                        >
                            {updateActionText}
                        </Button>
                    ) : null}
                    <AppChangelogButton appearance="button" version={installedVersion} label="更新日志" />
                </div>
            </div>
            <details
                className="account-advanced-details"
                open={advancedOpen}
                onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            >
                <summary>高级选项 · 本地离线字幕服务</summary>
                <div className="account-advanced-details-body">
                    <div className="account-setting-row">
                        <div className="min-w-0 flex-1">
                            <h3>本地 Whisper 字幕服务</h3>
                            <p>填写本机或局域网 whisper.cpp 地址（如 http://127.0.0.1:8178）即可免费离线识别字幕；留空时默认使用云端转写模型</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                            <Input
                                size="small"
                                aria-label="本地 Whisper 服务地址"
                                placeholder="http://127.0.0.1:8178"
                                className="w-52"
                                value={whisperUrlDraft}
                                disabled={whisperSaving}
                                onChange={(event) => setWhisperUrlDraft(event.target.value)}
                                onPressEnter={() => void saveLocalWhisperUrl(whisperUrlDraft)}
                            />
                            <Button
                                size="small"
                                type="primary"
                                loading={whisperSaving}
                                disabled={whisperUrlDraft.trim() === savedWhisperUrl.trim()}
                                onClick={() => void saveLocalWhisperUrl(whisperUrlDraft)}
                            >
                                保存
                            </Button>
                            {savedWhisperUrl ? (
                                <Button
                                    size="small"
                                    disabled={whisperSaving}
                                    onClick={() => {
                                        setWhisperUrlDraft("");
                                        void saveLocalWhisperUrl("");
                                    }}
                                >
                                    清除
                                </Button>
                            ) : null}
                        </div>
                    </div>
                </div>
            </details>
        </div>
    );
}
