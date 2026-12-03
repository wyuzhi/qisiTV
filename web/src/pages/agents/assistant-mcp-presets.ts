import type {
    AssistantMcpApprovalPolicy,
    AssistantMcpTransport,
    AssistantMcpUpsertInput,
} from "@/services/api/assistant-mcp";

export type AssistantMcpGuidedField = {
    target: "env" | "header";
    key: string;
    label: string;
    placeholder: string;
    required?: boolean;
    secret?: boolean;
    hint?: string;
};

export type AssistantMcpInstallCommand = {
    label: string;
    command: string;
};

export type AssistantMcpPreset = {
    id: string;
    name: string;
    title: string;
    category: string;
    summary: string;
    description: string;
    transport: AssistantMcpTransport;
    command?: string;
    args?: string[];
    url?: string;
    timeoutSec: number;
    approvalPolicy: AssistantMcpApprovalPolicy;
    readOnlyTools: string[];
    defaultEnv?: Record<string, string>;
    installCommands?: AssistantMcpInstallCommand[];
    guidedFields: AssistantMcpGuidedField[];
    prerequisites: string[];
};

export const MCP_APPROVAL_POLICY_OPTIONS: {
    value: AssistantMcpApprovalPolicy;
    label: string;
    shortLabel: string;
    hint: string;
}[] = [
    {
        value: "ask_writes",
        label: "写操作需确认（推荐）",
        shortLabel: "写操作确认",
        hint: "仅自动放行「只读免确认白名单」内的查询工具；其余工具（不采信外部声明）调用前都会弹出确认卡。",
    },
    {
        value: "ask_all",
        label: "每次调用确认",
        shortLabel: "每次确认",
        hint: "每次调用该服务的工具前都弹出确认卡，适合含脚本执行的本机专业软件。",
    },
    {
        value: "trust",
        label: "本机信任",
        shortLabel: "本机信任",
        hint: "画布与完全访问模式下自动放行；只读模式下仍会拦截所有外部工具。",
    },
];

export function normalizeApprovalPolicy(value?: string | null): AssistantMcpApprovalPolicy {
    if (value === "ask_all" || value === "trust" || value === "ask_writes") {
        return value;
    }
    return "ask_writes";
}

export function approvalPolicyShortLabel(value?: string | null): string {
    const policy = normalizeApprovalPolicy(value);
    return MCP_APPROVAL_POLICY_OPTIONS.find((item) => item.value === policy)?.shortLabel || "写操作确认";
}

export function approvalPolicyHint(value?: string | null): string {
    const policy = normalizeApprovalPolicy(value);
    return MCP_APPROVAL_POLICY_OPTIONS.find((item) => item.value === policy)?.hint || "";
}

export const FEISHU_REVIEW_TOOLS_ARG = [
    "preset.default",
    "drive.v1.fileComment.list",
    "drive.v1.fileComment.get",
    "drive.v1.fileComment.create",
    "drive.v1.fileComment.patch",
    "drive.v1.fileCommentReply.list",
    "drive.v1.fileCommentReply.update",
].join(",");

export const FEISHU_REVIEW_READ_ONLY_TOOLS: string[] = [
    "bitable_v1_appTableField_list",
    "bitable_v1_appTableRecord_search",
    "bitable_v1_appTable_list",
    "contact_v3_user_batchGetId",
    "docx_builtin_search",
    "docx_v1_document_rawContent",
    "drive_v1_fileCommentReply_list",
    "drive_v1_fileComment_get",
    "drive_v1_fileComment_list",
    "im_v1_chatMembers_get",
    "im_v1_chat_list",
    "im_v1_message_list",
    "wiki_v1_node_search",
    "wiki_v2_space_getNode",
];

