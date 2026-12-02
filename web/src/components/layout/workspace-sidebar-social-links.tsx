import { Popover } from "antd";
import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";
import { ArrowLeft, BookOpen, Globe, MessagesSquare, Star } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import Github from "@lobehub/icons/es/Github";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { cn } from "@/lib/utils";
import { resolveEmbeddedAssetUrl } from "@/lib/embedded-runtime";
import { getDesktopAppBinding } from "@/services/desktop-runtime";

const WECHAT_ICON_PATH = "M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z";
const X_ICON_PATH = "M18.901 2H22l-6.77 7.737L23.196 22h-6.238l-4.886-7.434L5.567 22H2.465l7.241-8.277L1.804 2h6.396l4.417 6.743L18.901 2Zm-1.087 18h1.716L7.266 3.895H5.425L17.814 20Z";

export function WorkspaceSidebarSocialLinks({ collapsed, onExpand }: { collapsed: boolean; onExpand: () => void }) {
    const navigate = useNavigate();
    const [expanded, setExpanded] = useState(false);
    const [wechatOpen, setWechatOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const backRef = useRef<HTMLButtonElement>(null);
    const wasExpanded = useRef(false);
    const reducedMotion = useReducedMotion();
    const active = expanded && !collapsed;
    const transition = { duration: reducedMotion ? 0 : aceternityMotion.duration.state, ease: aceternityMotion.easing.enter };

    useEffect(() => {
        if (collapsed) {
            wasExpanded.current = false;
            setExpanded(false);
            setWechatOpen(false);
            return;
        }
        if (!active) setWechatOpen(false);
        if (wasExpanded.current === active) return;
        wasExpanded.current = active;
        (active ? backRef : triggerRef).current?.focus({ preventScroll: true });
    }, [active, collapsed]);

    const close = () => setExpanded(false);
    const openDocs = async (event: React.MouseEvent<HTMLAnchorElement>) => {
        const openInBrowser = getDesktopAppBinding()?.OpenBeefTVDocs;
        if (!openInBrowser) return;
        event.preventDefault();
        await openInBrowser();
    };
    const openGitHub = async (event: React.MouseEvent<HTMLAnchorElement>) => {
        const openInBrowser = getDesktopAppBinding()?.OpenBeefTVGitHub;
        if (!openInBrowser) return;
        event.preventDefault();
        await openInBrowser();
    };
    const openWebsite = async (event: React.MouseEvent<HTMLAnchorElement>) => {
        const openInBrowser = getDesktopAppBinding()?.OpenBeefTVWebsite;
        if (!openInBrowser) return;
        event.preventDefault();
        await openInBrowser();
    };
    const openX = async (event: React.MouseEvent<HTMLAnchorElement>) => {
        const openInBrowser = getDesktopAppBinding()?.OpenBeefTVX;
        if (!openInBrowser) return;
        event.preventDefault();
        await openInBrowser();
    };

    const docsLink = (
        <a
            className={cn("app-workspace-nav-link group relative flex w-full items-center gap-2 rounded-[var(--r-md)] text-left", collapsed && "is-collapsed")}
            href="https://docs.beeftv.cn/"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="使用文档"
            title={collapsed ? undefined : "使用文档"}
            onClick={openDocs}
        >
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2.5">
                <span className="app-workspace-nav-icon" aria-hidden="true"><BookOpen className="size-4" strokeWidth={1.8} /></span>
                {!collapsed ? <span className="app-workspace-nav-title truncate">使用文档</span> : null}
            </span>
        </a>
    );

    return (
        <>
            <div className={cn("mb-0.5 grid min-w-0 items-center", collapsed && "justify-items-center")}>
                {collapsed ? <WorkspaceSidebarTooltip title="使用文档">{docsLink}</WorkspaceSidebarTooltip> : docsLink}
            </div>
            <div className="app-workspace-sidebar-contact-row" onKeyDown={(event) => {
            if (active && event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
            }
        }}>
            <motion.button
                ref={triggerRef}
                type="button"
                className={cn("app-workspace-nav-link group relative flex w-full items-center gap-2 rounded-[var(--r-md)] text-left", collapsed && "is-collapsed")}
                aria-label="联系我们"
                title="联系我们"
                aria-expanded={active}
                aria-hidden={active}
                inert={active}
                initial={false}
                animate={{ opacity: active ? 0 : 1, x: reducedMotion ? 0 : active ? -8 : 0 }}
                transition={transition}
                onClick={() => {
                    if (collapsed) onExpand();
                    setExpanded(true);
                }}
            >
                <span className="app-workspace-nav-main flex min-w-0 items-center gap-2.5">
                    <span className="app-workspace-nav-icon" aria-hidden="true"><MessagesSquare className="size-4" strokeWidth={1.8} /></span>
                    {!collapsed ? <span className="app-workspace-nav-title truncate">联系我们</span> : null}
                </span>
            </motion.button>
            <motion.div
                className="app-workspace-social-links"
                role="group"
                aria-label="联系方式"
                aria-hidden={!active}
                inert={!active}
                initial={false}
                animate={{ opacity: active ? 1 : 0, x: reducedMotion ? 0 : active ? 0 : 8 }}
                transition={transition}
            >
                <button ref={backRef} type="button" className="app-workspace-social-action" aria-label="收起联系方式" title="收起联系方式" onClick={close}>
                    <ArrowLeft aria-hidden="true" strokeWidth={1.8} />
                </button>
                <WorkspaceSidebarTooltip title="BeefTV 官网">
                    <a className="app-workspace-social-action" href="https://beeftv.cn/" target="_blank" rel="noopener noreferrer" aria-label="打开 BeefTV 官网" onClick={openWebsite}>
                        <Globe aria-hidden="true" />
                    </a>
                </WorkspaceSidebarTooltip>
                <WorkspaceSidebarTooltip title={<span className="app-workspace-github-hint">点点 star <Star aria-hidden="true" /></span>}>
                    <a className="app-workspace-social-action" href="https://github.com/glanderness/BeefTV" target="_blank" rel="noopener noreferrer" aria-label="打开 BeefTV GitHub 仓库" onClick={openGitHub}>
                        <Github aria-hidden="true" />
                    </a>
                </WorkspaceSidebarTooltip>
                <Popover
                    trigger={["hover", "focus"]}
                    open={active && wechatOpen}
                    onOpenChange={setWechatOpen}
                    placement="top"
                    arrow={false}
                    mouseEnterDelay={0}
                    mouseLeaveDelay={0}
                    rootClassName="app-workspace-wechat-popover"
                    content={
                        <div className="flex flex-col items-center gap-2">
                            <img src={resolveEmbeddedAssetUrl("/beeftv-wechat-qr.png")} width={180} height={180} alt="个人微信二维码" />
                            <button
                                type="button"
                                className="w-full cursor-pointer rounded-md border px-2.5 py-1.5 text-[12px] leading-[18px] font-medium transition-opacity hover:opacity-85"
                                style={{
                                    borderColor: "var(--user-border)",
                                    background: "var(--user-surface-muted)",
                                    color: "var(--user-ink)",
                                }}
                                onClick={() => {
                                    setWechatOpen(false);
                                    navigate("/settings?section=diagnostics");
                                }}
                            >
                                导出诊断包协助排查
                            </button>
                        </div>
                    }
                >
                    <button type="button" className="app-workspace-social-action" aria-label="查看微信二维码" onClick={() => setWechatOpen(true)}>
                        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={WECHAT_ICON_PATH} /></svg>
                    </button>
                </Popover>
                <WorkspaceSidebarTooltip title="官方X账号">
                    <a className="app-workspace-social-action" href="https://x.com/beefnoode" target="_blank" rel="noopener noreferrer" aria-label="打开官方X账号" onClick={openX}>
                        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={X_ICON_PATH} /></svg>
                    </a>
                </WorkspaceSidebarTooltip>
            </motion.div>
        </div>
        </>
    );
}
