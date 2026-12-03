import { useQuery } from "@tanstack/react-query";
import { App, Button, Input, InputNumber, Popconfirm, Radio, Select, Switch, Tag } from "antd";
import { Plus, Plug, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";

import { TableSurface } from "@/components/layout/workspace-page";
import { StatusBadge } from "@/components/ui/base/badges";
import { DetailDrawer } from "@/components/ui/product/app-drawer";
import { createClientId } from "@/lib/client-id";
import {
    deleteAssistantMcpServer,
    listAssistantMcpServers,
    reloadAssistantMcpServers,
    saveAssistantMcpServer,
    testAssistantMcpServer,
    toggleAssistantMcpServer,
    type AssistantMcpApprovalPolicy,
    type AssistantMcpRuntimeStatus,
    type AssistantMcpServerView,
    type AssistantMcpTestResult,
    type AssistantMcpTransport,
    type AssistantMcpUpsertInput,
} from "@/services/api/assistant-mcp";
import { isAssistantSettingsUnavailableError } from "@/services/api/assistant-settings";
import { ApiError } from "@/services/api/request";

import {
    AssistantMcpPresetGuide,
    AssistantMcpPresetPicker,
    AssistantMcpSecretKeyValueField,
    type SecretKeyValueRow,
} from "./assistant-mcp-preset-picker";
import {
    MCP_APPROVAL_POLICY_OPTIONS,
    approvalPolicyHint,
    approvalPolicyShortLabel,
    findMcpPreset,
    normalizeApprovalPolicy,
    parseMcpJsonSnippet,
    parseReadOnlyToolsText,
    switchMcpDraftTransport,
    type AssistantMcpPreset,
} from "./assistant-mcp-presets";

const ASSISTANT_MCP_QUERY_KEY = ["assistant-mcp-servers"] as const;

type FormDraft = {
    isEdit: boolean;
    presetId: string | null;
    name: string;
    description: string;
    approvalPolicy: AssistantMcpApprovalPolicy;
    readOnlyToolsText: string;
    transport: AssistantMcpTransport;
    enabled: boolean;
    command: string;
    argsText: string;
    cwd: string;
    url: string;
    timeoutSec: number;
    guidedValues: Record<string, string>;
    existingEnvKeys: string[];
    removedEnvKeys: string[];
    newEnv: SecretKeyValueRow[];
    existingHeaderKeys: string[];
    removedHeaderKeys: string[];
    newHeaders: SecretKeyValueRow[];
};

function makeEmptyDraft(): FormDraft {
    return {
        isEdit: false,
        presetId: null,
        name: "",
        description: "",
        approvalPolicy: "ask_writes",
        readOnlyToolsText: "",
        transport: "http",
        enabled: true,
        command: "",
        argsText: "",
        cwd: "",
        url: "",
        timeoutSec: 30,
        guidedValues: {},
        existingEnvKeys: [],
        removedEnvKeys: [],
        newEnv: [],
        existingHeaderKeys: [],
        removedHeaderKeys: [],
        newHeaders: [],
    };
}

function draftFromPreset(preset: AssistantMcpPreset): FormDraft {
    const newEnv: SecretKeyValueRow[] = Object.entries(preset.defaultEnv || {}).map(([key, value]) => ({
        id: createClientId(),
        key,
        value,
    }));
    return {
        ...makeEmptyDraft(),
        presetId: preset.id,
        name: preset.name,
        description: preset.description,
        approvalPolicy: preset.approvalPolicy,
        readOnlyToolsText: preset.readOnlyTools.join("\n"),
        transport: preset.transport,
        command: preset.command || "",
        argsText: (preset.args || []).join("\n"),
        url: preset.url || "",
        timeoutSec: preset.timeoutSec,
        newEnv,
    };
}

function draftFromServer(server: AssistantMcpServerView): FormDraft {
    return {
        isEdit: true,
        presetId: null,
        name: server.name,
        description: server.description || "",
        approvalPolicy: normalizeApprovalPolicy(server.approvalPolicy),
        readOnlyToolsText: (server.readOnlyTools || []).join("\n"),
        transport: server.transport,
        enabled: server.enabled,
        command: server.command || "",
        argsText: (server.args || []).join("\n"),
        cwd: server.cwd || "",
        url: server.url || "",
        timeoutSec: server.timeoutSec || 30,
        guidedValues: {},
        existingEnvKeys: server.envKeys || [],
        removedEnvKeys: [],
        newEnv: [],
        existingHeaderKeys: server.headerKeys || [],
        removedHeaderKeys: [],
        newHeaders: [],
    };
}

function serverStatusBadge(server: AssistantMcpServerView, runtimeAvailable: boolean, status?: AssistantMcpRuntimeStatus) {
    if (!server.enabled) return { label: "已停用", tone: "neutral" as const };
    if (!runtimeAvailable) return { label: "打开助手后连接", tone: "neutral" as const };
    if (!status) return { label: "待连接", tone: "neutral" as const };
    if (status.state === "connected") {
        return { label: `已连接 · ${status.toolCount} 个工具`, tone: "success" as const };
    }
    return { label: "连接失败", tone: "error" as const };
}

export function AssistantMcpSection() {
    const { message } = App.useApp();
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [mode, setMode] = useState<"preset" | "form" | "json">("preset");
    const [draft, setDraft] = useState<FormDraft>(makeEmptyDraft);
    const [jsonText, setJsonText] = useState("");
    const [saving, setSaving] = useState(false);
    const [reloading, setReloading] = useState(false);
    const [togglingName, setTogglingName] = useState("");
    const [testingName, setTestingName] = useState("");
    const [deletingName, setDeletingName] = useState("");
    const [testResult, setTestResult] = useState<AssistantMcpTestResult | null>(null);

    const query = useQuery({
        queryKey: ASSISTANT_MCP_QUERY_KEY,
        queryFn: ({ signal }) => listAssistantMcpServers(signal),
        retry: false,
        refetchInterval: 8000,
    });

    if (query.error && (isAssistantSettingsUnavailableError(query.error) || (query.error instanceof ApiError && query.error.status === 404))) {
        return null;
    }

    const servers = query.data?.servers || [];
    const runtimeAvailable = Boolean(query.data?.runtimeAvailable);
    const runtimeMap = query.data?.runtime || {};

    const openCreate = () => {
        setDraft(makeEmptyDraft());
        setMode("preset");
        setJsonText("");
        setTestResult(null);
        setDrawerOpen(true);
    };

    const openEdit = (server: AssistantMcpServerView) => {
        setDraft(draftFromServer(server));
        setMode("form");
        setTestResult(null);
        setDrawerOpen(true);
    };

    const handleSelectPreset = (preset: AssistantMcpPreset) => {
        setDraft(draftFromPreset(preset));
        setMode("form");
    };

    const handleToggle = async (server: AssistantMcpServerView, enabled: boolean) => {
        setTogglingName(server.name);
        try {
            await toggleAssistantMcpServer(server.name, enabled);
            message.success(enabled ? `已启用 ${server.name}` : `已停用 ${server.name}`);
            await query.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "切换状态失败");
        } finally {
            setTogglingName("");
        }
    };

    const handleReload = async () => {
        setReloading(true);
        try {
            await reloadAssistantMcpServers();
            message.success("已重新连接外部 MCP");
            await query.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重新连接失败");
        } finally {
            setReloading(false);
        }
    };

    const handleTest = async (name: string) => {
        setTestingName(name);
        setTestResult(null);
        try {
            const res = await testAssistantMcpServer(name);
            setTestResult(res);
            if (res.ok) {
                message.success(`${name} 连接成功，发现 ${res.toolCount} 个工具`);
            } else {
                message.error(res.error || `${name} 连接失败`);
            }
            await query.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "测试连接失败");
        } finally {
            setTestingName("");
        }
    };

    const handleDelete = async (name: string) => {
        setDeletingName(name);
        try {
            await deleteAssistantMcpServer(name);
            message.success(`已删除 ${name}`);
            setDrawerOpen(false);
            await query.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        } finally {
            setDeletingName("");
        }
    };

    const matchedPreset = !draft.isEdit ? findMcpPreset(draft.presetId) : undefined;
    const activePreset = matchedPreset && matchedPreset.transport === draft.transport ? matchedPreset : undefined;
    const parsedReadOnlyTools = parseReadOnlyToolsText(draft.readOnlyToolsText);

    const handleSaveForm = async () => {
        const name = draft.name.trim();
        if (!name) {
            message.error("请填写服务名称");
            return;
        }
        if (draft.transport === "http" && !draft.url.trim()) {
            message.error("请填写服务地址");
            return;
        }
        if (draft.transport === "stdio" && !draft.command.trim()) {
            message.error("请填写启动命令");
            return;
        }
        const env: Record<string, string> = {};
        const headers: Record<string, string> = {};
        if (activePreset) {
            for (const field of activePreset.guidedFields) {
                const rawVal = (draft.guidedValues[field.key] ?? "").trim();
                const alreadySaved = field.target === "env"
                    ? draft.existingEnvKeys.includes(field.key) && !draft.removedEnvKeys.includes(field.key)
                    : draft.existingHeaderKeys.includes(field.key) && !draft.removedHeaderKeys.includes(field.key);
                if (field.required && !rawVal && !alreadySaved) {
                    message.error(`请填写 ${field.label}`);
                    return;
                }
                if (rawVal) {
                    if (field.target === "env") env[field.key] = rawVal;
                    else headers[field.key] = rawVal;
                }
            }
        }
        for (const row of draft.newEnv) {
            if (row.key.trim()) env[row.key.trim()] = row.value;
        }
        for (const row of draft.newHeaders) {
            if (row.key.trim()) headers[row.key.trim()] = row.value;
        }
        const args = draft.argsText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);

        const payload: AssistantMcpUpsertInput = {
            name,
            description: draft.description.trim(),
            approvalPolicy: draft.approvalPolicy,
            readOnlyTools: parsedReadOnlyTools,
            transport: draft.transport,
            enabled: draft.enabled,
            timeoutSec: draft.timeoutSec,
            ...(draft.transport === "http"
                ? {
                    url: draft.url.trim(),
                    ...(Object.keys(headers).length ? { headers } : {}),
                    ...(draft.removedHeaderKeys.length ? { removeHeaders: draft.removedHeaderKeys } : {}),
                }
                : {
                    command: draft.command.trim(),
                    args,
                    cwd: draft.cwd.trim(),
                    ...(Object.keys(env).length ? { env } : {}),
                    ...(draft.removedEnvKeys.length ? { removeEnv: draft.removedEnvKeys } : {}),
                }),
        };

        setSaving(true);
        try {
            await saveAssistantMcpServer(payload);
            message.success(`已保存 ${name}`);
            setDrawerOpen(false);
            await query.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const handleImportJson = async () => {
        setSaving(true);
        let importedCount = 0;
        try {
            const items = parseMcpJsonSnippet(jsonText);
            for (const item of items) {
                await saveAssistantMcpServer(item);
                importedCount += 1;
            }
            message.success(`已导入 ${items.length} 个外部 MCP 服务`);
            setDrawerOpen(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "JSON 解析或保存失败");
        } finally {
            setSaving(false);
            if (importedCount > 0) {
                void query.refetch();
            }
        }
    };

    const activeRuntime = draft.isEdit ? runtimeMap[draft.name] : undefined;
    const displayedTools = testResult?.ok ? testResult.tools : activeRuntime?.tools || [];
    const displayedError = testResult && !testResult.ok ? testResult.error : activeRuntime?.error;

    return (
        <section className="agent-external-mcp" aria-labelledby="assistant-external-mcp-heading">
            <div className="agent-external-mcp-header">
                <h2 id="assistant-external-mcp-heading">内置助手外部 MCP</h2>
                <div className="agent-external-mcp-actions">
                    {servers.length > 0 && runtimeAvailable && (
                        <Button size="small" icon={<RefreshCw size={13} />} loading={reloading} onClick={() => void handleReload()}>
                            重新连接
                        </Button>
                    )}
                    <Button size="small" icon={<Plus size={14} />} onClick={openCreate}>
                        添加 MCP
                    </Button>
                </div>
            </div>

            {query.error ? (
                <div role="alert" className="mt-3 text-sm">
                    无法读取外部 MCP 列表。<Button type="link" onClick={() => void query.refetch()}>重试</Button>
                </div>
            ) : (
                <TableSurface>
                    {query.isPending ? (
                        <p className="agent-external-mcp-empty">正在读取外部 MCP 配置…</p>
                    ) : servers.length === 0 ? (
                        <p className="agent-external-mcp-empty">
                            还没有配置外部 MCP。添加后，内置画布助手可按需连接飞书审片、Blender、DaVinci Resolve 等专业工具，写操作默认弹出确认卡。
                        </p>
                    ) : (
                        <>
                            <div aria-hidden="true" className="agent-mcp-columns agent-list-head">
                                <span>服务</span>
                                <span>连接状态</span>
                                <span className="agent-action-heading">操作</span>
                            </div>
                            <ul aria-label="内置助手外部 MCP 服务">
                                {servers.map((server) => {
                                    const rt = runtimeMap[server.name];
                                    const status = serverStatusBadge(server, runtimeAvailable, rt);
                                    const subtitle = server.transport === "http"
                                        ? server.url || "HTTP"
                                        : [server.command, ...(server.args || [])].filter(Boolean).join(" ");
                                    return (
                                        <li key={server.name} data-assistant-mcp={server.name} className="agent-mcp-columns agent-list-row">
                                            <div className="agent-mcp-name-cell">
                                                <div className="agent-mcp-name-row">
                                                    <span className="agent-client-name">{server.name}</span>
                                                    <Tag variant="filled" className="agent-mcp-policy-tag">
                                                        {approvalPolicyShortLabel(server.approvalPolicy)}
                                                    </Tag>
                                                </div>
                                                {server.description ? (
                                                    <span className="agent-mcp-desc" title={server.description}>
                                                        {server.description}
                                                    </span>
                                                ) : null}
                                                <span className="agent-mcp-target" title={subtitle}>
                                                    {server.transport === "http" ? "HTTP" : "本地命令"} · {subtitle}
                                                </span>
                                                {rt?.state === "error" && rt.error && (
                                                    <span className="agent-mcp-error" role="status">{rt.error}</span>
                                                )}
                                            </div>
                                            <StatusBadge {...status} />
                                            <div className="agent-mcp-row-actions">
                                                <Switch
                                                    size="small"
                                                    checked={server.enabled}
                                                    loading={togglingName === server.name}
                                                    aria-label={`启用 ${server.name}`}
                                                    onChange={(checked) => void handleToggle(server, checked)}
                                                />
                                                <Button
                                                    size="small"
                                                    autoInsertSpace={false}
                                                    onClick={() => openEdit(server)}
                                                >
                                                    管理
                                                </Button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        </>
                    )}
                </TableSurface>
            )}

            <DetailDrawer
                open={drawerOpen}
                rootClassName="agent-client-drawer agent-mcp-drawer"
                onClose={() => setDrawerOpen(false)}
                busy={saving || Boolean(testingName) || Boolean(deletingName)}
                title={draft.isEdit ? `管理 ${draft.name}` : "添加外部 MCP"}
                icon={<Plug size={22} />}
            >
                <div className="agent-detail-sections">
                    {!draft.isEdit && (
                        <Radio.Group
                            optionType="button"
                            size="small"
                            value={mode}
                            onChange={(e) => setMode(e.target.value)}
                            options={[
                                { label: "从常用工具预设创建", value: "preset" },
                                { label: "表单填写", value: "form" },
                                { label: "粘贴 JSON 导入", value: "json" },
                            ]}
                        />
                    )}

                    {mode === "preset" && !draft.isEdit ? (
                        <AssistantMcpPresetPicker onSelect={handleSelectPreset} />
                    ) : mode === "json" && !draft.isEdit ? (
                        <div className="agent-mcp-form">
                            <label className="agent-mcp-field">
                                <span>粘贴标准 mcpServers JSON</span>
                                <Input.TextArea
                                    rows={10}
                                    value={jsonText}
                                    onChange={(e) => setJsonText(e.target.value)}
                                    placeholder={'{\n  "mcpServers": {\n    "fetch": {\n      "command": "uvx",\n      "args": ["mcp-server-fetch"]\n    }\n  }\n}'}
                                />
                            </label>
                            <div className="agent-mcp-drawer-footer">
                                <Button type="primary" loading={saving} onClick={() => void handleImportJson()}>
                                    导入并保存
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <div className="agent-mcp-form">
                            {activePreset && (
                                <AssistantMcpPresetGuide
                                    preset={activePreset}
                                    values={draft.guidedValues}
                                    onChangeValue={(key, value) => setDraft((prev) => ({
                                        ...prev,
                                        guidedValues: { ...prev.guidedValues, [key]: value },
                                    }))}
                                />
                            )}

                            <label className="agent-mcp-field">
                                <span>服务名称</span>
                                <Input
                                    value={draft.name}
                                    disabled={draft.isEdit}
                                    placeholder="例如 feishu-review、blender、davinci-resolve"
                                    onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                                />
                            </label>

                            <label className="agent-mcp-field">
                                <span>服务说明（可选）</span>
                                <Input
                                    maxLength={240}
                                    value={draft.description}
                                    placeholder="简述用途，例如：读取飞书审片评论并同步修改状态"
                                    onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                                />
                            </label>

                            <div className="agent-mcp-field">
                                <span>调用确认策略</span>
                                <Select
                                    value={draft.approvalPolicy}
                                    onChange={(value) => setDraft((prev) => ({ ...prev, approvalPolicy: value }))}
                                    options={MCP_APPROVAL_POLICY_OPTIONS.map((item) => ({
                                        value: item.value,
                                        label: item.label,
                                    }))}
                                />
                                <span className="agent-mcp-field-hint">{approvalPolicyHint(draft.approvalPolicy)}</span>
                                {draft.approvalPolicy === "ask_writes" && (
                                    <details className="agent-mcp-checklist">
                                        <summary>只读免确认白名单（{parsedReadOnlyTools.length} 项）</summary>
                                        <label className="agent-mcp-field">
                                            <span className="agent-mcp-field-hint">
                                                每行填写一个经你核对的只读工具原名；列表外工具一律弹窗确认。
                                            </span>
                                            <Input.TextArea
                                                rows={4}
                                                value={draft.readOnlyToolsText}
                                                placeholder={"例如：\ndrive_v1_fileComment_list\ndocx_v1_document_rawContent"}
                                                onChange={(e) => setDraft((prev) => ({ ...prev, readOnlyToolsText: e.target.value }))}
                                            />
                                        </label>
                                    </details>
                                )}
                            </div>

                            <div className="agent-mcp-field">
                                <span>连接方式</span>
                                <Radio.Group
                                    value={draft.transport}
                                    onChange={(e) => {
                                        const nextTransport = e.target.value as AssistantMcpTransport;
                                        setDraft((prev) => switchMcpDraftTransport(prev, nextTransport));
                                    }}
                                    options={[
                                        { label: "远程服务 (Streamable HTTP)", value: "http" },
                                        { label: "本地命令 (stdio)", value: "stdio" },
                                    ]}
                                />
                            </div>

                            {draft.transport === "http" ? (
                                <>
                                    <label className="agent-mcp-field">
                                        <span>服务地址</span>
                                        <Input
                                            value={draft.url}
                                            placeholder="https://example.com/mcp"
                                            onChange={(e) => setDraft((prev) => ({ ...prev, url: e.target.value }))}
                                        />
                                    </label>
                                    <AssistantMcpSecretKeyValueField
                                        label="自定义请求头（加密保存，不回显密文）"
                                        removePrefix="移除请求头"
                                        keyPlaceholder="Header 名称，如 Authorization"
                                        existingKeys={draft.existingHeaderKeys}
                                        removedKeys={draft.removedHeaderKeys}
                                        rows={draft.newHeaders}
                                        onAddRow={() => setDraft((prev) => ({
                                            ...prev,
                                            newHeaders: [...prev.newHeaders, { id: createClientId(), key: "", value: "" }],
                                        }))}
                                        onRemoveExisting={(key) => setDraft((prev) => ({
                                            ...prev,
                                            removedHeaderKeys: [...prev.removedHeaderKeys, key],
                                        }))}
                                        onUpdateRow={(id, patch) => setDraft((prev) => ({
                                            ...prev,
                                            newHeaders: prev.newHeaders.map((item) => item.id === id ? { ...item, ...patch } : item),
                                        }))}
                                        onRemoveRow={(id) => setDraft((prev) => ({
                                            ...prev,
                                            newHeaders: prev.newHeaders.filter((item) => item.id !== id),
                                        }))}
                                    />
                                </>
                            ) : (
                                <>
                                    <label className="agent-mcp-field">
                                        <span>启动命令</span>
                                        <Input
                                            value={draft.command}
                                            placeholder="例如 npx、uvx、node"
                                            onChange={(e) => setDraft((prev) => ({ ...prev, command: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>命令参数（每行一个参数）</span>
                                        <Input.TextArea
                                            rows={3}
                                            value={draft.argsText}
                                            placeholder={"-y\n@modelcontextprotocol/server-fetch"}
                                            onChange={(e) => setDraft((prev) => ({ ...prev, argsText: e.target.value }))}
                                        />
                                    </label>
                                    <label className="agent-mcp-field">
                                        <span>工作目录（可选）</span>
                                        <Input
                                            value={draft.cwd}
                                            placeholder="留空则使用默认工作区目录"
                                            onChange={(e) => setDraft((prev) => ({ ...prev, cwd: e.target.value }))}
                                        />
                                    </label>
                                    <AssistantMcpSecretKeyValueField
                                        label="额外环境变量（加密保存，不回显密文）"
                                        removePrefix="移除环境变量"
                                        keyPlaceholder="变量名，如 API_KEY"
                                        existingKeys={draft.existingEnvKeys}
                                        removedKeys={draft.removedEnvKeys}
                                        rows={draft.newEnv}
                                        onAddRow={() => setDraft((prev) => ({
                                            ...prev,
                                            newEnv: [...prev.newEnv, { id: createClientId(), key: "", value: "" }],
                                        }))}
                                        onRemoveExisting={(key) => setDraft((prev) => ({
                                            ...prev,
                                            removedEnvKeys: [...prev.removedEnvKeys, key],
                                        }))}
                                        onUpdateRow={(id, patch) => setDraft((prev) => ({
                                            ...prev,
                                            newEnv: prev.newEnv.map((item) => item.id === id ? { ...item, ...patch } : item),
                                        }))}
                                        onRemoveRow={(id) => setDraft((prev) => ({
                                            ...prev,
                                            newEnv: prev.newEnv.filter((item) => item.id !== id),
                                        }))}
                                    />
                                </>
                            )}

                            <label className="agent-mcp-field">
                                <span>调用超时（秒）</span>
                                <InputNumber
                                    min={5}
                                    max={300}
                                    value={draft.timeoutSec}
                                    onChange={(val) => setDraft((prev) => ({ ...prev, timeoutSec: Number(val || 30) }))}
                                />
                            </label>

                            {displayedError && (
                                <div role="alert" className="agent-mcp-error-box">
                                    {displayedError}
                                </div>
                            )}

                            {displayedTools.length > 0 && (
                                <section className="agent-detail-card" aria-label="已发现工具">
                                    <div className="agent-section-heading">
                                        <h2>已发现工具（{displayedTools.length}）</h2>
                                    </div>
                                    <ul className="agent-mcp-tool-list">
                                        {displayedTools.map((tool) => (
                                            <li key={tool.toolName}>
                                                <div className="agent-mcp-tool-head">
                                                    <span className="agent-mcp-tool-name">{tool.name}</span>
                                                    {tool.requiresApproval ? (
                                                        <Tag variant="filled" className="agent-mcp-policy-tag">需确认</Tag>
                                                    ) : null}
                                                </div>
                                                {tool.description && <span className="agent-mcp-tool-desc">{tool.description}</span>}
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            )}

                            <div className="agent-mcp-drawer-footer">
                                <div className="agent-mcp-drawer-footer-left">
                                    {draft.isEdit && (
                                        <>
                                            <Button
                                                loading={testingName === draft.name}
                                                onClick={() => void handleTest(draft.name)}
                                            >
                                                测试连接
                                            </Button>
                                            <Popconfirm
                                                title={`删除 ${draft.name}？`}
                                                description="删除后，内置助手将不再连接该外部 MCP 服务。"
                                                okText="删除"
                                                cancelText="取消"
                                                okButtonProps={{ danger: true }}
                                                onConfirm={() => handleDelete(draft.name)}
                                            >
                                                <Button danger icon={<Trash2 size={14} />} loading={deletingName === draft.name}>
                                                    删除
                                                </Button>
                                            </Popconfirm>
                                        </>
                                    )}
                                </div>
                                <Button type="primary" loading={saving} onClick={() => void handleSaveForm()}>
                                    保存
                                </Button>
                            </div>
                        </div>
                    )}
                </div>
            </DetailDrawer>
        </section>
    );
}
