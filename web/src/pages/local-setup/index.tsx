import { useEffect, useState, useSyncExternalStore } from "react";
import { App, Button } from "antd";
import copy from "copy-to-clipboard";
import { FolderOpen, FolderOutput, Cable, CheckCircle2, ArrowRight, Download } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { WorkspacePage } from "@/components/layout/workspace-page";
import { backupProjectRoot, getProjectFolderState, initializeProjectFolder, reauthorizeProjectRoot, subscribeProjectFolderState } from "@/services/browser-project-folder";
import { browserCanvasSavePending, persistBrowserCanvas } from "@/services/browser-canvas-repository";
import { mergeBrowserFolderProjects, selectBrowserProjectRoot } from "@/services/browser-folder-workspace";
import { getBrowserAgentConnection, subscribeBrowserAgentConnection } from "@/services/browser-agent-connection";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { AGENT_CLIENTS, AGENT_PAIRING_PROMPT, AGENT_TRIAL_PROMPT, buildAgentInstallationPrompt, getAgentClient, type AgentClientId } from "@/lib/agent-setup";
import { AgentPairingPanel } from "./agent-pairing-panel";
import { appHref } from "@/lib/app-routing";
import { publicAssetUrl } from "@/lib/public-asset";

const downloads = [
    ["Mac · Apple 芯片", "darwin-arm64.zip"], ["Mac · Intel", "darwin-amd64.zip"],
    ["Windows · x64", "windows-amd64.zip"], ["Windows · ARM", "windows-arm64.zip"],
    ["Linux · x64", "linux-amd64.tar.gz"], ["Linux · ARM", "linux-arm64.tar.gz"],
];

