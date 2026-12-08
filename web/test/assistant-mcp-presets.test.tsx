import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AssistantMcpPresetGuide, AssistantMcpPresetPicker } from "@/pages/agents/assistant-mcp-preset-picker";
import {
    ASSISTANT_MCP_PRESETS,
    CUA_DRIVER_READ_ONLY_TOOLS,
    FEISHU_REVIEW_READ_ONLY_TOOLS,
    approvalPolicyShortLabel,
    findMcpPreset,
    parseMcpJsonSnippet,
    parseReadOnlyToolsText,
    switchMcpDraftTransport,
} from "@/pages/agents/assistant-mcp-presets";
import * as agentAssistantApi from "@/services/api/agent-assistant";
import {
    reloadAssistantMcpServers,
    saveAssistantMcpServer,
    testAssistantMcpServer,
} from "@/services/api/assistant-mcp";
import { http } from "@/services/api/request";

describe("Assistant MCP Presets & Guided Setup", () => {
    const spies: Array<{ mockRestore: () => void }> = [];

    afterEach(() => {
        while (spies.length > 0) {
            spies.pop()?.mockRestore();
        }
    });

    test("包含飞书官方/HTTP、Blender、DaVinci Resolve 与 Cua Driver 五个专业预设、精确评论工具及只读白名单", () => {
        expect(ASSISTANT_MCP_PRESETS.map((p) => p.id)).toEqual([
            "feishu-review",
            "feishu-http",
            "blender",
            "davinci-resolve",
            "cua-driver",
        ]);

        const feishu = findMcpPreset("feishu-review")!;
        expect(feishu.transport).toBe("stdio");
        expect(feishu.command).toBe("npx");
        expect(feishu.args?.slice(0, 4)).toEqual(["-y", "@larksuiteoapi/lark-mcp", "mcp", "-t"]);
        const toolsFlag = feishu.args?.[4] || "";
        for (const requiredTool of [
            "preset.default",
            "drive.v1.fileComment.list",
            "drive.v1.fileComment.get",
            "drive.v1.fileComment.create",
            "drive.v1.fileComment.patch",
            "drive.v1.fileCommentReply.list",
            "drive.v1.fileCommentReply.update",
        ]) {
            expect(toolsFlag.split(",")).toContain(requiredTool);
        }
        expect(feishu.approvalPolicy).toBe("ask_writes");
        expect(feishu.readOnlyTools).toEqual(FEISHU_REVIEW_READ_ONLY_TOOLS);
        expect(feishu.readOnlyTools).toContain("drive_v1_fileComment_list");
        expect(feishu.readOnlyTools).toContain("drive_v1_fileComment_get");
        expect(feishu.readOnlyTools).toContain("drive_v1_fileCommentReply_list");
        expect(feishu.readOnlyTools).toContain("docx_v1_document_rawContent");
        expect(feishu.readOnlyTools).toContain("bitable_v1_appTableRecord_search");
        // Write tools must NEVER be in readOnlyTools.
        expect(feishu.readOnlyTools).not.toContain("drive_v1_fileComment_create");
        expect(feishu.readOnlyTools).not.toContain("drive_v1_fileComment_patch");
        expect(feishu.readOnlyTools).not.toContain("drive_v1_fileCommentReply_update");
        expect(feishu.readOnlyTools).not.toContain("bitable_v1_appTableRecord_update");
        expect(feishu.timeoutSec).toBe(45);
        expect(feishu.guidedFields.map((f) => f.key)).toEqual(["APP_ID", "APP_SECRET", "LARK_DOMAIN"]);
        expect(feishu.guidedFields.find((f) => f.key === "APP_SECRET")?.secret).toBe(true);
        expect(feishu.prerequisites.length).toBeGreaterThanOrEqual(3);

        const feishuHttp = findMcpPreset("feishu-http")!;
        expect(feishuHttp.transport).toBe("http");
        expect(feishuHttp.approvalPolicy).toBe("ask_writes");
        expect(feishuHttp.readOnlyTools).toEqual([]);
        expect(feishuHttp.guidedFields[0]).toMatchObject({ target: "header", key: "Authorization", secret: true });

        const blender = findMcpPreset("blender")!;
        expect(blender.transport).toBe("stdio");
        expect(blender.command).toBe("uvx");
        expect(blender.args).toEqual(["blender-mcp"]);
        expect(blender.approvalPolicy).toBe("ask_all");
        expect(blender.readOnlyTools).toEqual([]);
        expect(blender.prerequisites.join(" ")).toContain("~/.local/bin/uvx");

        const resolve = findMcpPreset("davinci-resolve")!;
        expect(resolve.transport).toBe("stdio");
        expect(resolve.command).toBe("npx");
        expect(resolve.args).toEqual(["-y", "davinci-resolve-mcp"]);
        expect(resolve.approvalPolicy).toBe("ask_writes");
        expect(resolve.readOnlyTools).toEqual([]);
        expect(resolve.guidedFields.map((f) => f.key)).toEqual(["RESOLVE_SCRIPT_API", "RESOLVE_SCRIPT_LIB"]);
        expect(resolve.prerequisites.join(" ")).toContain("Python 3.10+");
        expect(resolve.prerequisites.join(" ")).toContain("npx davinci-resolve-mcp setup");

        const cua = findMcpPreset("cua-driver")!;
        expect(cua.transport).toBe("stdio");
        expect(cua.command).toBe("cua-driver");
        expect(cua.args).toEqual(["mcp", "--no-overlay"]);
        expect(cua.approvalPolicy).toBe("ask_writes");
        expect(cua.defaultEnv).toEqual({ CUA_DRIVER_RS_TELEMETRY_ENABLED: "0" });
        expect(cua.readOnlyTools).toEqual(CUA_DRIVER_READ_ONLY_TOOLS);
        expect(cua.readOnlyTools).toContain("list_apps");
        expect(cua.readOnlyTools).toContain("list_windows");
        expect(cua.readOnlyTools).toContain("get_window_state");
        expect(cua.readOnlyTools).toContain("verify_state");
        for (const blockedTool of [
            "click",
            "double_click",
            "type_text",
            "set_value",
            "hotkey",
            "invoke_menu",
            "run_steps",
            "run_script",
            "launch_app",
            "kill_app",
            "clipboard_read",
            "clipboard_write",
            "browser_prepare",
            "browser_navigate",
            "browser_click",
            "page",
            "start_session",
            "check_permissions",
            "get_desktop_state",
        ]) {
            expect(cua.readOnlyTools).not.toContain(blockedTool);
        }
        expect(cua.installCommands?.map((item) => item.command)).toEqual([
            "curl -fsSL https://cua.ai/install.sh | sh",
            "irm https://cua.ai/install.ps1 | iex",
            "cua-driver permissions grant",
        ]);
        const cuaGuideHtml = renderToStaticMarkup(
            <AssistantMcpPresetGuide preset={cua} values={{}} onChangeValue={() => {}} />,
        );
        expect(cuaGuideHtml).toContain("https://cua.ai/install.sh");
        expect(cuaGuideHtml).toContain("cua-driver permissions grant");
    });

    test("parseMcpJsonSnippet 与 parseReadOnlyToolsText 保留 description、approvalPolicy 与 readOnlyTools", () => {
        expect(parseReadOnlyToolsText(" a_read, b_read \n a_read \n\n c_read ")).toEqual([
            "a_read",
            "b_read",
            "c_read",
        ]);
        const items = parseMcpJsonSnippet(JSON.stringify({
            mcpServers: {
                "team-review": {
                    description: "团队审片服务",
                    approvalPolicy: "ask_all",
                    readOnlyTools: ["list_comments", "list_comments", "get_doc"],
                    url: "https://mcp.example.com/review",
                    headers: { Authorization: "Bearer demo" },
                    timeoutSec: 45,
                },
            },
        }));
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            name: "team-review",
            description: "团队审片服务",
            approvalPolicy: "ask_all",
            readOnlyTools: ["list_comments", "get_doc"],
            transport: "http",
            url: "https://mcp.example.com/review",
            timeoutSec: 45,
        });
    });

    test("AssistantMcpPresetPicker 使用语义化 ul/li/button 且不覆盖 button 原生 ARIA role", () => {
        const pickerHtml = renderToStaticMarkup(<AssistantMcpPresetPicker onSelect={() => {}} />);
        expect(pickerHtml).toContain("<ul ");
        expect(pickerHtml).toContain("<li><button ");
        expect(pickerHtml).not.toContain('role="listitem"');
        expect(pickerHtml).toContain("飞书文档 / 多维表格审片");
        expect(pickerHtml).toContain("Blender 3D 预演与场景桥接");
        expect(pickerHtml).toContain("DaVinci Resolve 剪辑与调色交接");
        expect(pickerHtml).toContain(approvalPolicyShortLabel("ask_writes"));
        expect(pickerHtml).toContain(approvalPolicyShortLabel("ask_all"));

        const feishu = findMcpPreset("feishu-review")!;
        const guideHtml = renderToStaticMarkup(
            <AssistantMcpPresetGuide
                preset={feishu}
                values={{ APP_ID: "cli_demo" }}
                onChangeValue={() => {}}
            />,
        );
        expect(guideHtml).toContain("准备清单");
        expect(guideHtml).toContain("App ID");
        expect(guideHtml).toContain("App Secret");
        expect(guideHtml).toContain("Lark 域名（可选）");
        expect(guideHtml).toContain("cli_demo");
    });

    test("save / reload / test MCP API 显式传递充足超时，避免被默认 4s 请求超时截断", async () => {
        spies.push(spyOn(agentAssistantApi, "ensureAgentUiSession").mockResolvedValue("ui-session-demo"));
        const putSpy = spyOn(http, "put").mockResolvedValue({ server: { name: "feishu" } } as never);
        const postSpy = spyOn(http, "post").mockResolvedValue({ ok: true, state: "connected", toolCount: 1, tools: [] } as never);
        spies.push(putSpy, postSpy);

        await saveAssistantMcpServer({ name: "feishu", transport: "stdio", command: "npx", readOnlyTools: ["list_comments"] });
        expect(putSpy).toHaveBeenCalledTimes(1);
        expect((putSpy.mock.calls[0]?.[2] as { timeout?: number })?.timeout).toBe(30_000);

        await reloadAssistantMcpServers();
        expect((postSpy.mock.calls[0]?.[2] as { timeout?: number })?.timeout).toBe(35_000);

        await testAssistantMcpServer("feishu");
        expect((postSpy.mock.calls[1]?.[2] as { timeout?: number })?.timeout).toBe(95_000);
    });

    test("切换连接方式会清空原预设的 readOnlyTools 白名单，JSON 导入缺省 readOnlyTools 时显式置空", () => {
        const feishu = findMcpPreset("feishu-review")!;
        const switched = switchMcpDraftTransport(
            {
                transport: "stdio",
                presetId: feishu.id,
                guidedValues: { APP_ID: "cli_123" },
                readOnlyToolsText: feishu.readOnlyTools.join("\n"),
            },
            "http",
        );
        expect(switched.transport).toBe("http");
        expect(switched.presetId).toBeNull();
        expect(switched.guidedValues).toEqual({});
        expect(parseReadOnlyToolsText(switched.readOnlyToolsText)).toEqual([]);

        const imported = parseMcpJsonSnippet(JSON.stringify({
            mcpServers: {
                customHttp: { url: "https://mcp.example.com/v1" },
            },
        }));
        expect(imported[0]?.readOnlyTools).toEqual([]);
    });
});
