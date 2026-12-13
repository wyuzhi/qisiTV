import { Alert, Button, Input, InputNumber, Select } from "antd";
import { Check, ExternalLink } from "lucide-react";
import type React from "react";

import { AlipayIcon, WechatPayIcon } from "@/components/account-settings/account-checkout-modal";
import { BEEFTV_MEMBERSHIP_URL } from "@/components/cloud-sync/CloudSyncQuotaCard";
import {
    formatMembershipFenCNY,
    type BeefTVMembershipOverview,
    type BeefTVMembershipPaymentMethod,
    type BeefTVMembershipPlan,
    type BeefTVMembershipTeamItem,
    type MembershipBillingCycle,
    type MembershipPaymentMethodType,
} from "@/services/api/beeftv-membership";
import { formatCloudSyncBytes } from "@/services/api/cloud-sync";

// 用途：桌面端云同步会员选方案、Studio 团队与席位配置及支付方式选择表单。

export type CloudSyncMembershipPlanFormProps = {
    overview: BeefTVMembershipOverview | null;
    paidPlans: BeefTVMembershipPlan[];
    selectedPlan: BeefTVMembershipPlan | null;
    isStudioPlan: boolean;
    billingCycle: MembershipBillingCycle;
    onSelectBillingCycle: (cycle: MembershipBillingCycle) => void;
    onSelectPlan: (planCode: string) => void;
    ownedTeams: BeefTVMembershipTeamItem[];
    selectedOwnedTeam: BeefTVMembershipTeamItem | null;
    studioAction: "subscribe" | "add_seats";
    teamMode: "new" | "existing";
    teamName: string;
    onChangeStudioAction: (action: "subscribe" | "add_seats", mode: "new" | "existing") => void;
    onChangeTargetTeam: (teamId: string) => void;
    onChangeTeamName: (name: string) => void;
    canAddSeats: boolean;
    subscribeSeatsLocked: boolean;
    effectiveExtraSeats: number;
    maxExtraSeats: number;
    onChangeExtraSeats: (seats: number) => void;
    effectiveAddSeats: number;
    maxAddSeats: number;
    onChangeAddSeats: (seats: number) => void;
    paymentMethods: BeefTVMembershipPaymentMethod[];
    paymentMethod: MembershipPaymentMethodType | "";
    onSelectPaymentMethod: (method: MembershipPaymentMethodType) => void;
    payableFen: number;
    submitError: string;
    submitting: boolean;
    submitDisabled: boolean;
    onCancel: () => void;
    onSubmit: () => void;
};

function openExternalMembershipConsole(event: React.MouseEvent<HTMLAnchorElement>) {
    if (!window.runtime?.BrowserOpenURL) return;
    event.preventDefault();
    window.runtime.BrowserOpenURL(event.currentTarget.href);
}

function clampInt(value: number | null | undefined, minVal: number, maxVal: number): number {
    const safe = Math.floor(Number(value) || 0);
    return Math.max(minVal, Math.min(maxVal, safe));
}