export default function LocalSetupPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [params] = useSearchParams();
    const folder = useSyncExternalStore(subscribeProjectFolderState, getProjectFolderState);
    const connection = useSyncExternalStore(subscribeBrowserAgentConnection, getBrowserAgentConnection);
    const projects = useCanvasStore((state) => state.projects);
    const [busy, setBusy] = useState(false);
    const [copying, setCopying] = useState(false);
    const [folderFeedback, setFolderFeedback] = useState("");
    const [agentId, setAgentId] = useState<AgentClientId>("codex");
    const agent = getAgentClient(agentId);
    const installationPrompt = buildAgentInstallationPrompt(agentId);
    const cachedProjects = projects.filter((project) => project.browserDraftOnly && !folder.projectDirectories[project.id]);
    useEffect(() => { if (isBrowserWorkspace()) void initializeProjectFolder(); }, []);
    const run = async (operation: () => Promise<unknown>, success?: string) => {
        setBusy(true);
        setFolderFeedback("");
        try { await operation(); if (success) setFolderFeedback(success); }
        catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) setFolderFeedback(error instanceof Error ? error.message : "操作失败，请重试"); }
        finally { setBusy(false); }
    };
    const backup = () => run(async () => {
        if (projects.some(project => folder.projectDirectories[project.id] && browserCanvasSavePending(project.id))) {
            throw new Error("有画布尚未保存，请等待保存完成或处理保存提示后再备份。");
        }
        setCopying(true);
        try {
            const result = await backupProjectRoot((done, count) => setFolderFeedback(`正在备份画布 ${done} / ${count}，请保持此页打开。`));
            setFolderFeedback(`已备份到「${result.name}」，共 ${result.canvases} 张画布、${result.media} 个素材、${result.receipts} 份任务回执和 ${result.exports} 个导出文件。当前仍在使用原目录。`);
        } finally { setCopying(false); }
    });
    const copyInstruction = async (value: string, success: string) => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const fallback = () => message.info("未能确认复制成功，请展开或选中页面中的指令手动复制。");
        try {
            const copied = await Promise.race([
                copy(value, { format: "text/plain" }),
                new Promise<boolean>((resolve) => { deadline = setTimeout(() => resolve(false), 3000); }),
            ]);
            if (copied) message.success(success);
            else fallback();
        } catch { fallback(); }
        finally { clearTimeout(deadline); }
    };
    if (!isBrowserWorkspace()) return <WorkspacePage><p>当前为本地桌面模式。网页版的项目文件夹与 Agent 连接设置在 <a href="https://cheeser.link/qisitv/#/local">cheeser.link/qisitv</a>。</p></WorkspacePage>;
    return (
        <WorkspacePage className="overflow-y-auto">
            <div className="mx-auto w-full max-w-4xl space-y-7 px-4 py-8 sm:px-8">
                <header className="space-y-2">
                    <h1 className="text-2xl font-semibold">本地文件与 Agent</h1>
                    <p className="text-sm leading-6 text-muted-foreground">基础画布可以直接在网页使用。需要长期保存时，选择本机项目文件夹；使用 AI Agent 时，再选择你正在用的工具并连接。</p>
                </header>
                <section className="space-y-5 rounded-2xl border border-border bg-card p-6">
                    <div className="flex items-center gap-3"><FolderOpen className="size-5" /><h2 className="text-lg font-medium">1. 选择项目文件夹</h2></div>
                    <p className="text-sm leading-6 text-muted-foreground">选择一个专门存放 qisiTV 项目的文件夹。每次新建项目，会在里面创建独立子文件夹，保存画布、参考素材、图片、视频和音频。</p>
                    <div role="status" className="rounded-xl bg-muted/40 p-4 text-sm leading-6">
                        {!folder.supported ? "当前浏览器（包括 Safari）不支持直接读写项目文件夹，基础画布仍可使用。如需此文件夹功能，请用电脑上的 Chrome 或 Edge。" : folder.ready ? <><CheckCircle2 className="mr-2 inline size-4 text-emerald-500" />已连接：{folder.rootName} <span className="text-muted-foreground">· {Object.keys(folder.projectDirectories).length - folder.deletedProjectIds.length} 张已保存画布</span></> : folder.status === "scanning" ? `正在读取「${folder.rootName}」中的项目…` : folder.status === "permission-required" ? `需要重新授权访问「${folder.rootName}」。文件仍保留在电脑中。` : folder.error || "还未选择。打开文件夹后，可以选择要存入的浏览器草稿。"}
                    </div>
                    {folder.skippedDirectories?.length ? <div role="alert" className="space-y-1 text-sm"><p>以下项目需要处理，其他已读取的项目可以继续使用。</p><ul className="list-disc pl-5">{folder.skippedDirectories.map(({ directory, reason }) => <li key={directory}>{directory} · {reason}</li>)}</ul></div> : null}
                    <div className="flex flex-wrap gap-3">
                        <Button type="primary" icon={<FolderOpen className="size-4" />} disabled={copying || !folder.supported || connection.canResume || connection.status === "connected" || connection.status === "connecting" || connection.status === "reconnecting" || connection.activeCommands > 0} loading={busy && !copying} onClick={() => void run(() => selectBrowserProjectRoot(), "项目文件夹已连接，已保存的项目可以继续打开")}>{folder.rootName ? "选择 / 打开项目根目录" : "选择项目文件夹"}</Button>
                        {folder.status === "permission-required" ? <Button loading={busy} onClick={() => void run(async () => { await mergeBrowserFolderProjects(await reauthorizeProjectRoot()); }, "已恢复文件夹访问")}>重新授权</Button> : null}
                        {folder.ready ? <Button disabled={busy && !copying} loading={copying} icon={<FolderOutput className="size-4" />} onClick={() => void backup()}>备份到新文件夹</Button> : null}
                        {folder.ready ? <Button disabled={busy} icon={<ArrowRight className="size-4" />} onClick={() => navigate(params.get("next") === "new" ? "/canvas?mode=new" : "/project")}>{params.get("next") === "new" ? "继续新建项目" : "打开项目列表"}</Button> : null}
                    </div>
                    {folder.ready ? <p className="text-xs leading-5 text-muted-foreground">请在原目录外选择空文件夹。备份按当前分组整理，包含已落盘的画布、历史版本、已归档和已删除的画布及其素材与任务回执。移动画布分组会保留原文件位置。换电脑后，选择备份根目录即可恢复。仅存浏览器的草稿和本机引擎数据需另行保存。</p> : null}
                    {folder.ready && cachedProjects.length ? <div className="space-y-2 text-sm"><p>选择要存入「{folder.rootName}」的浏览器草稿</p><ul className="space-y-2">{cachedProjects.map((project) => <li key={project.id} className="flex flex-wrap items-center gap-3"><span>{project.title}</span><Button disabled={busy} aria-label={`将草稿「${project.title}」保存到「${folder.rootName}」`} onClick={() => void run(() => persistBrowserCanvas(project.id, { bindDraft: true }), `「${project.title}」已写入文件夹`)}>保存到当前目录</Button></li>)}</ul></div> : null}
                    {folderFeedback ? <p role="status" className="text-sm">{folderFeedback}</p> : null}
                    <p className="text-xs leading-5 text-muted-foreground">请等待画布顶部显示“已写入项目文件夹”再关闭网页。清理浏览器缓存不会删除磁盘项目；重装浏览器后，重新选择同一个根目录即可恢复。API Key 不写入项目文件夹。连接 Agent 期间如需切换根目录，先断开连接。</p>
                </section>
                <section className="space-y-5 rounded-2xl border border-border bg-card p-6">
                    <div className="flex items-center gap-3"><Cable className="size-5" /><h2 className="text-lg font-medium">2. 让 AI Agent 控制画布</h2><span className="text-xs text-muted-foreground">可选</span></div>
                    <p className="text-sm text-muted-foreground">此处连接网页画布。需要 Agent 操作时间线或本机媒体工具时，打开<a href={appHref("/agents?workspace=engine")} target="_blank" rel="noopener noreferrer" className="underline">本机引擎 MCP 设置</a>。</p>
                    <AgentPairingPanel folderReady={folder.ready} />
                    {folder.supported ? <>
                    <div className="space-y-3">
                        <p className="text-sm font-medium">选择你使用的 Agent</p>
                        <div role="group" aria-label="选择 Agent" className="flex flex-wrap gap-2">
                            {AGENT_CLIENTS.map((client) => <button key={client.id} type="button" aria-pressed={client.id === agentId} onClick={() => setAgentId(client.id)} className={`rounded-lg border px-3 py-2 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${client.id === agentId ? "border-primary bg-primary/10 text-primary" : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"}`}>{client.label}</button>)}
                        </div>
                        <p aria-live="polite" className="text-sm leading-6"><span className="font-medium">{agent.label}</span><span className="ml-2 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">{agent.method}</span><span className="mt-1 block text-muted-foreground">{agent.description}</span></p>
                        <p className="text-xs leading-5 text-muted-foreground">Agent 与网页需要运行在同一台电脑上。只安装一次，以后直接对话控制画布。</p>
                        {agent.note ? <p className="rounded-xl bg-muted/40 p-3 text-xs leading-6 text-muted-foreground">{agent.note}</p> : null}
                    </div>
                    <ol className="list-decimal space-y-4 pl-5 text-sm leading-6">
                        <li><span className="font-medium">为 {agent.label} 安装 qisiTV {agent.method}</span><p className="mt-1 text-muted-foreground">将指令发给具有本机执行能力的 Agent，它会按 {agent.label} 的方式检查环境并配置。</p><Button className="mt-3" onClick={() => copyInstruction(installationPrompt, `${agent.label} 安装指令已复制，请发送给 Agent`)}>复制安装指令</Button><a href={agent.docs} target="_blank" rel="noreferrer" className="ml-3 text-xs text-muted-foreground underline">接入说明</a><details key={agentId} className="mt-3 text-xs leading-6 text-muted-foreground"><summary className="cursor-pointer">查看 {agent.label} 完整安装指令</summary><pre className="mt-2 select-text whitespace-pre-wrap break-words rounded-xl bg-muted/40 p-3 font-sans">{installationPrompt}</pre></details></li>
                        <li><span className="font-medium">{agent.nextStep}</span><div className="mt-2 space-y-3 rounded-xl bg-muted/40 p-4"><p>{AGENT_PAIRING_PROMPT}</p><Button size="small" onClick={() => copyInstruction(AGENT_PAIRING_PROMPT, `连接指令已复制，请发送给 ${agent.label}`)}>复制连接指令</Button></div></li>
                        <li>点击 Agent 返回的连接链接，在本页面点“确认连接”。配对码自动填入，也可以手动粘贴。之后在同一个标签页打开画布。</li>
                    </ol>
                    <div className="space-y-3 rounded-xl bg-muted/40 p-4"><p className="text-xs font-medium text-muted-foreground">连接成功后，打开<Link to="/project" className="underline">项目列表</Link>中的画布，试一次不收费的操作</p><p className="text-sm leading-6">{AGENT_TRIAL_PROMPT}</p><Button size="small" onClick={() => copyInstruction(AGENT_TRIAL_PROMPT, "试用指令已复制，请发送给 Agent")}>复制试用指令</Button></div>
                    <p className="text-xs leading-5 text-muted-foreground">保持网页和 Agent 打开。同一标签页刷新、短暂断线会在最长 12 小时的授权期内自动恢复；新标签页、授权到期或本机服务重启后需新链接。点击断开会取消授权。生成前配置模型服务并明确授权模型、数量和费用范围；断线不会自动重做操作。</p>
                    <details className="text-xs leading-6 text-muted-foreground"><summary className="cursor-pointer">手动下载与配置</summary><div className="mt-3 space-y-3"><p>无法让 Agent 自动安装时，可手动下载对应系统的本机程序。上方选择的 Agent 安装指令包含其配置方式。</p><div className="flex flex-wrap gap-2">{downloads.map(([label, file]) => <a key={file} href={publicAssetUrl(`downloads/qisitv-connect-${file}`)} download className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 hover:bg-muted"><Download className="size-3.5" />{label}</a>)}</div><p>客户端使用本地 stdio MCP：命令填写程序的绝对路径，参数为 mcp。请将程序和许可证保存在固定目录，再配置客户端；服务自动后台启动，无需另开终端。</p><p>下载包里的 install-codex.command / install-codex.cmd / install-codex.sh 仅用于手动配置 Codex。其他 Agent 使用上方各自的安装说明，不运行 Codex 安装脚本。</p><p>升级前先关闭使用 qisitv-web 的 Agent，等待约 30 秒；旧版手动 start 窗口也请关闭。已有旧桌面 MCP qisitv 时，请明确使用 qisitv-web。</p><p>Mac 包尚未签名公证。如系统阻止，请核对下载来源，再在系统设置 → 隐私与安全性中允许打开。</p></div></details>
                    </> : <p role="status" className="text-sm">此浏览器无法授权项目文件夹。请在运行 Agent 的同一台电脑上用 Chrome 或 Edge 打开此页，再开始安装和配对。</p>}
                </section>
            </div>
        </WorkspacePage>
    );
}
