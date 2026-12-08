import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readStyleSheet } from "./helpers/app-styles";

test("settings page focuses on channel and model configuration", () => {
    const source = readFileSync(resolve(import.meta.dir, "../src/pages/settings/index.tsx"), "utf8");
    const shared = readFileSync(resolve(import.meta.dir, "../src/components/account-settings/account-settings-modal.tsx"), "utf8");
    expect(source).not.toContain("创作偏好");
    expect(source).not.toContain("配置默认模型、生成参数和素材存储。");
    expect(source).not.toContain("音频默认值");
    expect(source).not.toContain("音频指令");
    expect(source).not.toContain("默认音频指令");
    expect(source).toContain("SettingsWorkspaceContent");
    expect(shared).toContain("ChannelSettingsPane");
    expect(shared).toContain("ModelDefaultGrid");
});

test("preference blocks keep a visible gap from neighboring surfaces", () => {
    const css = readStyleSheet("../src/styles/globals.css");
    expect(css).toContain(".settings-preference-heading { margin-bottom: var(--space-5); }");
    expect(css).toContain(".app-user-workspace.settings-page .settings-preference-block {\n    padding: 20px 20px 12px;");
});