export function CloudSyncMembershipPlanForm({
    overview,
    paidPlans,
    selectedPlan,
    isStudioPlan,
    billingCycle,
    onSelectBillingCycle,
    onSelectPlan,
    ownedTeams,
    selectedOwnedTeam,
    studioAction,
    teamMode,
    teamName,
    onChangeStudioAction,
    onChangeTargetTeam,
    onChangeTeamName,
    canAddSeats,
    subscribeSeatsLocked,
    effectiveExtraSeats,
    maxExtraSeats,
    onChangeExtraSeats,
    effectiveAddSeats,
    maxAddSeats,
    onChangeAddSeats,
    paymentMethods,
    paymentMethod,
    onSelectPaymentMethod,
    payableFen,
    submitError,
    submitting,
    submitDisabled,
    onCancel,
    onSubmit,
}: CloudSyncMembershipPlanFormProps) {
    const showBillingCycleToggle = !(isStudioPlan && studioAction === "add_seats");
    const submitLabel =
        paymentMethods.length === 0 || !paymentMethod
            ? "暂无可用支付方式"
            : paymentMethod === "alipay_direct"
              ? "生成支付宝付款码"
              : "生成微信付款码";

    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs" style={{ color: "var(--user-ink-muted)" }}>
                    微信或支付宝独立扫码结算，与算力余额完全分开、无自动续费
                </span>
                {showBillingCycleToggle ? (
                    <div
                        role="group"
                        aria-label="计费周期"
                        className="inline-flex rounded-lg p-0.5"
                        style={{
                            background: "var(--user-surface-muted)",
                            border: "1px solid var(--user-border)",
                        }}
                    >
                        {(["monthly", "yearly"] as const).map((cycle) => {
                            const active = billingCycle === cycle;
                            return (
                                <button
                                    key={cycle}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => onSelectBillingCycle(cycle)}
                                    className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
                                    style={{
                                        background: active ? "var(--user-surface)" : "transparent",
                                        color: active ? "var(--user-ink)" : "var(--user-ink-muted)",
                                    }}
                                >
                                    {cycle === "monthly" ? "按月付" : "按年付"}
                                </button>
                            );
                        })}
                    </div>
                ) : null}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {paidPlans.map((plan) => {
                    const selected = selectedPlan?.code === plan.code;
                    const unitPriceFen =
                        billingCycle === "yearly" ? plan.yearly_price_fen : plan.monthly_price_fen;
                    const isCurrentPersonal =
                        plan.scope === "personal" &&
                        overview?.personal_membership?.plan_code === plan.code &&
                        overview?.personal_membership?.status === "active";
                    return (
                        <button
                            key={plan.code}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => onSelectPlan(plan.code)}
                            className="flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-colors"
                            style={{
                                background: selected ? "var(--user-surface)" : "var(--user-surface-muted)",
                                borderColor: selected ? "var(--user-ink)" : "var(--user-border)",
                            }}
                        >
                            <div className="flex w-full items-center justify-between gap-2">
                                <span className="text-sm font-semibold" style={{ color: "var(--user-ink)" }}>
                                    {plan.name}
                                </span>
                                {isCurrentPersonal ? (
                                    <span
                                        className="rounded px-1.5 py-0.5 text-xs font-medium"
                                        style={{
                                            background: "var(--user-surface-muted)",
                                            color: "var(--status-success)",
                                        }}
                                    >
                                        当前方案
                                    </span>
                                ) : selected ? (
                                    <Check className="size-4" style={{ color: "var(--user-ink)" }} />
                                ) : null}
                            </div>
                            <div className="text-lg font-semibold tabular-nums" style={{ color: "var(--user-ink)" }}>
                                {formatMembershipFenCNY(unitPriceFen)}
                                <span
                                    className="ml-1 text-xs font-normal"
                                    style={{ color: "var(--user-ink-muted)" }}
                                >
                                    / {billingCycle === "yearly" ? "年" : "月"}
                                </span>
                            </div>
                            <div
                                className="flex flex-col gap-0.5 text-xs tabular-nums"
                                style={{ color: "var(--user-ink-muted)" }}
                            >
                                <span>
                                    云空间 {formatCloudSyncBytes(plan.storage_limit_bytes)} · 月下载{" "}
                                    {formatCloudSyncBytes(plan.monthly_download_bytes)}
                                </span>
                                <span>
                                    版本保留 {plan.version_history_days} 天
                                    {plan.scope === "team" ? ` · 含 ${plan.included_seats || 5} 席位` : " · 个人云空间"}
                                </span>
                            </div>
                        </button>
                    );
                })}
            </div>

            {isStudioPlan ? (
                <div
                    className="flex flex-col gap-3 rounded-xl border p-3.5"
                    style={{
                        background: "var(--user-surface-muted)",
                        borderColor: "var(--user-border)",
                    }}
                >
                    <div className="flex flex-wrap items-center gap-2">
                        {ownedTeams.length > 0 ? (
                            <>
                                <Button
                                    size="small"
                                    type={studioAction === "subscribe" && teamMode === "existing" ? "primary" : "default"}
                                    onClick={() => onChangeStudioAction("subscribe", "existing")}
                                >
                                    续费已有团队
                                </Button>
                                {canAddSeats ? (
                                    <Button
                                        size="small"
                                        type={studioAction === "add_seats" ? "primary" : "default"}
                                        onClick={() => onChangeStudioAction("add_seats", "existing")}
                                    >
                                        增购席位
                                    </Button>
                                ) : null}
                            </>
                        ) : null}
                        <Button
                            size="small"
                            type={studioAction === "subscribe" && teamMode === "new" ? "primary" : "default"}
                            onClick={() => onChangeStudioAction("subscribe", "new")}
                        >
                            新建团队空间
                        </Button>
                    </div>

                    {teamMode === "existing" && ownedTeams.length > 0 ? (
                        <div className="flex flex-col gap-2">
                            <label className="text-xs font-medium" style={{ color: "var(--user-ink)" }}>
                                目标团队
                            </label>
                            <Select
                                value={selectedOwnedTeam?.team.id}
                                onChange={onChangeTargetTeam}
                                options={ownedTeams.map((t) => ({
                                    value: t.team.id,
                                    label: `${t.team.name}（${t.team.seat_used || 1}/${t.membership?.seat_limit || selectedPlan?.included_seats || 5} 席）`,
                                }))}
                            />
                        </div>
                    ) : (
                        <div className="flex flex-col gap-1.5">
                            <label className="text-xs font-medium" style={{ color: "var(--user-ink)" }}>
                                新团队名称
                            </label>
                            <Input
                                value={teamName}
                                maxLength={40}
                                placeholder="例如：短剧一组 / 导演分镜组"
                                onChange={(e) => onChangeTeamName(e.target.value)}
                            />
                        </div>
                    )}

                    {studioAction === "add_seats" && canAddSeats ? (
                        <div className="flex items-center justify-between gap-3">
                            <div className="text-xs" style={{ color: "var(--user-ink)" }}>
                                本次增购席位数（最多还可增购 {maxAddSeats} 席）
                            </div>
                            <InputNumber
                                min={1}
                                max={maxAddSeats}
                                step={1}
                                precision={0}
                                value={effectiveAddSeats}
                                onChange={(val) => onChangeAddSeats(clampInt(val, 1, maxAddSeats))}
                            />
                        </div>
                    ) : subscribeSeatsLocked ? (
                        <div className="text-xs" style={{ color: "var(--user-ink-muted)" }}>
                            当前团队仍在有效期内，续费将按现有 {effectiveExtraSeats} 个额外席位顺延周期
                            {canAddSeats ? "；如需加席请切换到上方「增购席位」" : "（当前已达席位上限）"}。
                        </div>
                    ) : (
                        <div className="flex items-center justify-between gap-3">
                            <div className="text-xs" style={{ color: "var(--user-ink)" }}>
                                额外增购席位（已含 {selectedPlan?.included_seats || 5} 席，最多额外 {maxExtraSeats} 席）
                            </div>
                            <InputNumber
                                min={0}
                                max={maxExtraSeats}
                                step={1}
                                precision={0}
                                value={effectiveExtraSeats}
                                onChange={(val) => onChangeExtraSeats(clampInt(val, 0, maxExtraSeats))}
                            />
                        </div>
                    )}
                </div>
            ) : null}

            <div className="flex flex-col gap-2">
                <span className="text-xs font-medium" style={{ color: "var(--user-ink)" }}>
                    支付方式
                </span>
                {paymentMethods.length === 0 ? (
                    <Alert
                        type="warning"
                        showIcon
                        title="当前站点暂未开通微信或支付宝直连支付，请前往官网会员中心查看。"
                    />
                ) : (
                    <div className="flex flex-wrap gap-2">
                        {paymentMethods.map((m) => {
                            const active = paymentMethod === m.type;
                            const isWeChat = m.type === "wechat_native";
                            return (
                                <button
                                    key={m.type}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => onSelectPaymentMethod(m.type as MembershipPaymentMethodType)}
                                    className="inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors"
                                    style={{
                                        background: active ? "var(--user-surface)" : "var(--user-surface-muted)",
                                        borderColor: active ? "var(--user-ink)" : "var(--user-border)",
                                        color: "var(--user-ink)",
                                    }}
                                >
                                    {isWeChat ? (
                                        <WechatPayIcon className="size-4" style={{ color: "#07C160" }} />
                                    ) : (
                                        <AlipayIcon className="size-4" style={{ color: "#1677FF" }} />
                                    )}
                                    <span>{m.name || (isWeChat ? "微信支付" : "支付宝")}</span>
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>

            {submitError ? <Alert type="error" showIcon title={submitError} /> : null}

            <div
                className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"
                style={{ borderColor: "var(--user-border)" }}
            >
                <div className="flex flex-col">
                    <span className="text-xs" style={{ color: "var(--user-ink-muted)" }}>
                        应付金额（独立扫码，不扣算力余额）
                    </span>
                    <span className="text-xl font-semibold tabular-nums" style={{ color: "var(--user-ink)" }}>
                        {formatMembershipFenCNY(payableFen)}
                    </span>
                </div>
                <div className="flex items-center gap-2">
                    <Button onClick={onCancel}>取消</Button>
                    <Button type="primary" loading={submitting} disabled={submitDisabled} onClick={onSubmit}>
                        {submitLabel}
                    </Button>
                </div>
            </div>

            <div className="flex items-center justify-between text-xs" style={{ color: "var(--user-ink-muted)" }}>
                <span>管理团队成员、查看全部历史订单可前往官网会员中心</span>
                <a
                    href={BEEFTV_MEMBERSHIP_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={openExternalMembershipConsole}
                    className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
                    style={{ color: "var(--user-ink)" }}
                >
                    <span>官网会员中心</span>
                    <ExternalLink className="size-3" aria-hidden="true" />
                </a>
            </div>
        </>
    );
}
