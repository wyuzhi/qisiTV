import { LoaderCircle, UserRound } from "lucide-react";
import { useState } from "react";

import { AccountSettingsModal } from "@/components/account-settings/account-settings-modal";
import { useBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { WorkspaceSidebarTooltip } from "@/components/layout/workspace-sidebar-tooltip";
import { cn } from "@/lib/utils";
import { isBeefTVAuthenticated } from "@/services/api/beeftv-connection";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";

export function WorkspaceSidebarAccount({ collapsed }: { collapsed: boolean }) {
    const [localOpen, setLocalOpen] = useState(false);
    const hostMounted = useSettingsModalStore((state) => state.hostMounted);
    const openSettings = useSettingsModalStore((state) => state.openSettings);
    const account = useBeefTVConnection();
    const { connection, loading } = account;
    const connected = isBeefTVAuthenticated(connection);
    const pending = connection?.state === "pending" || connection?.state === "connecting";
    const name = connection?.account?.display_name || connection?.account?.username || connection?.account?.email || "BeefTV 账户";
    const label = loading ? "正在读取账户" : connected ? name : pending ? "等待登录确认" : "登录 BeefTV";
    const ariaLabel = connected ? `BeefTV 账户：${name}` : label;

    const handleClick = () => {
        if (hostMounted) {
            openSettings("account");
            return;
        }
        setLocalOpen(true);
    };

    const button = (
        <button
            type="button"
            className={cn(
                "app-workspace-nav-link app-workspace-official-account group relative flex min-w-0 items-center justify-between gap-2 rounded-[var(--r-md)] text-[var(--fs-body)] text-foreground/62 hover:bg-surface-hover hover:text-foreground",
                collapsed && "is-collapsed",
            )}
            disabled={loading}
            aria-label={ariaLabel}
            title={collapsed ? undefined : ariaLabel}
            onClick={handleClick}
        >
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2">
                <span className="app-workspace-nav-icon" aria-hidden="true">
                    {pending ? <LoaderCircle className="size-4 motion-safe:animate-spin" strokeWidth={1.8} /> : <UserRound className="size-4" strokeWidth={1.8} />}
                </span>
                {!collapsed ? <span className="app-workspace-nav-title truncate">{label}</span> : null}
            </span>
        </button>
    );

    return (
        <>
            {collapsed ? <WorkspaceSidebarTooltip title={ariaLabel}>{button}</WorkspaceSidebarTooltip> : button}
            {!hostMounted ? <AccountSettingsModal open={localOpen} initialSection="account" onClose={() => setLocalOpen(false)} /> : null}
        </>
    );
}
