import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CloudSyncQuotaCard } from "@/components/cloud-sync/CloudSyncQuotaCard";
import {
    CloudSyncMembershipQRStage,
    resolveSettledMembershipTeamId,
} from "@/components/cloud-sync/CloudSyncMembershipQRStage";
import {
    computeMembershipSubscribeFen,
    estimateMembershipAddSeatsFen,
    formatMembershipFenCNY,
    type BeefTVMembershipPlan,
} from "@/services/api/beeftv-membership";
import type { CloudSyncStatus } from "@/services/api/cloud-sync";

const PRO_PLAN: BeefTVMembershipPlan = {
    code: "pro",
    name: "Pro 个人版",
    description: "高频多端同步",
    scope: "personal",
    monthly_price_fen: 2900,
    yearly_price_fen: 29900,
    extra_seat_monthly_fen: 0,
    extra_seat_yearly_fen: 0,
    storage_limit_bytes: 50 * 1024 ** 3,
    monthly_download_bytes: 100 * 1024 ** 3,
    version_history_days: 30,
    included_seats: 1,
    max_seats: 1,
};

const STUDIO_PLAN: BeefTVMembershipPlan = {
    code: "studio",
    name: "Studio 团队版",
    description: "多人协作与共享云空间",
    scope: "team",
    monthly_price_fen: 29900,
    yearly_price_fen: 298000,
    extra_seat_monthly_fen: 4900,
    extra_seat_yearly_fen: 49000,
    storage_limit_bytes: 200 * 1024 ** 3,
    monthly_download_bytes: 1024 ** 4,
    version_history_days: 90,
    included_seats: 5,
    max_seats: 200,
};

describe("Desktop in-app membership pricing & quota card entry", () => {
    it("computes Pro and Studio subscribe/add-seat prices matching backend rules", () => {
        expect(formatMembershipFenCNY(2900)).toBe("¥29");
        expect(formatMembershipFenCNY(298000)).toBe("¥2,980");
        expect(formatMembershipFenCNY(2950)).toBe("¥29.50");

        expect(computeMembershipSubscribeFen(PRO_PLAN, "monthly", 5)).toBe(2900);
        expect(computeMembershipSubscribeFen(PRO_PLAN, "yearly", 5)).toBe(29900);
        expect(computeMembershipSubscribeFen(STUDIO_PLAN, "monthly", 2)).toBe(29900 + 2 * 4900);
        expect(computeMembershipSubscribeFen(STUDIO_PLAN, "yearly", 2)).toBe(298000 + 2 * 49000);

        const now = 1_800_000_000;
        expect(estimateMembershipAddSeatsFen(STUDIO_PLAN, "monthly", 2, now + 15 * 86400, now)).toBe(2 * 4900);
        expect(estimateMembershipAddSeatsFen(STUDIO_PLAN, "monthly", 2, now + 500 * 86400, now)).toBe(2 * 12 * 4900);
        expect(estimateMembershipAddSeatsFen(STUDIO_PLAN, "yearly", 2, now + 360 * 86400, now)).toBe(2 * 49000);
        expect(estimateMembershipAddSeatsFen(STUDIO_PLAN, "monthly", 2, now - 10, now)).toBe(0);

        expect(resolveSettledMembershipTeamId({
            trade_no: "WXM1",
            action: "subscribe",
            plan_code: "studio",
            plan_name: "Studio",
            billing_cycle: "monthly",
            created_team_public_id: "team_new_99",
            amount_fen: 29900,
            amount_cny: "299.00",
            payment_method: "wechat_native",
            status: "success",
        }, "")).toBe("team_new_99");
        expect(resolveSettledMembershipTeamId({
            trade_no: "WXM2",
            action: "subscribe",
            plan_code: "pro",
            plan_name: "Pro",
            billing_cycle: "monthly",
            amount_fen: 2900,
            amount_cny: "29.00",
            payment_method: "wechat_native",
            status: "success",
        }, "team_old_1")).toBe("");
    });

    it("keeps manual reconcile available even after local QR countdown expiry", () => {
        const html = renderToStaticMarkup(
            createElement(CloudSyncMembershipQRStage, {
                action: "subscribe",
                result: {
                    tradeNo: "WXMEXPIRED01",
                    paymentMethod: "wechat_native",
                    amountFen: 2900,
                    amountCny: "29.00",
                    description: "BeefTV Pro 个人版（按月）",
                    qrCodeUrl: "weixin://wxpay/bizpayurl?pr=expiredtest",
                    expiresAt: "2020-01-01T00:00:00Z",
                },
                onBack: () => {},
                onClose: () => {},
                onSettled: () => {},
            }),
        );
        expect(html).toContain("重新生成付款码");
        expect(html).toContain("我已付款，立即查单");
        expect(html).toContain("WXMEXPIRED01");
    });

    it("renders in-app button instead of external link when onOpenMembership is wired", () => {
        const status: CloudSyncStatus = {
            connected: true,
            enabled: true,
            user_id: "1",
            username: "Sunny",
            space_type: "personal",
            team_id: "",
            space_name: "个人云空间",
            plan_code: "free",
            plan_name: "Free 免费版",
            plan_status: "active",
            used_bytes: 256 * 1024 ** 2,
            quota_bytes: 1024 ** 3,
            can_write: true,
            can_purge_trash: true,
            canvas_count: 1,
            blob_count: 4,
            max_blob_bytes: 200 * 1024 ** 2,
            device_name: "Sunny Mac",
            local_synced_count: 1,
        };
        const html = renderToStaticMarkup(
            createElement(CloudSyncQuotaCard, {
                loading: false,
                status,
                selectedTeamId: "",
                onSelectTeamId: () => {},
                busyKey: null,
                confirmPurgeTrash: false,
                onRequestPurgeTrash: () => {},
                onCancelPurgeTrash: () => {},
                onConfirmPurgeTrash: () => {},
                onOpenMembership: () => {},
            }),
        );
        expect(html).toContain("<button");
        expect(html).toContain('data-testid="cloud-sync-upgrade-link"');
        expect(html).toContain("升级云空间");
        expect(html).toContain("会员独立支付，与算力余额分开");
    });
});