// Strictly read-only, non-prompting, window/app-scoped observation and diagnostic
// tools exposed by cua-driver (all verified readOnlyHint=true). Deliberately excludes
// check_permissions (can trigger macOS TCC dialogs), get_desktop_state (captures full
// display across unrelated windows), clipboard_read, page, browser_prepare,
// session/config mutations, and all GUI/browser input actions so every sensitive or
// write step requires explicit owner confirmation.
export const CUA_DRIVER_READ_ONLY_TOOLS: string[] = [
    "check_for_update",
    "get_agent_cursor_state",
    "get_browser_state",
    "get_config",
    "get_cursor_position",
    "get_guide",
    "get_recording_state",
    "get_screen_size",
    "get_session",
    "get_window_state",
    "health_report",
    "list_apps",
    "list_sessions",
    "list_windows",
    "parse_visual_regions",
    "verify_state",
    "zoom",
];

export const ASSISTANT_MCP_PRESETS: AssistantMcpPreset[] = [
    {
        id: "feishu-review",
        name: "feishu-review",
        title: "飞书文档 / 多维表格审片（官方 MCP）",
        category: "团队审片",
        summary: "读取飞书审片评论与多维表格镜头表，在画布改稿后经确认再回写飞书。",
        description: "飞书文档与多维表格审片（官方 MCP）",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@larksuiteoapi/lark-mcp", "mcp", "-t", FEISHU_REVIEW_TOOLS_ARG],
        timeoutSec: 45,
        approvalPolicy: "ask_writes",
        readOnlyTools: FEISHU_REVIEW_READ_ONLY_TOOLS,
        guidedFields: [
            {
                target: "env",
                key: "APP_ID",
                label: "App ID",
                placeholder: "例如 cli_xxx",
                required: true,
                secret: false,
                hint: "飞书开放平台自建应用的 App ID。",
            },
            {
                target: "env",
                key: "APP_SECRET",
                label: "App Secret",
                placeholder: "输入应用密钥",
                required: true,
                secret: true,
                hint: "仅本机加密保存，不回显密文。",
            },
            {
                target: "env",
                key: "LARK_DOMAIN",
                label: "Lark 域名（可选）",
                placeholder: "https://open.larksuite.com",
                required: false,
                secret: false,
                hint: "国际版 Lark 填 https://open.larksuite.com，国内飞书留空即可。",
            },
        ],
        prerequisites: [
            "在飞书开放平台创建自建应用，并开通云文档、评论与多维表格权限。",
            "填入 App ID 与 App Secret（直接复用 BeefTV 内置 Node / npx，免装环境）。",
            "保存后点击「管理 → 测试连接」验证工具列表是否可用。",
        ],
    },
    {
        id: "feishu-http",
        name: "feishu-http",
        title: "飞书 / 团队审片服务（自定义 HTTP MCP）",
        category: "团队审片",
        summary: "接入团队自建的 Streamable HTTP 审片或项目协作 MCP 网关。",
        description: "飞书或团队自建审片服务（Streamable HTTP MCP）",
        transport: "http",
        url: "",
        timeoutSec: 30,
        approvalPolicy: "ask_writes",
        readOnlyTools: [],
        guidedFields: [
            {
                target: "header",
                key: "Authorization",
                label: "Authorization 请求头（可选）",
                placeholder: "Bearer ...",
                required: false,
                secret: true,
                hint: "本机加密保存，不回显密文。",
            },
        ],
        prerequisites: [
            "准备团队自建的 Streamable HTTP MCP 网关地址（建议 HTTPS）。",
            "若服务端需要鉴权，填入 Authorization 请求头。",
            "保存后点击「管理 → 测试连接」验证鉴权与工具发现；如需放行特定只读查询，可在下方只读白名单中显式添加工具名。",
        ],
    },
    {
        id: "blender",
        name: "blender",
        title: "Blender 3D 预演与场景桥接",
        category: "3D / 后期",
        summary: "连接本机 Blender 场景做 3D 机位预演、参考图导入与渲染回收。",
        description: "Blender 3D 预演与场景桥接",
        transport: "stdio",
        command: "uvx",
        args: ["blender-mcp"],
        timeoutSec: 45,
        approvalPolicy: "ask_all",
        readOnlyTools: [],
        guidedFields: [
            {
                target: "env",
                key: "BLENDER_HOST",
                label: "BLENDER_HOST（可选）",
                placeholder: "localhost",
                required: false,
                secret: false,
                hint: "默认 localhost，本机连接通常留空即可。",
            },
            {
                target: "env",
                key: "BLENDER_PORT",
                label: "BLENDER_PORT（可选）",
                placeholder: "9876",
                required: false,
                secret: false,
                hint: "默认 9876，需与 Blender 插件监听端口一致。",
            },
        ],
        prerequisites: [
            "本机安装 uv（提供 uvx 命令；默认自动搜索 ~/.local/bin/uvx 等常见目录，若安装在自定义位置请在启动命令填写完整路径）。",
            "在 Blender 中启用 blender-mcp 插件并启动监听服务。",
            "由于 Blender MCP 支持执行 Python 脚本，默认设为「每次调用确认」。",
        ],
    },
    {
        id: "davinci-resolve",
        name: "davinci-resolve",
        title: "DaVinci Resolve 剪辑与调色交接",
        category: "3D / 后期",
        summary: "将 BeefTV 已确认分镜与成片交接给达芬奇精剪、调色并回收成片。",
        description: "DaVinci Resolve 剪辑与调色交接",
        transport: "stdio",
        command: "npx",
        args: ["-y", "davinci-resolve-mcp"],
        timeoutSec: 45,
        approvalPolicy: "ask_writes",
        readOnlyTools: [],
        guidedFields: [
            {
                target: "env",
                key: "RESOLVE_SCRIPT_API",
                label: "RESOLVE_SCRIPT_API（可选）",
                placeholder: "达芬奇脚本 API 目录路径",
                required: false,
                secret: false,
                hint: "自定义安装路径时填写，标准安装可留空。",
            },
            {
                target: "env",
                key: "RESOLVE_SCRIPT_LIB",
                label: "RESOLVE_SCRIPT_LIB（可选）",
                placeholder: "fusionscript 动态库路径",
                required: false,
                secret: false,
                hint: "自定义安装路径时填写，标准安装可留空。",
            },
        ],
        prerequisites: [
            "本机需先安装 Python 3.10+，并首次在终端执行一次 npx davinci-resolve-mcp setup 完成桥接初始化。",
            "打开 DaVinci Resolve Studio，在「偏好设置 → 系统 → 常规」中开启外部脚本「本地」模式。",
            "保存后点击「管理 → 测试连接」确认已连接到运行中的达芬奇。",
        ],
    },
    {
        id: "cua-driver",
        name: "cua-driver",
        title: "本机软件操控（Cua Driver）",
        category: "桌面操控",
        summary: "通过开源 Cua Driver 后台识别窗口控件树并操作剪映、AE、PS、Keynote 等无接口软件，读画面免打扰，写操作必经确认。",
        description: "本机软件后台观察与操控（MIT 开源 Cua Driver MCP）",
        transport: "stdio",
        command: "cua-driver",
        args: ["mcp", "--no-overlay"],
        timeoutSec: 45,
        approvalPolicy: "ask_writes",
        readOnlyTools: CUA_DRIVER_READ_ONLY_TOOLS,
        defaultEnv: {
            CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
        },
        installCommands: [
            {
                label: "macOS / Linux 一键安装",
                command: "curl -fsSL https://cua.ai/install.sh | sh",
            },
            {
                label: "Windows PowerShell 安装",
                command: "irm https://cua.ai/install.ps1 | iex",
            },
            {
                label: "macOS 权限引导（辅助功能与录屏）",
                command: "cua-driver permissions grant",
            },
        ],
        guidedFields: [],
        prerequisites: [
            "按需在终端运行下方对应系统的安装命令安装开源 cua-driver（独立按需组件，不增加 BeefTV 安装包体积）。",
            "macOS 首次使用需运行 cua-driver permissions grant 授权辅助功能与屏幕录制权限；系统权限仅归属 CuaDriver，不涉及 BeefTV 主程序。",
            "默认采用「写操作需确认」策略：读取软件/窗口列表、定向窗口画面、无打扰健康诊断与状态复核自动放行；全屏截图、权限弹窗、点击/输入/启动软件/剪贴板等操作均会弹出确认卡。",
            "保存后点击「管理 → 测试连接」验证本机守护进程与工具清单。",
        ],
    },
];

