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
