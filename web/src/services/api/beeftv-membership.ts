import { http } from "@/services/api/request";
import type { BeefTVTopUpEmbedForm } from "@/services/api/beeftv-connection";

export type MembershipBillingCycle = "monthly" | "yearly";
export type MembershipPaymentMethodType = "wechat_native" | "alipay_direct";

export type BeefTVMembershipPlan = {
    code: string;
    name: string;
    description: string;
    scope: "personal" | "team" | string;
    monthly_price_fen: number;
    yearly_price_fen: number;
    extra_seat_monthly_fen: number;
    extra_seat_yearly_fen: number;
    storage_limit_bytes: number;
    monthly_download_bytes: number;
    version_history_days: number;
    included_seats: number;
    max_seats: number;
};

export type BeefTVMembershipPaymentMethod = {
    type: MembershipPaymentMethodType | string;
    name: string;
};

export type BeefTVMembershipActiveSummary = {
    plan_code: string;
    plan_name: string;
    scope?: string;
    status: string;
    billing_cycle?: string;
    seat_limit?: number;
    extra_seats?: number;
    storage_limit_bytes?: number;
    monthly_download_bytes?: number;
    version_history_days?: number;
    current_period_end?: number;
};

export type BeefTVMembershipTeamItem = {
    team: {
        id: string;
        name: string;
        status?: string;
        seat_used?: number;
    };
    my_role: string;
    membership?: BeefTVMembershipActiveSummary | null;
};

export type BeefTVMembershipOrder = {
    trade_no: string;
    action: "subscribe" | "add_seats" | string;
    plan_code: string;
    plan_name: string;
    billing_cycle: string;
    team_public_id?: string;
    created_team_public_id?: string;
    team_name?: string;
    extra_seats?: number;
    add_seats?: number;
    amount_fen: number;
    amount_cny: string;
    payment_method: string;
    status: "pending" | "success" | "expired" | "failed" | string;
    expires_at?: number;
    create_time?: number;
    complete_time?: number;
};

export type BeefTVMembershipOverview = {
    plans: BeefTVMembershipPlan[];
    personal_membership?: BeefTVMembershipActiveSummary | null;
    teams: BeefTVMembershipTeamItem[];
    payment_methods: BeefTVMembershipPaymentMethod[];
    membership_orders: BeefTVMembershipOrder[];
};

export type BeefTVMembershipCheckoutRequest = {
    action: "subscribe" | "add_seats";
    plan_code?: string;
    billing_cycle?: MembershipBillingCycle;
    team_public_id?: string;
    team_name?: string;
    extra_seats?: number;
    add_seats?: number;
    payment_method: MembershipPaymentMethodType;
};

export type BeefTVMembershipCheckoutResult = {
    tradeNo: string;
    paymentMethod: MembershipPaymentMethodType | string;
    amountFen: number;
    amountCny: string;
    description: string;
    qrCodeUrl?: string;
    qrEmbed?: BeefTVTopUpEmbedForm;
    expiresAt?: string;
    order?: BeefTVMembershipOrder | null;
};

export type BeefTVMembershipOrderStatusResult = {
    tradeNo: string;
    status: "pending" | "success" | "expired" | "failed" | string;
    settled: boolean;
    order?: BeefTVMembershipOrder | null;
};

export type BeefTVMembershipOrderReconcileResult = {
    status: "pending" | "success" | "expired" | "failed" | string;
    settled: boolean;
    retryAfter?: number;
    message?: string;
    order?: BeefTVMembershipOrder | null;
};

export function formatMembershipFenCNY(fen: number): string {
    const yuan = Math.max(0, Number(fen) || 0) / 100;
    const isWhole = Math.abs(yuan - Math.round(yuan)) < 1e-6;
    return `¥${yuan.toLocaleString("zh-CN", {
        minimumFractionDigits: isWhole ? 0 : 2,
        maximumFractionDigits: 2,
    })}`;
}

export function computeMembershipSubscribeFen(
    plan: BeefTVMembershipPlan | null | undefined,
    cycle: MembershipBillingCycle,
    extraSeats = 0,
): number {
    if (!plan) return 0;
    const seats = plan.scope === "team" ? Math.max(0, Math.floor(Number(extraSeats) || 0)) : 0;
    const base = cycle === "yearly" ? plan.yearly_price_fen : plan.monthly_price_fen;
    const perSeat =
        cycle === "yearly"
            ? plan.extra_seat_yearly_fen > 0
                ? plan.extra_seat_yearly_fen
                : plan.extra_seat_monthly_fen * 12
            : plan.extra_seat_monthly_fen;
    return Math.max(0, (Number(base) || 0) + seats * (Number(perSeat) || 0));
}

export function estimateMembershipAddSeatsFen(
    plan: BeefTVMembershipPlan | null | undefined,
    billingCycle: string | undefined,
    addSeats: number,
    periodEndUnix: number | undefined,
    nowUnix = Math.floor(Date.now() / 1000),
): number {
    if (!plan || addSeats <= 0 || !periodEndUnix || periodEndUnix <= nowUnix) return 0;
    const remainingSec = periodEndUnix - nowUnix;
    const months = Math.min(12, Math.max(1, Math.ceil(remainingSec / (30 * 86400))));
    let perSeat = (Number(plan.extra_seat_monthly_fen) || 0) * months;
    if ((billingCycle || "").toLowerCase() === "yearly") {
        const yearlySeat =
            plan.extra_seat_yearly_fen > 0
                ? plan.extra_seat_yearly_fen
                : plan.extra_seat_monthly_fen * 12;
        if (yearlySeat > 0 && (remainingSec >= 335 * 86400 || perSeat > yearlySeat)) {
            perSeat = yearlySeat;
        }
    }
    return Math.max(0, Math.floor(addSeats) * perSeat);
}

export async function getBeefTVMembershipInfo(signal?: AbortSignal): Promise<BeefTVMembershipOverview> {
    return http.get<BeefTVMembershipOverview>("/beeftv/membership", { signal, timeout: 18_000 });
}

export async function startBeefTVMembershipCheckout(
    payload: BeefTVMembershipCheckoutRequest,
    signal?: AbortSignal,
): Promise<BeefTVMembershipCheckoutResult> {
    return http.post<BeefTVMembershipCheckoutResult>("/beeftv/membership/orders/checkout", payload, {
        signal,
        timeout: 25_000,
    });
}

export async function getBeefTVMembershipOrderStatus(
    tradeNo: string,
    signal?: AbortSignal,
): Promise<BeefTVMembershipOrderStatusResult> {
    return http.get<BeefTVMembershipOrderStatusResult>(
        `/beeftv/membership/orders/status?tradeNo=${encodeURIComponent(tradeNo)}`,
        { signal, timeout: 12_000 },
    );
}

export async function reconcileBeefTVMembershipOrder(
    tradeNo: string,
    signal?: AbortSignal,
): Promise<BeefTVMembershipOrderReconcileResult> {
    return http.post<BeefTVMembershipOrderReconcileResult>(
        "/beeftv/membership/orders/reconcile",
        { tradeNo },
        { signal, timeout: 20_000 },
    );
}
