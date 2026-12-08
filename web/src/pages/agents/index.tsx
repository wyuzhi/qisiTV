import { isEngineWebsite } from "@/services/browser-workspace";
import { useQuery } from "@tanstack/react-query";
import { App, Button, Popconfirm } from "antd";
import { Plug } from "lucide-react";
import { useState } from "react";

import { PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { EmptyState } from "@/components/ui/product/empty-state";
import { useCopyText } from "@/hooks/use-copy-text";
import { isNativeDesktopRuntime } from "@/lib/runtime-mode";
import { connectAgentIntegration, disconnectAgentIntegration, listAgentClients, revokeAgentClient, type AgentClientKind, type AgentIntegration, type AgentIntegrationKind } from "@/services/api/agent-clients";
import { ApiError } from "@/services/api/request";
import { ENGINE_UPGRADE_HELP_STEPS, ENGINE_UPGRADE_HELP_TITLE } from "@/services/engine-upgrade-help";

import { agentClientDisplayLabel, agentClientKindLabel, agentClientKinds, agentClientLastUsedLabel, agentClientModeLabel, agentIntegrationAction, agentIntegrationHint, agentIntegrationStatusLabel } from "./agent-client-presentation";
import { AgentConnectPanel } from "./agent-connect-panel";

import { AssistantMcpSection } from "./assistant-mcp-section";
import { ExternalGuardrailSection } from "./external-guardrail-section";
import { RecentMCPCalls } from "./recent-mcp-calls";

const AGENT_CLIENTS_QUERY_KEY = ["agent-clients"] as const;

export function AgentsIntegrationPane({ embedded = false }: { embedded?: boolean }) {
    const { message } = App.useApp();
    const copyText = useCopyText();
    const [connecting, setConnecting] = useState<AgentClientKind | null>(null);
    const [managing, setManaging] = useState<AgentClientKind | null>(null);
    const [setupBusy, setSetupBusy] = useState(false);
    const [revoking, setRevoking] = useState("");
    const [integrationBusy, setIntegrationBusy] = useState<AgentIntegrationKind | null>(null);

    const clientsQuery = useQuery({
        queryKey: AGENT_CLIENTS_QUERY_KEY,
        queryFn: ({ signal }) => listAgentClients(signal),
        retry: false,
        refetchInterval: 5000,
    });

    // 后端还没带上这个能力时（404）不报错，也不留一个坏掉的页面。
    const unsupported = clientsQuery.error instanceof ApiError && clientsQuery.error.status === 404;
    const clients = clientsQuery.data?.clients || [];
    const cli = clientsQuery.data?.cli;
    // 仅展示当前受信任本机后端实际提供的一键接入能力。
    const integrations = (isNativeDesktopRuntime() || isEngineWebsite()) ? clientsQuery.data?.integrations : undefined;

    const disconnect = async (id: string) => {
        setRevoking(id);
        try {
            await revokeAgentClient(id);
            message.success("已断开");
            await clientsQuery.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "断开失败，请稍后重试");
        } finally {
            setRevoking("");
        }
    };

    const connectIntegration = async (integration: AgentIntegration) => {
        setIntegrationBusy(integration.kind);
        try {
            await connectAgentIntegration(integration.kind);
            message.success(`已接入 ${integration.name}`);
            await clientsQuery.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "接入失败，请稍后重试");
        } finally {
            setIntegrationBusy(null);
        }
    };

    const disconnectIntegration = async (integration: AgentIntegration) => {
        setIntegrationBusy(integration.kind);
        try {
            const result = await disconnectAgentIntegration(integration.kind);
            message.success(`已断开 ${integration.name}`);
            if (result.warning) message.info(result.warning);
            await clientsQuery.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "断开失败，请稍后重试");
        } finally {
            setIntegrationBusy(null);
        }
    };

    return (
        <>
            {embedded ? <h3>外部 Agent 连接</h3> : <PageHeader title="qisiTV MCP" />}

            {unsupported ? (
                <EmptyState icon={Plug} title="当前版本还不支持" description="更新到新版本后就能在这里连接 Codex、Claude Code 和 Cursor。" />
            ) : (
                <div className="agents-settings mt-4 pb-6">
                    <details className="agent-cli-details mb-4"><summary>{ENGINE_UPGRADE_HELP_TITLE}</summary><ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-foreground/70">{ENGINE_UPGRADE_HELP_STEPS.map((step) => <li key={step}>{step}</li>)}</ol></details>
                    {clientsQuery.isPending ? <p className="text-xs text-foreground/55">正在读取…</p> : null}
                    {clientsQuery.error ? (
                        <div role="alert" className="mb-4 text-sm">
                            无法读取连接状态。
                            <Button type="link" onClick={() => void clientsQuery.refetch()}>
                                重试
                            </Button>
                        </div>
                    ) : null}
                    <div className="agent-tool-list">
                        {agentClientKinds.map((kind) => {
                            const registered = clients.filter((client) => client.kind === kind);
                            const integration = integrations?.find((item) => item.kind === kind);
                            // Only hide one-click credentials from the manual list when the
                            // one-click row is actually rendered and can disconnect them.
                            const manualClients = integration ? registered.filter((client) => !client.desktopIntegration) : registered;
                            const action = integration ? agentIntegrationAction(integration) : null;
                            const expanded = !integration && (connecting === kind || managing === kind);
                            const status = integration
                                ? agentIntegrationStatusLabel(integration)
                                : clientsQuery.isPending || clientsQuery.error
                                  ? "状态未知"
                                  : registered.some((client) => client.lastUsedAt)
                                    ? "已验证连接"
                                    : registered.length
                                      ? "等待连接"
                                      : "未连接";
                            return (
                                <section key={kind} data-agent-client-kind={kind} className="agent-tool">
                                    <div className="agent-tool-row">
                                        <h2>{agentClientKindLabel(kind)}</h2>
                                        <div className="agent-tool-actions">
                                            <span className="agent-tool-status">{status}</span>
                                            {integration ? (
                                                <>
                                                    {action === "disconnect" ? (
                                                        <Popconfirm
                                                            title={`断开 ${integration.name}？`}
                                                            description="断开后它不能再读取或修改画布，使用说明也会移除。重新接入即可恢复。"
                                                            okText="断开"
                                                            cancelText="取消"
                                                            okButtonProps={{ danger: true }}
                                                            onConfirm={() => void disconnectIntegration(integration)}
                                                        >
                                                            <Button loading={integrationBusy === integration.kind}>断开</Button>
                                                        </Popconfirm>
                                                    ) : (
                                                        <Button
                                                            disabled={action === "unavailable" || integrationBusy === integration.kind || !cli?.available}
                                                            loading={integrationBusy === integration.kind}
                                                            onClick={() => void connectIntegration(integration)}
                                                        >
                                                            接入
                                                        </Button>
                                                    )}
                                                    <Button onClick={() => setManaging(managing === kind ? null : kind)}>{managing === kind ? "收起" : "手动连接"}</Button>
                                                </>
                                            ) : (
                                                <Button
                                                    aria-expanded={expanded}
                                                    disabled={setupBusy || !cli?.available || clientsQuery.isPending || Boolean(clientsQuery.error)}
                                                    onClick={() => {
                                                        if (expanded) {
                                                            setConnecting(null);
                                                            setManaging(null);
                                                            return;
                                                        }
                                                        setConnecting(manualClients.length ? null : kind);
                                                        setManaging(manualClients.length ? kind : null);
                                                    }}
                                                >
                                                    {expanded ? "收起" : manualClients.length ? "管理" : "连接"}
                                                </Button>
                                            )}
                                        </div>
                                    </div>
                                    {integration ? <p className="agent-integration-note">{agentIntegrationHint(integration)}</p> : null}
                                    {managing === kind ? (
                                        <div className="agent-management">
                                            {manualClients.map((client) => (
                                                <div key={client.id} data-agent-client-id={client.id} className="agent-registration">
                                                    <div className="agent-registration-info">
                                                        <p className="text-sm font-medium break-words">{agentClientDisplayLabel(client)}</p>
                                                        <p className="text-xs text-foreground/55">
                                                            {agentClientModeLabel(client.mode)} · 最近使用：{agentClientLastUsedLabel(client.lastUsedAt)}
                                                        </p>
                                                    </div>
                                                    <Popconfirm
                                                        title="断开这个工具？"
                                                        description="断开后它不能再读取或修改画布，需要重新连接。"
                                                        okText="断开"
                                                        cancelText="取消"
                                                        okButtonProps={{ danger: true }}
                                                        onConfirm={() => void disconnect(client.id)}
                                                    >
                                                        <Button loading={revoking === client.id}>断开</Button>
                                                    </Popconfirm>
                                                </div>
                                            ))}
                                            <Button
                                                className="agent-add-connection mt-3"
                                                onClick={() => {
                                                    setManaging(null);
                                                    setConnecting(kind);
                                                }}
                                            >
                                                新增连接
                                            </Button>
                                        </div>
                                    ) : null}
                                    {connecting === kind ? (
                                        <AgentConnectPanel
                                            key={kind}
                                            kind={kind}
                                            onClose={() => setConnecting(null)}
                                            onConfigured={() => void clientsQuery.refetch()}
                                            verifiedClientIds={clients.filter((client) => client.lastUsedAt).map((client) => client.id)}
                                            onBusyChange={setSetupBusy}
                                        />
                                    ) : null}
                                </section>
                            );
                        })}
                    </div>
                    {cli && !cli.available ? <p role="alert" className="mt-4 text-sm text-foreground/60">安装文件不完整，无法连接外部工具。请重新下载并完整解压 qisiTV。</p> : null}
                    <ExternalGuardrailSection />
                    <AssistantMcpSection />
                    <RecentMCPCalls />
                    {cli?.available ? <details className="agent-cli-details"><summary>命令行工具</summary><div className="mt-3 flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-foreground/55">在终端使用 qisitv 命令</p><Button size="small" onClick={() => copyText(cli.installCommand)}>复制安装命令</Button></div></details> : null}
                </div>
            )}
        </>
    );
}

export default function AgentsPage() {
    return <WorkspacePage><AgentsIntegrationPane /></WorkspacePage>;
}
