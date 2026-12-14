import { Button } from "antd";
import { AlertTriangle, Check, UserRound, Users } from "lucide-react";

import {
    hasBeefTVTeamSpaces,
    teamSpaceInvalidReasonLabel,
    type BeefTVConnectionSummary,
    type BeefTVTeamSpaceSummary,
} from "@/services/api/beeftv-connection";

function roleLabel(role: string): string {
    switch (role) {
        case "owner":
            return "所有者";
        case "admin":
            return "管理员";
        default:
            return "成员";
    }
}

export function formatTeamBalanceMeta(team: BeefTVTeamSpaceSummary): string {
    if (team.status !== "active") {
        return "团队空间已停用";
    }
    if (team.memberStatus !== "active") {
        return team.memberStatus === "frozen" ? "成员权限已冻结" : "已不在团队成员中";
    }
    const isManager = team.role === "owner" || team.role === "admin";
    const parts: string[] = [];
    if (isManager && team.balanceCny) {
        parts.push(`团队池 ¥${team.balanceCny}`);
    } else if (team.hasLimit && team.remainingLimitCny) {
        const mode = team.limitMode === "monthly" ? "本月剩余限额" : "剩余消费限额";
        parts.push(`${mode} ¥${team.remainingLimitCny}`);
    } else {
        parts.push(team.poolHasBalance ? "不限额 · 团队池有余" : "团队池余额不足");
    }
    if (team.monthUsedCny && team.monthUsedCny !== "0.00") {
        parts.push(`本月已用 ¥${team.monthUsedCny}`);
    }
    return parts.join(" · ");
}

export function formatPersonalBalanceMeta(balanceCny?: string): string {
    if (balanceCny && /^-?\d+(?:\.\d{2})?$/.test(balanceCny)) {
        return `个人余额 ¥${balanceCny}`;
    }
    return "消耗个人算力余额";
}

export function AccountWorkspaceSpaceCard({
    connection,
    busy,
    onSwitchSpace,
}: {
    connection: BeefTVConnectionSummary | null;
    busy: boolean;
    onSwitchSpace: (teamId: string) => Promise<boolean>;
}) {
    if (!hasBeefTVTeamSpaces(connection)) {
        return null;
    }
    const activeTeamId = connection?.activeTeamId?.trim() || "";
    const invalidReason = connection?.activeTeamInvalidReason?.trim() || "";
    const teams = connection?.teams || [];

    return (
        <section className="account-space-switcher" aria-labelledby="account-space-switcher-title">
            <div className="account-space-switcher-head">
                <h3 id="account-space-switcher-title">当前工作空间与扣费池</h3>
                <p>云同步默认空间与官方算力扣费池联动；团队池余额不足或触达限额时不会自动转扣个人余额。</p>
            </div>
            {invalidReason ? (
                <div className="account-space-invalid-banner" role="alert">
                    <div className="account-space-invalid-text">
                        <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                        <span>
                            当前所选团队「{connection?.activeTeamName || activeTeamId}」暂不可用（{teamSpaceInvalidReasonLabel(invalidReason)}），官方算力调用已暂停。
                        </span>
                    </div>
                    <Button size="small" type="primary" loading={busy} onClick={() => void onSwitchSpace("")}>
                        切回个人空间
                    </Button>
                </div>
            ) : null}
            <div className="account-space-list" role="radiogroup" aria-label="选择工作空间与算力扣费池">
                <button
                    type="button"
                    role="radio"
                    aria-checked={activeTeamId === ""}
                    className={`account-space-option${activeTeamId === "" ? " is-active" : ""}`}
                    disabled={busy}
                    onClick={() => {
                        if (activeTeamId !== "") void onSwitchSpace("");
                    }}
                >
                    <span className="account-space-option-icon" aria-hidden="true">
                        <UserRound className="size-4" strokeWidth={1.8} />
                    </span>
                    <span className="account-space-option-body">
                        <span className="account-space-option-title">
                            <strong>个人空间</strong>
                            <span className="account-space-badge">个人</span>
                        </span>
                        <span className="account-space-option-meta">
                            {formatPersonalBalanceMeta(connection?.balanceCny)} · 个人云同步
                        </span>
                    </span>
                    <span className="account-space-option-check" aria-hidden="true">
                        {activeTeamId === "" ? <Check className="size-4" strokeWidth={2.2} /> : null}
                    </span>
                </button>
                {teams.map((team) => {
                    const isSelected = activeTeamId === team.id;
                    const unavailable = team.status !== "active" || team.memberStatus !== "active";
                    return (
                        <button
                            key={team.id}
                            type="button"
                            role="radio"
                            aria-checked={isSelected}
                            className={`account-space-option${isSelected ? " is-active" : ""}${unavailable ? " is-disabled" : ""}`}
                            disabled={busy || (unavailable && !isSelected)}
                            onClick={() => {
                                if (!isSelected && !unavailable) void onSwitchSpace(team.id);
                            }}
                        >
                            <span className="account-space-option-icon" aria-hidden="true">
                                <Users className="size-4" strokeWidth={1.8} />
                            </span>
                            <span className="account-space-option-body">
                                <span className="account-space-option-title">
                                    <strong>{team.name || team.id}</strong>
                                    <span className="account-space-badge">{roleLabel(team.role)}</span>
                                    {unavailable ? <span className="account-space-badge is-warn">不可用</span> : null}
                                </span>
                                <span className="account-space-option-meta">
                                    {formatTeamBalanceMeta(team)}
                                </span>
                            </span>
                            <span className="account-space-option-check" aria-hidden="true">
                                {isSelected ? <Check className="size-4" strokeWidth={2.2} /> : null}
                            </span>
                        </button>
                    );
                })}
            </div>
        </section>
    );
}
