import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CloudSyncPreferencesStrip } from "@/components/cloud-sync/CloudSyncPreferencesStrip";
import type { CloudSyncPreferencesStatus } from "@/services/api/cloud-sync";

describe("CloudSyncPreferencesStrip", () => {
    it("renders clear allowlist scope, synced metadata, and push/pull controls", () => {
        const status: CloudSyncPreferencesStatus = {
            connected: true,
            syncState: "behind",
            localHash: "aaa",
            cloudExists: true,
            cloudRevision: 4,
            cloudHash: "bbb",
            lastSyncedRevision: 3,
            lastDeviceName: "Mac Studio",
            cloudUpdatedAt: "2026-12-13T09:00:00Z",
            hasInstructions: true,
            promptCount: 5,
        };
        const html = renderToStaticMarkup(
            createElement(CloudSyncPreferencesStrip, {
                visible: true,
                initialStatus: status,
            }),
        );
        expect(html).toContain('data-testid="cloud-sync-preferences-strip"');
        expect(html).toContain("个人偏好与助手指令");
        expect(html).toContain("云端有新版本");
        expect(html).toContain("含 AGENTS.md");
        expect(html).toContain("5 条指令");
        expect(html).toContain("密钥、代理与本地路径仅留本机");
        expect(html).toContain("画布同步会自动附带你的私人助手会话");
        expect(html).toContain("云端 v4");
        expect(html).toContain("Mac Studio");
        expect(html).toContain("上传偏好");
        expect(html).toContain("拉取偏好");
    });

    it("returns empty markup when hidden", () => {
        const html = renderToStaticMarkup(
            createElement(CloudSyncPreferencesStrip, { visible: false }),
        );
        expect(html).toBe("");
    });
});
