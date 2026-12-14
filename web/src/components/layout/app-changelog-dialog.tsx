import { Button } from "antd";
import { motion, useReducedMotion } from "motion/react";
import { ArrowRight, ChevronDown } from "lucide-react";
import { useState } from "react";

import { appChangelogZh, type AppChangelogAction, type AppChangelogHighlight } from "@/components/layout/app-changelog.zh";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { resolveEmbeddedAssetUrl } from "@/lib/embedded-runtime";
import { navigateToSettings, navigateWorkspacePath } from "@/lib/settings-navigation";
import { compareAppVersions, normalizeAppVersion, type ChangelogModalMode, type PendingReleasePreview } from "@/stores/use-changelog-modal-store";
import { useThemeStore } from "@/stores/use-theme-store";
import "./app-changelog-dialog.css";

export type AppChangelogDialogProps = {
    open: boolean;
    onClose: () => void;
    mode?: ChangelogModalMode;
    pendingRelease?: PendingReleasePreview | null;
    onRestartUpdate?: () => void;
    restartBusy?: boolean;
};

function parsePlainReleaseNotes(raw: string): string[] {
    return raw
        .split(/\r?\n+/)
        .map((line) => line
            .replace(/^\s*#{1,6}\s+/, "")
            .replace(/^\s*[-*•]\s*/, "")
            .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
            .replace(/(\*\*|__)(.*?)\1/g, "$2")
            .replace(/`([^`]+)`/g, "$1")
            .trim())
        .filter(Boolean);
}

export function AppChangelogDialog({
    open,
    onClose,
    mode = "changelog",
    pendingRelease = null,
    onRestartUpdate,
    restartBusy = false,
}: AppChangelogDialogProps) {
    const reducedMotion = useReducedMotion();
    const [showLicenses, setShowLicenses] = useState(false);
    const theme = useThemeStore((state) => state.theme);
    const version = normalizeAppVersion(typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "");
    const publishedNotes = appChangelogZh.filter((entry) => !version || compareAppVersions(entry.version, version) <= 0);
    const notes = publishedNotes[0] && normalizeAppVersion(publishedNotes[0].version) === version
        ? publishedNotes
        : [{ version: version || "v0.0.0", changes: ["当前版本的更新内容将在发布后提供。"] }, ...publishedNotes];

    const latestEntry = notes[0];
    const isPendingUpdate = mode === "pending-update" && Boolean(pendingRelease?.version);
    const pendingVersion = pendingRelease?.version ? normalizeAppVersion(pendingRelease.version) : "";
    const pendingKnownEntry = pendingVersion
        ? appChangelogZh.find((entry) => normalizeAppVersion(entry.version) === pendingVersion)
        : undefined;
    const pendingLines = pendingRelease?.notes ? parsePlainReleaseNotes(pendingRelease.notes) : [];

    const highlights: AppChangelogHighlight[] = isPendingUpdate
        ? (pendingKnownEntry?.highlights ?? [])
        : (latestEntry?.highlights ?? []);
    const hasHighlights = highlights.length > 0;
    const isWhatsNew = mode === "whats-new" && hasHighlights;

    const handleClose = () => {
        setShowLicenses(false);
        onClose();
    };

    const runAction = (action: AppChangelogAction) => {
        handleClose();
        if (action.type === "settings") {
            navigateToSettings({ section: action.section });
            return;
        }
        if (action.type === "navigate") {
            navigateWorkspacePath(action.to);
            return;
        }
        if (window.runtime?.BrowserOpenURL) {
            window.runtime.BrowserOpenURL(action.url);
            return;
        }
        window.open(action.url, "_blank", "noopener,noreferrer");
    };

    const headingTitle = showLicenses
        ? "第三方许可与源码"
        : isPendingUpdate
            ? "新版本已就绪"
            : isWhatsNew
                ? "新版功能速览"
                : "更新日志";

    const headingVersion = showLicenses
        ? version
        : isPendingUpdate
            ? pendingVersion
            : version;

    const footerNode = (
        <div className="app-changelog-footer">
            <button
                type="button"
                className="text-sm text-primary underline-offset-4 hover:underline focus-visible:underline"
                onClick={() => setShowLicenses(!showLicenses)}
            >
                {showLicenses ? "返回更新内容" : "第三方许可与源码"}
            </button>
            <div className="app-changelog-footer-actions">
                {isPendingUpdate && !showLicenses ? (
                    <>
                        <Button onClick={handleClose}>稍后更新</Button>
                        {onRestartUpdate ? (
                            <Button
                                type="primary"
                                loading={restartBusy}
                                onClick={() => {
                                    handleClose();
                                    onRestartUpdate();
                                }}
                            >
                                立即重启更新
                            </Button>
                        ) : null}
                    </>
                ) : (
                    <Button type="primary" onClick={handleClose}>
                        {isWhatsNew ? "开始使用" : "知道了"}
                    </Button>
                )}
            </div>
        </div>
    );

    return (
        <AppModal
            rootClassName="app-spatial-modal app-changelog-modal"
            title={
                <div>
                    <div className="app-changelog-heading">
                        <span>{headingTitle}</span>
                        {headingVersion ? <span className="app-changelog-heading-version">{headingVersion}</span> : null}
                    </div>
                    {!showLicenses && isWhatsNew ? (
                        <p className="app-changelog-subtitle">点击右侧入口可直接前往体验对应功能</p>
                    ) : null}
                </div>
            }
            open={open}
            width={660}
            footer={footerNode}
            centered
            onCancel={handleClose}
            modalRender={(node) => (
                <motion.div
                    initial={reducedMotion ? false : { opacity: 0, y: 14, scale: 0.975 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ duration: aceternityMotion.duration.panel, ease: aceternityMotion.easing.enter }}
                >
                    {node}
                </motion.div>
            )}
        >
            {showLicenses ? (
                <iframe
                    title="第三方许可与源码"
                    src={resolveEmbeddedAssetUrl("/licenses/index.html")}
                    className="block h-[min(60vh,560px)] w-full border-0"
                    style={{ colorScheme: theme }}
                />
            ) : (
                <div className="app-changelog-scroll thin-scrollbar">
                    {isPendingUpdate ? (
                        <div className="app-changelog-pending-box">
                            <p className="app-changelog-pending-note">
                                更新包已在后台下载并完成校验。点击「立即重启更新」会自动保存当前工作并打开新版本。
                            </p>
                            {hasHighlights ? (
                                <div className="app-changelog-highlights">
                                    {highlights.map((item) => (
                                        <div className="app-changelog-highlight-row" key={item.title}>
                                            <div className="app-changelog-highlight-main">
                                                <div className="app-changelog-highlight-head">
                                                    <h3 className="app-changelog-highlight-title">{item.title}</h3>
                                                    {item.badge ? <span className="app-changelog-highlight-badge">{item.badge}</span> : null}
                                                </div>
                                                <p className="app-changelog-highlight-summary">{item.summary}</p>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : pendingLines.length > 0 ? (
                                <ul className="app-changelog-list">
                                    {pendingLines.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}
                                </ul>
                            ) : (
                                <ul className="app-changelog-list">
                                    <li>包含最新功能优化与稳定性修复，重启后即可查看完整更新说明。</li>
                                </ul>
                            )}
                        </div>
                    ) : (
                        <>
                            {hasHighlights ? (
                                <div className="app-changelog-highlights" aria-label="本次更新亮点">
                                    {highlights.map((item) => (
                                        <div className="app-changelog-highlight-row" key={item.title}>
                                            <div className="app-changelog-highlight-main">
                                                <div className="app-changelog-highlight-head">
                                                    <h3 className="app-changelog-highlight-title">{item.title}</h3>
                                                    {item.badge ? <span className="app-changelog-highlight-badge">{item.badge}</span> : null}
                                                </div>
                                                <p className="app-changelog-highlight-summary">{item.summary}</p>
                                            </div>
                                            {item.action ? (
                                                <button
                                                    type="button"
                                                    className="app-changelog-highlight-action"
                                                    onClick={() => runAction(item.action!)}
                                                >
                                                    <span>{item.action.label}</span>
                                                    <ArrowRight className="size-3.5" strokeWidth={1.9} aria-hidden="true" />
                                                </button>
                                            ) : null}
                                        </div>
                                    ))}
                                </div>
                            ) : null}

                            {notes.map((entry, index) => (
                                <details
                                    className="app-changelog-release"
                                    key={entry.version}
                                    open={index === 0 && !isWhatsNew ? true : undefined}
                                >
                                    <summary className="app-changelog-release-summary">
                                        <span>{index === 0 ? (hasHighlights ? "本次完整更新记录" : "本次更新") : entry.version}</span>
                                        <ChevronDown className="app-changelog-chevron" aria-hidden="true" />
                                    </summary>
                                    <ul className="app-changelog-list">
                                        {entry.changes.map((change, changeIndex) => <li key={`${changeIndex}-${change}`}>{change}</li>)}
                                    </ul>
                                </details>
                            ))}
                        </>
                    )}
                </div>
            )}
        </AppModal>
    );
}
