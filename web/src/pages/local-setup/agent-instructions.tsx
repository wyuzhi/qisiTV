import { useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { ArrowUpRight, Check, Copy, MessageSquare } from "lucide-react";
import copy from "copy-to-clipboard";
import { Link } from "react-router";
import {
    AGENT_CLIENTS, AGENT_PAIRING_PROMPT, AGENT_TRIAL_PROMPT, buildAgentInstallationPrompt, getAgentClient, type AgentClientId,
} from "@/lib/agent-setup";

type Command = "install" | "pair" | "trial";
type Feedback = { action: Command; phase: "writing" | "copied" | "manual" };
const labels: Record<Command, string> = { install: "安装指令", pair: "连接指令", trial: "试用指令" };
const clientPreference = "qisitv:agent-client";

function initialClient(): AgentClientId {
    try {
        const saved = localStorage.getItem(clientPreference);
        return AGENT_CLIENTS.find(client => client.id === saved)?.id ?? "codex";
    } catch { return "codex"; }
}

export function AgentInstructions({ connected }: { connected: boolean }) {
    const [agentId, setAgentId] = useState(initialClient);
    const [feedback, setFeedback] = useState<Feedback>();
    const [expanded, setExpanded] = useState<Command>();
    const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const agent = getAgentClient(agentId);
    const prompts = { install: buildAgentInstallationPrompt(agentId), pair: AGENT_PAIRING_PROMPT, trial: AGENT_TRIAL_PROMPT };
    const writing = feedback?.phase === "writing";

    useEffect(() => () => { clearTimeout(pending.current); pending.current = undefined; }, []);

    const choose = (id: AgentClientId) => {
        if (pending.current !== undefined || id === agentId) return;
        setAgentId(id);
        setFeedback(undefined);
        setExpanded(undefined);
        try { localStorage.setItem(clientPreference, id); } catch { /* A disabled preference store must not block setup. */ }
    };

    const copyCommand = async (action: Command) => {
        if (pending.current !== undefined) return;
        setFeedback({ action, phase: "writing" });
        // A permission request can outlive the dialog. Late results must not replace a newer choice.
        const finish = (ok: boolean) => {
            if (pending.current !== ticket) return;
            clearTimeout(ticket);
            pending.current = undefined;
            if (!ok) setExpanded(action);
            setFeedback({ action, phase: ok ? "copied" : "manual" });
        };
        const ticket = setTimeout(() => finish(false), 3_000);
        pending.current = ticket;
        try { finish(await copy(prompts[action], { format: "text/plain" })); }
        catch { finish(false); }
    };

    const command = (action: Command, title: string, detail: string, primary = false) => {
        const phase = feedback?.action === action ? feedback.phase : undefined;
        const open = expanded === action;
        const label = labels[action];
        const instructions = action === "install" ? `${agent.label} 完整安装指令` : label;
        return <div key={action} className="min-w-0 py-4 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-[1_1_280px]">
                    <h3 className="text-sm font-medium leading-6">{title}</h3>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{detail}</p>
                </div>
                <Button type={primary ? "primary" : "default"} onClick={() => void copyCommand(action)}
                    icon={phase === "copied" ? <Check className="size-4" /> : <Copy className="size-4" />}
                    loading={phase === "writing"} disabled={writing} aria-label={`复制${label}`}>复制{label}</Button>
            </div>
            <div role="status" aria-live="polite" className="text-xs leading-5">
                {phase === "writing" ? <p className="mt-2">正在复制{label}…</p> : null}
                {phase === "copied" ? <p className="mt-2 flex items-start gap-1.5 text-emerald-700 dark:text-emerald-400">
                    <Check className="mt-0.5 size-4 shrink-0" />{label}已复制，请粘贴到{action === "install" ? "有本机执行权限的 Agent" : ` ${agent.label} 的对话`}。</p> : null}
                {phase === "manual" ? <p className="mt-2 font-medium">未能确认复制成功。{open ? "点击下方文本全选，按 ⌘C 或 Ctrl+C 复制。" : "请展开指令手动复制。"}</p> : null}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs leading-5 text-muted-foreground">
                <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? undefined : action)}
                    className="cursor-pointer hover:text-foreground">{open ? "收起" : "查看"}{action === "install" ? ` ${instructions}` : instructions}</button>
                {action === "install" ? <a href={agent.docs} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
                    接入说明<ArrowUpRight className="size-3.5" /></a> : null}
            </div>
            {open ? <textarea readOnly value={prompts[action]} aria-label={instructions} spellCheck={false} rows={action === "install" ? 8 : 4}
                className="mt-2 block w-full min-w-0 resize-y select-text rounded-xl border border-border bg-muted/40 p-3 text-xs leading-6 break-all focus-visible:outline-2 focus-visible:outline-offset-2"
                onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} /> : null}
        </div>;
    };

    const trial = <div className="min-w-0 rounded-xl border border-border bg-muted/30 p-4">
        <p className="mb-2 flex flex-wrap items-center gap-1.5 text-xs font-medium"><MessageSquare className="size-4" />
            {connected ? "已连接" : "连接后"}，从<Link to="/project" className="underline underline-offset-2">项目列表</Link>打开一个画布</p>
        {command("trial", "试一次不收费的操作", "让 Agent 读取当前选区，添加一个文字节点。不会要求生成图片或视频。", connected)}
    </div>;
    return <>
        {connected ? trial : null}
        <div className="min-w-0 space-y-3">
            <h3 className="text-sm font-medium">选择你使用的 Agent</h3>
            <div role="group" aria-label="选择 Agent" className="flex flex-wrap gap-2">
                {AGENT_CLIENTS.map(client => <button key={client.id} type="button" aria-pressed={client.id === agentId}
                    disabled={writing} onClick={() => choose(client.id)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium transition-colors hover:bg-muted disabled:cursor-wait aria-pressed:border-foreground/65 aria-pressed:bg-muted aria-pressed:text-foreground">
                    {client.id === agentId ? <Check className="size-3.5" aria-hidden /> : null}{client.label}
                </button>)}
            </div>
            <div aria-live="polite" className="text-sm leading-6">
                <span>{agent.description}</span>
                {agent.note ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{agent.note}</p> : null}
            </div>
        </div>
        <div className="min-w-0 divide-y divide-border rounded-xl border border-border p-4">
            {command("install", `首次使用 · 为 ${agent.label} 安装 qisiTV ${agent.method}`, "请把指令发给能在本机执行命令的 Agent。已安装可跳过这一步。", !connected)}
            {command("pair", agent.nextStep, "把连接指令发给 Agent。打开它返回的链接，点击「确认连接」。只有配对码时可以手动输入。")}
        </div>
        {!connected ? trial : null}
    </>;
}
