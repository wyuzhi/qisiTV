import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    BEEFTV_MEMBERSHIP_URL,
    CloudSyncQuotaCard,
    resolveCloudSyncMembershipFooter,
} from "@/components/cloud-sync/CloudSyncQuotaCard";
import type { CloudSyncStatus } from "@/services/api/cloud-sync";

function makeStatus(overrides: Partial<CloudSyncStatus> = {}): CloudSyncStatus {
    return {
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
        used_bytes: 512 * 1024 * 1024,
        quota_bytes: 1024 ** 3,
        monthly_download_limit_bytes: 5 * 1024 ** 3,
        monthly_download_used_bytes: 1024 ** 3,
        can_write: true,
        can_purge_trash: true,
        canvas_count: 2,
        blob_count: 8,
        max_blob_bytes: 200 * 1024 ** 2,
        device_name: "Sunny Mac",
        local_synced_count: 1,
        ...overrides,
    };
}

describe("CloudSyncQuotaCard membership upgrade & renewal footer", () => {
    it("points strictly to canonical beeftv.cn membership plans URL", () => {
        expect(BEEFTV_MEMBERSHIP_URL).toBe("https://beeftv.cn/console/membership?tab=plans");
    });

    it("communicates standalone payment separation on Free, Pro, Team, and expired states", () => {
        const freeFooter = resolveCloudSyncMembershipFooter(makeStatus({ plan_code: "free" }));
        expect(freeFooter.tone).toBe("muted");
        expect(freeFooter.actionLabel).toBe("升级云空间");
        expect(freeFooter.hint).toContain("会员独立支付，与算力余额分开");

        const proFooter = resolveCloudSyncMembershipFooter(makeStatus({ plan_code: " PRO " }));
        expect(proFooter.tone).toBe("muted");
        expect(proFooter.actionLabel).toBe("续费 / 管理会员");
        expect(proFooter.hint).toContain("会员独立支付，与算力余额分开");

        // Team space with omitted plan_code must still classify as team, not personal Free
        const teamFooter = resolveCloudSyncMembershipFooter(makeStatus({ space_type: "team", plan_code: "" }));
        expect(teamFooter.tone).toBe("muted");
        expect(teamFooter.actionLabel).toBe("续费 / 管理会员");
        expect(teamFooter.hint).toContain("团队管理员");
        expect(teamFooter.hint).toContain("会员独立支付，与算力余额分开");

        const expiredFooter = resolveCloudSyncMembershipFooter(makeStatus({ plan_code: "pro", can_write: false }));
        expect(expiredFooter.tone).toBe("warning");
        expect(expiredFooter.actionLabel).toBe("前往续费");
        expect(expiredFooter.hint).toContain("独立支付，与算力余额分开");
    });

    it("renders single external upgrade link cleanly in CloudSyncQuotaCard markup", () => {
        const html = renderToStaticMarkup(
            createElement(CloudSyncQuotaCard, {
                loading: false,
                status: makeStatus({ plan_code: "free" }),
                selectedTeamId: "",
                onSelectTeamId: () => {},
                busyKey: null,
                confirmPurgeTrash: false,
                onRequestPurgeTrash: () => {},
                onCancelPurgeTrash: () => {},
                onConfirmPurgeTrash: () => {},
            }),
        );
        expect(html).toContain('data-testid="cloud-sync-upgrade-link"');
        expect(html).toContain(`href="${BEEFTV_MEMBERSHIP_URL}"`);
        expect(html).toContain("升级云空间");
        expect(html).toContain("会员独立支付，与算力余额分开");
    });
});
