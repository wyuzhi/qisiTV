import { App, Button, Input } from "antd";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { AppDrawer } from "@/components/ui/product/app-drawer";
import { listArchivedCreationConversations, type ArchivedCreationConversation } from "@/services/api/creation-conversation-archive";
import { ownedResourceIdFromMediaRef } from "@/services/api/resources";
import { saveOwnedOrBrowserBlob } from "@/services/desktop-media-save";

function conversationTitle(record: ArchivedCreationConversation) {
    return record.document?.title?.trim() || "未命名创作";
}

function messageText(message: NonNullable<ArchivedCreationConversation["document"]>["messages"][number]) {
    return message.content?.trim() || (message.resultUrls?.length ? "已生成，素材可在原项目或素材库中查看。" : "");
}

function exportConversation(record: ArchivedCreationConversation) {
    const title = conversationTitle(record);
    const lines = [`# ${title}`];
    for (const message of record.document?.messages ?? []) {
        const content = messageText(message);
        lines.push(`## ${message.role === "user" ? "我" : "创作助手"}`);
        if (content) lines.push(content);
        for (const file of message.attachments ?? []) {
            const id = ownedResourceIdFromMediaRef(file.storageKey, file.url);
            lines.push(`附件：${file.name || "未命名附件"}${id ? `（resource:${id}）` : ""}`);
        }
        for (const url of message.resultUrls ?? []) {
            const id = ownedResourceIdFromMediaRef(undefined, url);
            if (id) lines.push(`生成结果：resource:${id}`);
        }
        if (message.reasoning?.trim()) lines.push(`思考过程\n\n${message.reasoning.trim()}`);
    }
    return saveOwnedOrBrowserBlob(title.slice(0, 60) + ".md", new Blob([lines.join("\n\n"), "\n"], { type: "text/markdown;charset=utf-8" }));
}

export function CreationConversationArchiveDrawer({ onClose }: { onClose: () => void }) {
    const { message } = App.useApp();
    const [records, setRecords] = useState<ArchivedCreationConversation[] | null>(null);
    const [selectedId, setSelectedId] = useState("");
    const [keyword, setKeyword] = useState("");
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    const [exporting, setExporting] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        void listArchivedCreationConversations(controller.signal).then(result => {
            if (!controller.signal.aborted) setRecords(result);
        }).catch(() => {
            if (!controller.signal.aborted) setError("无法读取旧创作对话。");
        });
        return () => controller.abort();
    }, [attempt]);

    const selected = records?.find(record => record.id === selectedId);
    const term = keyword.trim().toLocaleLowerCase();
    const matches = (records ?? []).filter(record => !term
        || conversationTitle(record).toLocaleLowerCase().includes(term)
        || record.document?.messages.some(message => messageText(message).toLocaleLowerCase().includes(term)));

    const download = async (record: ArchivedCreationConversation) => {
        if (exporting) return;
        setExporting(true);
        try {
            await exportConversation(record);
        } catch {
            message.error("旧创作对话导出失败，请重试。");
        } finally {
            setExporting(false);
        }
    };

    return (
        <AppDrawer open title="旧创作对话" onClose={onClose} size="min(520px, 100vw)">
            {error ? (
                <div role="status" className="flex flex-wrap items-center gap-2">
                    <span>{error}</span>
                    <Button onClick={() => { setError(""); setAttempt(value => value + 1); }}>重新读取</Button>
                </div>
            ) : records === null ? <p role="status">正在读取旧创作对话…</p> : records.length === 0 ? (
                <p>没有旧创作对话。</p>
            ) : selected ? (
                <div className="grid gap-3">
                    <div className="flex flex-wrap gap-2">
                        <Button onClick={() => setSelectedId("")}>返回列表</Button>
                        <Button loading={exporting} onClick={() => void download(selected)}>导出 Markdown</Button>
                    </div>
                    {selected.document?.canvasId ? (
                        <Link to={`/canvas/${encodeURIComponent(selected.document.canvasId)}`}>打开原画布</Link>
                    ) : null}
                    <h3 className="break-words">{conversationTitle(selected)}</h3>
                    {selected.document?.messages.map(message => (
                        <section key={message.id} className="grid gap-1">
                            <strong>{message.role === "user" ? "我" : "创作助手"}</strong>
                            <p className="whitespace-pre-wrap break-words">{messageText(message)}</p>
                            {message.attachments?.length ? <p>附件：{message.attachments.map(file => file.name || "未命名附件").join("、")}</p> : null}
                            {message.resultUrls?.length ? <Link to="/assets">在资产中查找 {message.resultUrls.length} 个生成结果</Link> : null}
                            {message.reasoning?.trim() ? <details>
                                <summary>思考过程</summary>
                                <p className="whitespace-pre-wrap break-words">{message.reasoning}</p>
                            </details> : null}
                        </section>
                    ))}
                </div>
            ) : (
                <div className="grid gap-3">
                    <Input value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="搜索标题或内容" aria-label="搜索旧创作对话" />
                    {matches.length ? <ul className="grid gap-2">
                        {matches.map(record => (
                            <li key={record.id}>
                                <Button className="h-auto max-w-full whitespace-normal text-left" onClick={() => setSelectedId(record.id)}>{conversationTitle(record)}</Button>
                            </li>
                        ))}
                    </ul> : <p>没有找到匹配的对话。</p>}
                </div>
            )}
        </AppDrawer>
    );
}
