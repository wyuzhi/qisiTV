import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, Button, Input } from "antd";
import { useSearchParams } from "react-router";
import { connectBrowserAgent, disconnectBrowserAgent, getBrowserAgentConnection, resumeBrowserAgent, subscribeBrowserAgentConnection } from "@/services/browser-agent-connection";

const pairingCode = /^[A-Z0-9_-]{8}$/;

export function AgentPairingPanel({ folderReady, supported = true }: { folderReady: boolean; supported?: boolean }) {
    const [errorText, setErrorText] = useState("");
    const [params, setParams] = useSearchParams();
    const [code, setCode] = useState("");
    const [fromLink, setFromLink] = useState(false);
    const [ignored, setIgnored] = useState(false);
    const [manual, setManual] = useState(false);
    const panel = useRef<HTMLDivElement>(null);
    const valid = pairingCode.test(code);
    const connection = useSyncExternalStore(subscribeBrowserAgentConnection, getBrowserAgentConnection);
    const connected = connection.status === "connected";
    const connecting = connection.status === "connecting" || connection.status === "reconnecting";

    useEffect(() => {
        if (!params.has("pair")) return;
        const incoming = params.getAll("pair").length === 1 ? params.get("pair") || "" : "";
        setManual(false);
        const busy = connected || connecting;
        const accepted = !busy && supported && pairingCode.test(incoming);
        setIgnored(busy);
        setCode(accepted ? incoming : "");
        setFromLink(accepted);
        setErrorText(busy || accepted || !supported ? "" : "连接链接无效，请在 Agent 中重新获取连接链接。");
        const clean = new URLSearchParams(params);
        clean.delete("pair");
        setParams(clean, { replace: true });
    }, [params, setParams, connected, connecting, supported]);

    useEffect(() => {
        if (!connected && !connecting) setIgnored(false);
        if (connected) { setFromLink(false); setManual(false); setErrorText(""); setCode(""); }
    }, [connected, connecting]);

    useEffect(() => {
        if (fromLink && folderReady && !connected) panel.current?.scrollIntoView({ block: "center" });
    }, [fromLink, folderReady, connected]);

    const connect = async () => {
        if (!supported || !valid || !folderReady || connecting || connected) return;
        setErrorText("");
        try { await connectBrowserAgent(code); setCode(""); setFromLink(false); setManual(false); }
        catch (error) { setErrorText(error instanceof Error ? error.message : "连接失败"); }
    };
    return <div ref={panel} className="space-y-2 rounded-xl border border-border bg-muted/40 p-4" role="region" aria-label="Agent 连接">
        {ignored ? <p role="status" className="text-sm leading-6">已忽略新的连接请求，当前连接保持不变。切换 Agent 前，请先断开连接，再获取新链接。</p> : null}
        {fromLink && !connected ? <>
            <p className="text-sm font-medium">已收到 Agent 的连接请求</p>
            <p className="text-sm leading-6 text-muted-foreground">配对码已填好。请确认链接来自你正在使用的本机 Agent。确认后它可以操作此网页中的项目。</p>
        </> : null}
        {errorText && errorText !== connection.message ? <Alert type="error" showIcon title={errorText} /> : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="min-w-0 flex-[1_1_176px] text-sm leading-6">{connection.message}</p>
            {supported && !connected && !connecting && !fromLink ? <button type="button" aria-expanded={manual} onClick={() => setManual(!manual)}
                className="cursor-pointer text-xs underline underline-offset-2">{manual ? "收起配对码" : "手动输入配对码"}</button> : null}
        </div>
        {!connected && manual && !fromLink ? <>
            <Input aria-label="Agent 配对码" autoComplete="off" maxLength={32} placeholder="粘贴 8 位配对码" spellCheck={false}
                value={code} onChange={event => { setCode(event.target.value.trim().toUpperCase()); setErrorText(""); }}
                style={{ maxWidth: "16rem" }} disabled={connecting} onPressEnter={() => void connect()} />
            {code && !valid ? <p className="text-xs leading-5" role="alert">请输入 Agent 返回的 8 位配对码。若收到连接链接，请直接打开链接。</p> : null}
        </> : null}
        {connected || connecting || connection.canResume || fromLink || manual ? <>
            <div className="flex flex-wrap gap-2">
                {!connected && (fromLink || manual) ? <Button type="primary" loading={connecting} disabled={!folderReady || !valid || connecting} onClick={() => void connect()}>确认连接</Button> : null}
                {connection.canResume && !connected ? <Button loading={connecting} disabled={!folderReady || connecting} onClick={resumeBrowserAgent}>重新连接</Button> : null}
                {connected || connecting || connection.canResume ? <Button onClick={disconnectBrowserAgent}>{connected ? "断开连接" : "取消连接"}</Button> : null}
                {fromLink && !connecting && !connected ? <Button onClick={() => { setCode(""); setFromLink(false); setErrorText(""); }}>忽略请求</Button> : null}
            </div>
            {!folderReady && !connected ? <p className="text-sm text-muted-foreground">请先完成上面的项目文件夹设置。</p> : null}
            {!connected && supported ? <p className="text-xs leading-5 text-muted-foreground">首次连接时，请允许浏览器访问本地网络。安装 MCP 和打开链接都不会自动授权。</p> : null}
        </> : null}
    </div>;
}
