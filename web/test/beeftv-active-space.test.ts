import { describe, expect, test } from "bun:test";

import {
    formatPersonalBalanceMeta,
    formatTeamBalanceMeta,
} from "../src/components/account-settings/account-workspace-space-card";
import {
    findActiveBeefTVTeam,
    hasBeefTVTeamSpaces,
    isTeamBillingFailureMessage,
    teamSpaceInvalidReasonLabel,
    type BeefTVConnectionSummary,
    type BeefTVTeamSpaceSummary,
} from "../src/services/api/beeftv-connection";

describe("BeefTV unified workspace & balance switcher helpers", () => {
    const ownerTeam: BeefTVTeamSpaceSummary = {
        id: "team_studio_1",
        name: "短剧一部",
        status: "active",
        role: "owner",
        memberStatus: "active",
        poolHasBalance: true,
        balanceCny: "320.50",
        monthUsedCny: "18.20",
    };

    const limitedMemberTeam: BeefTVTeamSpaceSummary = {
        id: "team_studio_2",
        name: "宣发协作组",
        status: "active",
        role: "member",
        memberStatus: "active",
        poolHasBalance: true,
        limitMode: "monthly",
        hasLimit: true,
        spendLimitCny: "100.00",
        remainingLimitCny: "42.00",
        monthUsedCny: "58.00",
    };

    test("solo user sees no team space UI", () => {
        const solo: BeefTVConnectionSummary = {
            state: "connected",
            balance: "available",
            balanceCny: "88.00",
            teams: [],
        };
        expect(hasBeefTVTeamSpaces(solo)).toBe(false);
        expect(findActiveBeefTVTeam(solo)).toBeNull();
    });

    test("owner sees exact team pool balance while regular member only sees own limit", () => {
        expect(formatTeamBalanceMeta(ownerTeam)).toBe("团队池 ¥320.50 · 本月已用 ¥18.20");
        expect(formatTeamBalanceMeta({ ...ownerTeam, balanceCny: "-12.50", monthUsedCny: "0.00" })).toBe("团队池 ¥-12.50");
        expect(formatTeamBalanceMeta(limitedMemberTeam)).toBe("本月剩余限额 ¥42.00 · 本月已用 ¥58.00");
        // Defense-in-depth: regular member must never render team cash balance even if balanceCny is present.
        expect(formatTeamBalanceMeta({ ...limitedMemberTeam, balanceCny: "500.00" })).toBe("本月剩余限额 ¥42.00 · 本月已用 ¥58.00");
        expect(formatTeamBalanceMeta({ ...limitedMemberTeam, hasLimit: false, remainingLimitCny: undefined, monthUsedCny: "0.00" })).toBe("不限额 · 团队池有余");
        expect(formatTeamBalanceMeta({ ...limitedMemberTeam, memberStatus: "frozen" })).toBe("成员权限已冻结");
        expect(formatTeamBalanceMeta({ ...ownerTeam, status: "disabled" })).toBe("团队空间已停用");
        expect(formatTeamBalanceMeta({ ...ownerTeam, status: "unknown" })).toBe("团队空间已停用");
        expect(formatPersonalBalanceMeta("66.80")).toBe("个人余额 ¥66.80");
    });

    test("detects team billing failure copy for switch-back action", () => {
        for (const msg of [
            "团队共享余额不足，请联系团队管理员充值",
            "已达到你在当前团队的消费限额（个人剩余限额 ¥0.00）",
            "当前团队共享余额不足或已达到个人团队消费限额",
            "你的团队成员权限已被冻结，请联系团队管理员",
            "该团队空间已停用，请联系管理员",
            "该团队已停用，无法继续扣费",
            "团队空间不存在或已解散",
            "当前 API Key 已绑定固定团队，无法切换",
            "你不是该团队的有效成员",
            "请联系团队管理员或切回个人空间后重试",
            "team_quota_insufficient",
            "team_member_limit_exceeded",
        ]) {
            expect(isTeamBillingFailureMessage(msg)).toBe(true);
        }
        expect(isTeamBillingFailureMessage("网络连接超时，请重试")).toBe(false);
        expect(teamSpaceInvalidReasonLabel("frozen")).toContain("冻结");
        expect(teamSpaceInvalidReasonLabel("disabled")).toContain("停用");
        expect(teamSpaceInvalidReasonLabel("removed")).toContain("不在");
    });
});
