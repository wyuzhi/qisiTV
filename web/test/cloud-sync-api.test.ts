import { beforeEach, describe, expect, it } from "bun:test";

import {
    getCachedCloudSyncAvailability,
    resetCloudSyncAvailabilityCache,
    resolveCloudSyncAvailability,
} from "../src/components/cloud-sync/use-cloud-sync-available";
import {
    cloudSyncStateMeta,
    formatCloudSyncBytes,
    resolveCloudSyncSpaceBadge,
    shouldShowCloudSyncSpaceSwitcher,
    type CloudSyncState,
    type CloudSyncStatus,
} from "../src/services/api/cloud-sync";

function makeStatus(overrides: Partial<CloudSyncStatus> = {}): CloudSyncStatus {
    return {
        connected: true,
        enabled: true,
        user_id: "1",
        username: "beta",
        used_bytes: 0,
        quota_bytes: 1024 * 1024 * 1024,
        canvas_count: 0,
        blob_count: 0,
        max_blob_bytes: 500 * 1024 * 1024,
        device_name: "Mac",
        local_synced_count: 0,
        ...overrides,
    };
}

describe("cloud-sync formatting and status helpers", () => {
    beforeEach(() => {
        resetCloudSyncAvailabilityCache();
    });

    it("formats byte sizes consistently", () => {
        expect(formatCloudSyncBytes(0)).toBe("0 B");
        expect(formatCloudSyncBytes(-5)).toBe("0 B");
        expect(formatCloudSyncBytes(512)).toBe("512 B");
        expect(formatCloudSyncBytes(1536)).toBe("1.5 KB");
        expect(formatCloudSyncBytes(10 * 1024 * 1024)).toBe("10 MB");
        expect(formatCloudSyncBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
    });

    it("maps all cloud sync states to user-facing Chinese labels", () => {
        const states: CloudSyncState[] = ["synced", "ahead", "behind", "diverged", "local_only", "cloud_only"];
        for (const state of states) {
            const meta = cloudSyncStateMeta(state);
            expect(meta.label.length).toBeGreaterThan(0);
            expect(["success", "info", "warning", "neutral"]).toContain(meta.tone);
        }
        expect(cloudSyncStateMeta("synced")).toEqual({ label: "已同步", tone: "success" });
        expect(cloudSyncStateMeta("diverged")).toEqual({ label: "双端均有改动", tone: "warning" });
    });

    it("gates cloud sync button visibility cleanly by connection, beta allowlist, cache, and account switch", async () => {
        let calls = 0;
        let clock = 1_000;
        const now = () => clock;

        // Disconnected user: returns false with zero network calls.
        expect(await resolveCloudSyncAvailability("", async () => {
            calls++;
            return makeStatus();
        }, now)).toBe(false);
        expect(calls).toBe(0);

        // Allowlisted beta user: returns true and caches for TTL.
        const enabledFetcher = async () => {
            calls++;
            return makeStatus({ connected: true, enabled: true });
        };
        expect(await resolveCloudSyncAvailability("u1:refA", enabledFetcher, now)).toBe(true);
        expect(getCachedCloudSyncAvailability("u1:refA", now)).toBe(true);
        expect(await resolveCloudSyncAvailability("u1:refA", enabledFetcher, now)).toBe(true);
        expect(calls).toBe(1);

        // Switching to a non-allowlisted user invalidates cache and hides entry.
        const disabledFetcher = async () => {
            calls++;
            return makeStatus({ connected: true, enabled: false });
        };
        expect(await resolveCloudSyncAvailability("u3:refB", disabledFetcher, now)).toBe(false);
        expect(getCachedCloudSyncAvailability("u3:refB", now)).toBe(false);
        expect(calls).toBe(2);

        // After TTL expiry, availability refreshes (e.g. GA rollout removes allowlist).
        clock += 61_000;
        expect(getCachedCloudSyncAvailability("u3:refB", now)).toBeNull();
        expect(await resolveCloudSyncAvailability("u3:refB", enabledFetcher, now)).toBe(true);
        expect(calls).toBe(3);

        // Transient fetch failure fails closed without poisoning cache.
        resetCloudSyncAvailabilityCache();
        expect(await resolveCloudSyncAvailability("u1:refA", async () => {
            calls++;
            throw new Error("network blink");
        }, now)).toBe(false);
        expect(getCachedCloudSyncAvailability("u1:refA", now)).toBeNull();
    });

    it("hides space switcher for solo users and reveals it only when >=2 spaces exist", () => {
        expect(shouldShowCloudSyncSpaceSwitcher(null)).toBe(false);
        expect(shouldShowCloudSyncSpaceSwitcher(makeStatus({ spaces: [] }))).toBe(false);
        expect(
            shouldShowCloudSyncSpaceSwitcher(
                makeStatus({
                    spaces: [
                        {
                            space_type: "personal",
                            team_id: "",
                            name: "个人空间",
                            plan_code: "free",
                            plan_name: "Free",
                            plan_status: "active",
                            quota_bytes: 1024 ** 3,
                            used_bytes: 0,
                            monthly_download_limit_bytes: 5 * 1024 ** 3,
                            monthly_download_used_bytes: 0,
                            canvas_count: 1,
                            can_write: true,
                            can_purge_trash: true,
                        },
                    ],
                }),
            ),
        ).toBe(false);
        expect(
            shouldShowCloudSyncSpaceSwitcher(
                makeStatus({
                    spaces: [
                        {
                            space_type: "personal",
                            team_id: "",
                            name: "个人空间",
                            plan_code: "pro",
                            plan_name: "Pro",
                            plan_status: "active",
                            quota_bytes: 50 * 1024 ** 3,
                            used_bytes: 0,
                            monthly_download_limit_bytes: 100 * 1024 ** 3,
                            monthly_download_used_bytes: 0,
                            canvas_count: 2,
                            can_write: true,
                            can_purge_trash: true,
                        },
                        {
                            space_type: "team",
                            team_id: "team_abc",
                            name: "Studio 创作组",
                            plan_code: "studio",
                            plan_name: "Studio",
                            plan_status: "active",
                            quota_bytes: 200 * 1024 ** 3,
                            used_bytes: 1024 ** 3,
                            monthly_download_limit_bytes: 1024 ** 4,
                            monthly_download_used_bytes: 0,
                            canvas_count: 4,
                            can_write: true,
                            can_purge_trash: true,
                        },
                    ],
                }),
            ),
        ).toBe(true);
    });

    it("formats personal and team plan badges clearly", () => {
        expect(resolveCloudSyncSpaceBadge(makeStatus({ space_type: "personal", plan_code: "pro" }))).toBe("Pro · 个人空间");
        expect(resolveCloudSyncSpaceBadge(makeStatus({ space_type: "team", plan_code: "studio" }))).toBe("Studio · 团队空间");
        expect(resolveCloudSyncSpaceBadge(makeStatus({}))).toBe("个人多设备同步");
    });
});
