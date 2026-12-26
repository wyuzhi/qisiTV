import { expect, test } from "bun:test";
import { AGENT_CLIENTS, buildAgentInstallationPrompt, getAgentClient } from "../src/lib/agent-setup";

test("agent instructions keep the requested order and distinguish the marketplace from stdio", () => {
    expect(AGENT_CLIENTS.slice(0, 2).map(client => client.id)).toEqual(["codex", "workbuddy"]);
    expect(new Set(AGENT_CLIENTS.map(item => item.id)).size).toBe(AGENT_CLIENTS.length);
    for (const client of AGENT_CLIENTS) {
        const prompt = buildAgentInstallationPrompt(client.id);
        expect(getAgentClient(client.id).label).toBe(client.label);
        expect(prompt).toContain("qisitv_pair");
        expect(prompt).toContain("pairingUrl");
        expect(prompt).toContain("不要调用任何收费生成接口");
        if (client.id !== "codex") expect(prompt).toContain("prepare.mjs --json");
    }
    expect(buildAgentInstallationPrompt("codex")).toContain("codex plugin add qisitv@qisitv");
    expect(buildAgentInstallationPrompt("antigravity")).toContain("agy mcp add qisitv-web --");
});

test("first-time setup limits the checkout and preserves an installed Codex marketplace", () => {
    const repo = "https://github.com/wyuzhi/qisiTV.git";
    for (const client of AGENT_CLIENTS) {
        const prompt = buildAgentInstallationPrompt(client.id);
        expect(prompt.match(/https:\/\/github\.com\/wyuzhi\/qisiTV\.git/g)).toHaveLength(1);
        if (client.id === "codex") {
            expect(prompt).toContain("codex plugin marketplace upgrade qisitv");
            expect(prompt).toContain(`codex plugin marketplace add ${repo} --ref main --sparse .agents/plugins --sparse plugins/qisitv`);
            expect(prompt).not.toContain("git clone");
            const recovery = prompt.split("仅当旧版市场升级超时")[1] ?? "";
            expect(recovery).toContain("[marketplaces.qisitv]");
            expect(recovery).toContain('sparse_paths = [".agents/plugins", "plugins/qisitv"]');
            expect(recovery).toContain("备份");
            expect(recovery).toContain("恢复");
            expect(recovery).toContain("不要移除");
            expect(recovery).not.toContain("marketplace remove");
        } else {
            const steps = [
                `git clone --depth 1 --filter=blob:none --no-checkout --branch main ${repo} qisitv-mcp`,
                'git -C qisitv-mcp sparse-checkout set --no-cone "plugins/qisitv/"',
                "git -C qisitv-mcp checkout main",
                "node plugins/qisitv/scripts/prepare.mjs --json",
            ];
            let last = -1;
            for (const step of steps) {
                const at = prompt.indexOf(step);
                expect(at).toBeGreaterThan(last);
                last = at;
            }
            expect(prompt).not.toContain("codex plugin");
        }
    }
});