export function findMcpPreset(id: string | null | undefined): AssistantMcpPreset | undefined {
    if (!id) return undefined;
    return ASSISTANT_MCP_PRESETS.find((preset) => preset.id === id);
}

export function switchMcpDraftTransport<
    T extends {
        transport: AssistantMcpTransport;
        presetId: string | null;
        guidedValues: Record<string, string>;
        readOnlyToolsText: string;
    },
>(prev: T, nextTransport: AssistantMcpTransport): T {
    if (prev.transport === nextTransport) return prev;
    const preset = findMcpPreset(prev.presetId);
    const keepPreset = Boolean(preset && preset.transport === nextTransport);
    return {
        ...prev,
        transport: nextTransport,
        presetId: keepPreset ? prev.presetId : null,
        ...(keepPreset ? {} : { guidedValues: {}, readOnlyToolsText: "" }),
    };
}

export function parseReadOnlyToolsText(raw: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(/[\r\n,]+/)) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

export function parseMcpJsonSnippet(raw: string): AssistantMcpUpsertInput[] {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const container =
        parsed && typeof parsed.mcpServers === "object" && parsed.mcpServers !== null && !Array.isArray(parsed.mcpServers)
            ? (parsed.mcpServers as Record<string, unknown>)
            : parsed;
    if (!container || typeof container !== "object" || Array.isArray(container)) {
        throw new Error("请粘贴包含 mcpServers 对象的 JSON");
    }
    const items: AssistantMcpUpsertInput[] = [];
    for (const [name, entry] of Object.entries(container)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const cfg = entry as Record<string, unknown>;
        const hasUrl = typeof cfg.url === "string" && cfg.url.trim().length > 0;
        const hasCmd = typeof cfg.command === "string" && cfg.command.trim().length > 0;
        const transport: AssistantMcpTransport = hasUrl ? "http" : "stdio";
        if (!hasUrl && !hasCmd) {
            throw new Error(`服务 "${name}" 缺少 url 或 command`);
        }
        const env =
            cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
                ? Object.fromEntries(Object.entries(cfg.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]))
                : undefined;
        const headers =
            cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
                ? Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]))
                : undefined;
        const description = typeof cfg.description === "string" ? cfg.description.trim() : undefined;
        const approvalPolicy =
            typeof cfg.approvalPolicy === "string" && cfg.approvalPolicy.trim()
                ? (cfg.approvalPolicy.trim() as AssistantMcpApprovalPolicy)
                : undefined;
        const readOnlyTools = Array.isArray(cfg.readOnlyTools)
            ? parseReadOnlyToolsText(cfg.readOnlyTools.map((v) => String(v ?? "")).join("\n"))
            : [];
        items.push({
            name: name.trim(),
            ...(description ? { description } : {}),
            ...(approvalPolicy ? { approvalPolicy } : {}),
            readOnlyTools,
            transport,
            enabled: cfg.enabled === false ? false : true,
            ...(transport === "http"
                ? { url: String(cfg.url || "").trim(), headers }
                : {
                    command: String(cfg.command || "").trim(),
                    args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [],
                    cwd: typeof cfg.cwd === "string" ? cfg.cwd.trim() : undefined,
                    env,
                }),
            ...(typeof cfg.timeoutSec === "number" ? { timeoutSec: cfg.timeoutSec } : typeof cfg.timeout === "number" ? { timeoutSec: cfg.timeout } : {}),
        });
    }
    if (items.length === 0) {
        throw new Error("未在 JSON 中找到有效的 MCP 服务配置");
    }
    return items;
}
