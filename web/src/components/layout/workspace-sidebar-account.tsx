import { Popover } from "antd";
import { AlertTriangle, Check, ChevronsUpDown, LoaderCircle, Settings, UserRound, Users } from "lucide-react";
import { useState } from "react";

import { AccountSettingsModal } from "@/components/account-settings/account-settings-modal";
import { formatPersonalBalanceMeta, formatTeamBalanceMeta } from "@/components/account-settings/account-workspace-space-card";
import { useBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { WorkspaceSidebarTooltip } from "@/components/layout/workspace-sidebar-tooltip";
import { cn } from "@/lib/utils";
import {
    findActiveBeefTVTeam,
    hasBeefTVTeamSpaces,
    isBeefTVAuthenticated,
    teamSpaceInvalidReasonLabel,
} from "@/services/api/beeftv-connection";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";

export function WorkspaceSidebarAccount({ collapsed }: { collapsed: boolean }) {
    const [localOpen, setLocalOpen] = useState(false);
    const [popoverOpen, setPopoverOpen] = useState(false);
    const hostMounted = useSettingsModalStore((state) => state.hostMounted);
    const openSettings = useSettingsModalStore((state) => state.openSettings);
    const account = useBeefTVConnection();
    const { connection, loading, busy } = account;
    const connected = isBeefTVAuthenticated(connection);
    const pending = connection?.state === "pending" || connection?.state === "connecting";
    const hasTeams = connected && hasBeefTVTeamSpaces(connection);
    const activeTeamId = connection?.activeTeamId?.trim() || "";
    const activeTeam = findActiveBeefTVTeam(connection);
    const activeTeamName = connection?.activeTeamName || activeTeam?.name || activeTeamId;
    const activeInvalid = Boolean(connection?.activeTeamInvalidReason);
    const name = connection?.account?.display_name || connection?.account?.username || connection?.account?.email || "BeefTV 账户";
    const label = loading ? "正在读取账户" : connected ? name : pending ? "等待登录确认" : "登录 BeefTV";
    const spaceSummary = activeTeamId ? (activeInvalid ? "团队不可用" : activeTeamName) : "个人";
    const ariaLabel = connected
        ? hasTeams
            ? `BeefTV 账户：${name}（当前空间：${spaceSummary}）`
            : `BeefTV 账户：${name}`
        : label;

    const openAccountSettings = () => {
        setPopoverOpen(false);
        if (hostMounted) {
            openSettings("account");
            return;
        }
        setLocalOpen(true);
    };

    const handleSwitch = async (nextTeamId: string) => {
        if (busy) return;
        if (nextTeamId === activeTeamId) {
            setPopoverOpen(false);
            return;
        }
        const ok = await account.switchActiveSpace(nextTeamId);
        if (ok) {
            setPopoverOpen(false);
        }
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
            onClick={hasTeams ? undefined : openAccountSettings}
        >
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2">
                <span className="app-workspace-nav-icon" aria-hidden="true">
                    {pending ? (
                        <LoaderCircle className="size-4 motion-safe:animate-spin" strokeWidth={1.8} />
                    ) : activeInvalid ? (
                        <AlertTriangle className="size-4 text-amber-500" strokeWidth={1.9} />
                    ) : activeTeamId ? (
                        <Users className="size-4" strokeWidth={1.8} />
                    ) : (
                        <UserRound className="size-4" strokeWidth={1.8} />
                    )}
                </span>
                {!collapsed ? <span className="app-workspace-nav-title truncate">{label}</span> : null}
            </span>
            {!collapsed && hasTeams ? (
                <span className="flex shrink-0 items-center gap-1">
                    <span
                        className={cn(
                            "max-w-[72px] truncate rounded-full px-1.5 py-0.5 text-xs leading-tight",
                            activeInvalid
                                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                                : activeTeamId
                                  ? "bg-foreground/10 text-foreground"
                                  : "bg-foreground/6 text-muted-foreground",
                        )}
                    >
                        {spaceSummary}
                    </span>
                    <ChevronsUpDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                </span>
            ) : null}
        </button>
    );

    if (!hasTeams) {
        return (
            <>
                {collapsed ? <WorkspaceSidebarTooltip title={ariaLabel}>{button}</WorkspaceSidebarTooltip> : button}
                {!hostMounted ? <AccountSettingsModal open={localOpen} initialSection="account" onClose={() => setLocalOpen(false)} /> : null}
            </>
        );
    }

    const popoverContent = (
        <div className="w-[264px] p-1" role="menu" aria-label="切换工作空间与扣费池">
            <div className="px-2 pb-1.5 pt-1">
                <div className="text-xs font-medium text-foreground">工作空间与算力池</div>
                <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
                    切换后同步影响云空间默认页签与官方算力扣费池
                </div>
            </div>
            {activeInvalid ? (
                <div className="mx-1 mb-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1.5 text-xs leading-4 text-amber-600 dark:text-amber-400">
                    {teamSpaceInvalidReasonLabel(connection?.activeTeamInvalidReason)}，官方算力调用已暂停，可点下方切回个人空间。
                </div>
            ) : null}
            <div className="flex flex-col gap-0.5">
                <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeTeamId === ""}
                    disabled={busy}
                    onClick={() => void handleSwitch("")}
                    className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface-hover",
                        activeTeamId === "" && "bg-surface-hover",
                    )}
                >
                    <UserRound className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.8} />
                    <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-foreground">个人空间</span>
                        <span className="block truncate text-xs tabular-nums text-muted-foreground">
                            {formatPersonalBalanceMeta(connection?.balanceCny)}
                        </span>
                    </span>
                    {activeTeamId === "" ? <Check className="size-3.5 shrink-0 text-foreground" strokeWidth={2.2} /> : null}
                </button>
                {(connection?.teams || []).map((team) => {
                    const selected = activeTeamId === team.id;
                    const unavailable = team.status !== "active" || team.memberStatus !== "active";
                    return (
                        <button
                            key={team.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            disabled={busy || (unavailable && !selected)}
                            onClick={() => {
                                if (!unavailable) void handleSwitch(team.id);
                            }}
                            className={cn(
                                "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface-hover",
                                selected && "bg-surface-hover",
                                unavailable && "cursor-not-allowed text-muted-foreground",
                            )}
                        >
                            <Users className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.8} />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs font-medium text-foreground">{team.name || team.id}</span>
                                <span className="block truncate text-xs tabular-nums text-muted-foreground">
                                    {formatTeamBalanceMeta(team)}
                                </span>
                            </span>
                            {selected ? <Check className="size-3.5 shrink-0 text-foreground" strokeWidth={2.2} /> : null}
                        </button>
                    );
                })}
            </div>
            <div className="my-1.5 border-t border-border" />
            <button
                type="button"
                role="menuitem"
                onClick={openAccountSettings}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
            >
                <Settings className="size-3.5 shrink-0" strokeWidth={1.8} />
                <span>账号与余额设置</span>
            </button>
        </div>
    );

    return (
        <>
            <Popover
                open={popoverOpen}
                onOpenChange={setPopoverOpen}
                trigger="click"
                placement={collapsed ? "rightBottom" : "topLeft"}
                arrow={false}
                content={popoverContent}
            >
                {collapsed ? (
                    <span className="inline-flex w-full justify-center">
                        <WorkspaceSidebarTooltip title={popoverOpen ? null : ariaLabel}>{button}</WorkspaceSidebarTooltip>
                    </span>
                ) : button}
            </Popover>
            {!hostMounted ? <AccountSettingsModal open={localOpen} initialSection="account" onClose={() => setLocalOpen(false)} /> : null}
        </>
    );
}
