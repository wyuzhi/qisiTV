import { Popover } from "antd";
import { BookOpen, CircleHelp, Compass, Globe, QrCode, Stethoscope, Star } from "lucide-react";
import { useEffect, useState } from "react";
import Github from "@lobehub/icons/es/Github";

import { resolveEmbeddedAssetUrl } from "@/lib/embedded-runtime";
import { navigateToSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import { getDesktopAppBinding } from "@/services/desktop-runtime";
import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";

const X_ICON_PATH = "M18.901 2H22l-6.77 7.737L23.196 22h-6.238l-4.886-7.434L5.567 22H2.465l7.241-8.277L1.804 2h6.396l4.417 6.743L18.901 2Zm-1.087 18h1.716L7.266 3.895H5.425L17.814 20Z";

export function WorkspaceSidebarHelp({ collapsed }: { collapsed: boolean }) {
    const [open, setOpen] = useState(false);
    const [wechatVisible, setWechatVisible] = useState(false);

    useEffect(() => {
        if (!open) setWechatVisible(false);
    }, [open]);

    useEffect(() => {
        if (collapsed) {
            setOpen(false);
            setWechatVisible(false);
        }
    }, [collapsed]);

    const openExternal = (method: "OpenBeefTVDocs" | "OpenBeefTVGitHub" | "OpenBeefTVWebsite" | "OpenBeefTVX") => async (event: React.MouseEvent<HTMLAnchorElement>) => {
        setOpen(false);
        const handler = getDesktopAppBinding()?.[method];
        if (!handler) return;
        event.preventDefault();
        try {
            await handler();
        } catch {
            // 忽略桌面外链打开异常，避免未捕获 Promise 拒绝。
        }
    };

    const content = (
        <div className="app-workspace-help-menu" role="menu" aria-label="帮助与反馈">
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://beeftv.cn/help/videos/"
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                    setOpen(false);
                    if (!window.runtime?.BrowserOpenURL) return;
                    event.preventDefault();
                    window.runtime.BrowserOpenURL(event.currentTarget.href);
                }}
            >
                <Compass className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>新手教程</span>
            </a>
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://docs.beeftv.cn/"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal("OpenBeefTVDocs")}
            >
                <BookOpen className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>使用文档</span>
            </a>
            <button
                type="button"
                role="menuitem"
                className="app-workspace-help-item"
                onClick={() => {
                    setOpen(false);
                    navigateToSettings({ section: "diagnostics" });
                }}
            >
                <Stethoscope className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>问题诊断与导出日志</span>
            </button>

            <div className="app-workspace-help-divider" role="separator" />

            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://beeftv.cn/"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal("OpenBeefTVWebsite")}
            >
                <Globe className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>BeefTV 官网</span>
            </a>
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://github.com/glanderness/BeefTV"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal("OpenBeefTVGitHub")}
            >
                <Github aria-hidden="true" />
                <span>GitHub 仓库</span>
                <span className="app-workspace-help-badge">
                    <Star className="size-3" aria-hidden="true" />
                    Star
                </span>
            </a>
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://x.com/beefnoode"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal("OpenBeefTVX")}
            >
                <svg viewBox="0 0 24 24" fill="currentColor" className="size-4" aria-hidden="true">
                    <path d={X_ICON_PATH} />
                </svg>
                <span>官方 X 账号</span>
            </a>
            <button
                type="button"
                role="menuitem"
                className={cn("app-workspace-help-item", wechatVisible && "is-active")}
                aria-expanded={wechatVisible}
                onClick={() => setWechatVisible((current) => !current)}
            >
                <QrCode className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>微信联系与反馈群</span>
            </button>
            {wechatVisible ? (
                <div className="app-workspace-help-wechat-card">
                    <img src={resolveEmbeddedAssetUrl("/beeftv-wechat-qr.png")} width={168} height={168} alt="个人微信二维码" />
                    <span>微信扫码添加客服与反馈交流</span>
                </div>
            ) : null}
        </div>
    );

    return (
        <Popover
            trigger={["click"]}
            open={open}
            onOpenChange={setOpen}
            placement={collapsed ? "rightBottom" : "topRight"}
            arrow={false}
            rootClassName="app-workspace-help-popover"
            content={content}
        >
            <span className="app-workspace-help-trigger">
                <WorkspaceSidebarTooltip title={open ? undefined : "帮助与反馈"}>
                    <button
                        type="button"
                        className={cn("app-workspace-help-action", open && "is-open")}
                        aria-label="帮助与反馈"
                        aria-haspopup="menu"
                        aria-expanded={open}
                    >
                        <CircleHelp className="size-4" strokeWidth={1.8} aria-hidden="true" />
                    </button>
                </WorkspaceSidebarTooltip>
            </span>
        </Popover>
    );
}
