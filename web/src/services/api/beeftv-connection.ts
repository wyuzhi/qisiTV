import { http } from "@/services/api/request";

let connectionEpoch = 0;
export function getBeefTVConnectionEpoch() {
    return connectionEpoch;
}

/** 请求期间 BeefTV 连接被重连或断开：丢弃旧连接的结果，不能当成新连接的数据。 */
export class BeefTVConnectionChangedError extends Error {
    constructor() {
        super("BeefTV 连接已变更，请重新读取");
        this.name = "BeefTVConnectionChangedError";
    }
}

export type BeefTVAccount = {
    id: string;
    username?: string;
    display_name?: string;
    email?: string;
};

export type BeefTVConnectionState = "disconnected" | "connecting" | "connection_error" | "pending" | "connected" | "expired" | "cancelled" | "rejected" | "store_error" | "catalog_failed" | "revoked";

export type BeefTVTeamSpaceSummary = {
    id: string;
    name: string;
    status: "active" | "disabled" | string;
    role: "owner" | "admin" | "member" | string;
    memberStatus: "active" | "frozen" | "removed" | string;
    poolHasBalance: boolean;
    balanceCny?: string;
    limitMode?: "unlimited" | "monthly" | "total" | string;
    hasLimit?: boolean;
    spendLimitCny?: string;
    remainingLimitCny?: string;
    monthUsedCny?: string;
    totalUsedCny?: string;
    usageMonth?: string;
    seatUsed?: number;
    seatLimit?: number;
    planCode?: string;
    membershipActive?: boolean;
};

export type BeefTVConnectionSummary = {
    state: BeefTVConnectionState | string;
    userCode?: string;
    verificationUri?: string;
    expiresAt?: string;
    account?: BeefTVAccount | null;
    keyName?: string;
    tokenId?: string;
    market?: string;
    walletUrl?: string;
    balance?: "unknown" | "zero" | "available" | string;
    balanceCny?: string;
    activeTeamId?: string;
    activeTeamName?: string;
    activeTeamInvalidReason?: string;
    teams?: BeefTVTeamSpaceSummary[];
    catalogFailed?: boolean;
    catalogConfigRevision?: number;
    catalogSyncing?: boolean;
    errorReason?: string;
    connectedAt?: string;
    credentialRef?: string;
    hasCredential?: boolean;
};

export type BeefTVTopUpMethod = {
    type: "wxpay" | "alipay" | string;
    name: string;
    minTopup?: number;
    inlineQr?: boolean;
};

export type BeefTVTopUpBonusTier = {
    threshold: number;
    bonus: number;
};

export type BeefTVTopUpCardInfo = {
    paymentCurrency: string;
    creditCurrency: string;
    minAmount: number;
    maxAmount: number;
    usdCnyRate: string;
};

export type BeefTVTopUpInfo = {
    currency: string;
    enableOnlineTopup: boolean;
    payMethods: BeefTVTopUpMethod[];
    minTopup: number;
    maxTopup: number;
    amountOptions: number[];
    bonusEnabled: boolean;
    bonusTiers?: BeefTVTopUpBonusTier[];
    enableCardTopup: boolean;
    card?: BeefTVTopUpCardInfo | null;
    balanceCny?: string;
    inAppWindowSupported?: boolean;
};

export type BeefTVTopUpCheckoutRequest = {
    paymentMethod: "wxpay" | "alipay" | "card";
    amount?: number;
    amountUsd?: string;
    tradeNo?: string;
    forceBrowser?: boolean;
};

export type BeefTVTopUpEmbedForm = {
    actionUrl: string;
    fields: Record<string, string>;
    width?: number;
};

export type BeefTVTopUpCheckoutResult = {
    tradeNo: string;
    paymentMethod: string;
    fxRate?: string;
    amount: { currency: string; value: string };
    credit: { currency: string; value: string };
    qrCodeUrl?: string;
    qrEmbed?: BeefTVTopUpEmbedForm;
    qrExpiresAt?: string;
    checkoutMode?: "inline_qr" | "in_app_window" | "browser" | string;
    opened: boolean;
    openError?: string;
};

export type BeefTVTopUpStatusResult = {
    tradeNo: string;
    status: "pending" | "success" | "expired" | "failed" | string;
    settled: boolean;
    balanceCny?: string;
    windowError?: string;
    connection: BeefTVConnectionSummary;
};

export type BeefTVTopUpReconcileResult = {
    status: "pending" | "success" | "expired" | string;
    credited: boolean;
    settled?: boolean;
    retryAfter?: number;
    message?: string;
    balanceCny?: string;
    connection: BeefTVConnectionSummary;
};

export function getBeefTVConnection(signal?: AbortSignal, options?: { refresh?: boolean }) {
    const url = options?.refresh ? "/beeftv/connection?refresh=1" : "/beeftv/connection";
    return http.get<BeefTVConnectionSummary>(url, { signal });
}

export function syncBeefTVConnection(signal?: AbortSignal) {
    return http.post<BeefTVConnectionSummary>("/beeftv/connection/sync", {}, { signal });
}

