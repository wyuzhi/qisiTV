import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { assistantActionLabel, assistantLifecycleText } from "@/pages/canvas/canvas-assistant-copy";
import { CanvasAssistantMcpVisuals, extractToolVisualTiles } from "@/pages/canvas/canvas-assistant-mcp-visuals";
import { applyHistoryActiveTurn, clearRunPendingDraft, createCanvasRun } from "@/pages/canvas/canvas-assistant-recovery";
import type { AgentToolCall, AssistantHistory } from "@/services/api/agent-assistant";

const TINY_PNG_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Canvas Assistant External MCP Visuals & Labels", () => {
    test("maps cua-driver and generic external MCP tool names to user-facing labels instead of 画布 fallback", () => {
        expect(assistantActionLabel("mcp__cua_driver__list_apps")).toBe("查看本机软件");
        expect(assistantActionLabel("mcp__cua_driver__list_windows")).toBe("查找外部软件窗口");
        expect(assistantActionLabel("mcp__cua_driver__get_window_state")).toBe("查看外部软件画面");
        expect(assistantActionLabel("mcp__cua_driver__run_steps")).toBe("执行外部软件操作步骤");
        expect(assistantActionLabel("mcp__cua_driver__click")).toBe("操作外部软件界面");
        expect(assistantActionLabel("mcp__cua_driver__launch_app")).toBe("后台打开外部软件");
        expect(assistantActionLabel("mcp__feishu_review__drive_v1_fileComment_list")).toBe("调用外部工具");

        expect(assistantLifecycleText({ phase: "tool", toolName: "mcp__cua_driver__get_window_state" })).toBe("正在查看外部软件画面。");
        expect(assistantLifecycleText({ phase: "tool_end", toolName: "mcp__cua_driver__get_window_state", success: true })).toBe("已完成查看外部软件画面，正在继续制作。");
        expect(assistantLifecycleText({ phase: "tool", toolName: "mcp__blender__get_scene_info" })).toBe("正在调用外部工具。");
    });

    test("extracts and renders safe preview thumbnails while filtering out failed calls and SVG URLs", () => {
        const calls: AgentToolCall[] = [
            {
                toolCallId: "c1",
                tool: "mcp__cua_driver__get_window_state",
                label: "cua-driver/get_window_state",
                isError: false,
                ms: 180,
                previewImages: [
                    { dataUrl: TINY_PNG_URL, mimeType: "image/png", width: 640, height: 360 },
                    { dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", mimeType: "image/svg+xml" },
                ],
            },
            {
                toolCallId: "c2",
                tool: "mcp__cua_driver__get_window_state",
                isError: true,
                previewImages: [{ dataUrl: TINY_PNG_URL, mimeType: "image/png" }],
            },
        ];

        const tiles = extractToolVisualTiles(calls);
        expect(tiles).toHaveLength(1);
        expect(tiles[0]?.actionLabel).toBe("查看外部软件画面");
        expect(tiles[0]?.sourceLabel).toBe("cua-driver/get_window_state");

        const html = renderToStaticMarkup(<CanvasAssistantMcpVisuals calls={calls} />);
        expect(html).toContain("外部软件画面");
        expect(html).toContain("已捕捉 1 帧");
        expect(html).toContain("cua-driver/get_window_state");
        expect(html).not.toContain("image/svg+xml");
    });

    test("hydrates and clears live toolPreviews across active history recovery", () => {
        const run = createCanvasRun();
        const history: AssistantHistory = {
            sessionId: "durable:11111111-1111-4111-8111-111111111111",
            turns: [],
            active: {
                turnId: "t1",
                userText: "检查 Blender 窗口",
                selectedNodeIds: [],
                createdAt: "2026-12-03T07:00:00Z",
                status: "running",
                toolPreviews: [
                    {
                        toolCallId: "c1",
                        tool: "mcp__cua_driver__get_window_state",
                        label: "cua-driver/get_window_state",
                        previewImages: [{ dataUrl: TINY_PNG_URL, mimeType: "image/png" }],
                    },
                ],
            },
        };

        applyHistoryActiveTurn(run, history, history.sessionId);
        expect(run.toolPreviews).toHaveLength(1);

        // Next active turn without toolPreviews must clear stale previews from prior turn.
        applyHistoryActiveTurn(run, {
            ...history,
            active: {
                turnId: "t2",
                userText: "继续下一轮",
                selectedNodeIds: [],
                createdAt: "2026-12-03T07:05:00Z",
                status: "running",
            },
        }, history.sessionId);
        expect(run.toolPreviews).toEqual([]);

        applyHistoryActiveTurn(run, history, history.sessionId);
        expect(run.toolPreviews).toHaveLength(1);
        clearRunPendingDraft(run);
        expect(run.toolPreviews).toEqual([]);
    });
});