export function getBeefTVTopUpInfo(signal?: AbortSignal) {
    return http.get<BeefTVTopUpInfo>("/beeftv/connection/topup/info", { signal });
}

export function startBeefTVTopUpCheckout(payload: BeefTVTopUpCheckoutRequest, signal?: AbortSignal) {
    return http.post<BeefTVTopUpCheckoutResult>("/beeftv/connection/topup/checkout", payload, { signal, timeout: 25_000 });
}

export function getBeefTVTopUpStatus(tradeNo: string, signal?: AbortSignal) {
    return http.get<BeefTVTopUpStatusResult>(`/beeftv/connection/topup/status?tradeNo=${encodeURIComponent(tradeNo)}`, { signal, timeout: 12_000 });
}

export function reconcileBeefTVTopUp(tradeNo: string, signal?: AbortSignal) {
    return http.post<BeefTVTopUpReconcileResult>("/beeftv/connection/topup/reconcile", { tradeNo }, { signal, timeout: 15_000 });
}

export function closeBeefTVTopUpWindow(tradeNo: string, signal?: AbortSignal) {
    return http.post<{ closed: boolean }>("/beeftv/connection/topup/close-window", { tradeNo }, { signal });
}

export function startBeefTVConnection(signal?: AbortSignal) {
    connectionEpoch++;
    // Authorization may need a proxy handshake and one safe direct attempt.
    return http.post<BeefTVConnectionSummary>("/beeftv/connection/start", {}, { signal, timeout: 35_000 });
}

export function cancelBeefTVConnection(signal?: AbortSignal) {
    connectionEpoch++;
    return http.post<BeefTVConnectionSummary>("/beeftv/connection/cancel", {}, { signal });
}

export function disconnectBeefTVConnection(signal?: AbortSignal) {
    connectionEpoch++;
    return http.post<BeefTVConnectionSummary>("/beeftv/connection/disconnect", {}, { signal });
}

export function openBeefTVWallet(signal?: AbortSignal) {
    return http.post<{ opened: boolean }>("/beeftv/connection/open-wallet", {}, { signal });
}

export function setBeefTVActiveSpace(teamId: string, signal?: AbortSignal) {
    return http.put<BeefTVConnectionSummary>("/beeftv/connection/active-space", { teamId }, { signal });
}

export function hasBeefTVTeamSpaces(summary: BeefTVConnectionSummary | null | undefined): boolean {
    return Boolean(summary && ((summary.teams && summary.teams.length > 0) || summary.activeTeamId));
}

export function findActiveBeefTVTeam(summary: BeefTVConnectionSummary | null | undefined): BeefTVTeamSpaceSummary | null {
    const activeId = summary?.activeTeamId?.trim();
    if (!activeId || !summary?.teams?.length) return null;
    return summary.teams.find((item) => item.id === activeId) ?? null;
}

export function teamSpaceInvalidReasonLabel(reason?: string): string {
    switch ((reason || "").trim()) {
        case "frozen":
            return "你在该团队的成员权限已被冻结";
        case "disabled":
            return "该团队空间已停用";
        case "removed":
            return "你已不在该团队成员名单中";
        default:
            return reason ? "当前团队空间暂不可用" : "";
    }
}

export function isTeamBillingFailureMessage(text?: string | null): boolean {
    const raw = (text || "").trim();
    if (!raw) return false;
    return /团队共享余额|团队的消费限额|团队消费限额|个人团队消费限额|团队成员权限|团队空间已停用|团队已停用|团队空间不存在|绑定固定团队|不是该团队的有效成员|切回个人空间|team_quota_insufficient|team_member_limit_exceeded/.test(raw);
}

export function isBeefTVAuthenticated(summary: BeefTVConnectionSummary | null | undefined) {
    return Boolean(summary && (summary.state === "connected" || (summary.state === "catalog_failed" && summary.hasCredential)));
}

export function beefTVConnectionLabel(summary: BeefTVConnectionSummary | null | undefined) {
    const state = summary?.state || "disconnected";
    switch (state) {
        case "connecting":
            return summary?.errorReason || "正在连接 BeefTV";
        case "connection_error":
            return summary?.errorReason || "无法连接 BeefTV 服务，请检查网络后重试";
        case "pending":
            return summary?.errorReason || (summary?.userCode ? `请在浏览器中确认 ${summary.userCode}` : "请在浏览器中确认授权");
        case "connected":
            return connectedAccountLabel(summary);
        case "expired":
            return "授权已过期，请重新连接";
        case "cancelled":
            return "已取消本次连接";
        case "rejected":
            return "授权被拒绝";
        case "store_error":
            return "保存连接失败，请重试";
        case "catalog_failed":
            return "模型列表读取失败，请重试";
        case "revoked":
            return "连接已失效，请重新连接";
        default:
            return "未连接";
    }
}

function connectedAccountLabel(summary: BeefTVConnectionSummary | null | undefined) {
    const account = summary?.account;
    const name = account?.email || account?.display_name || account?.username;
    if (name && summary?.balance === "zero") return `已连接 ${name}，余额为 0`;
    if (name) return `已连接 ${name}`;
    if (summary?.balance === "zero") return "已连接，余额为 0";
    return "已连接";
}
