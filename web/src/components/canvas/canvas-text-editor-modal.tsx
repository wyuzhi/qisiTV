import { App, Button, Input } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Bold, Code2, Eye, Heading1, Heading2, Italic, Link2, List, Pencil, Quote, Save, X } from "lucide-react";

import { Tooltip } from "@/components/ui/base/tooltip";
import { AppModal } from "@/components/ui/product/app-modal";
import { canvasThemes } from "@/lib/canvas-theme";
import { extractCanvasRichTextPlainText, isSafeCanvasRichTextLink } from "@/lib/canvas/canvas-rich-text";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

type CanvasTextEditorModalProps = {
    node: CanvasNodeData | null;
    open: boolean;
    onClose: () => void;
    onSave: (nodeId: string, title: string, content: string, richText?: Record<string, unknown>) => Promise<void> | void;
};

export function CanvasTextEditorModal({ node, open, onClose, onSave }: CanvasTextEditorModalProps) {
    const { message, modal } = App.useApp();
    const theme = canvasThemes[useActiveTheme()];
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const [title, setTitle] = useState("");
    const [content, setContent] = useState("");
    const [preview, setPreview] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open || !node) return;
        const initialContent = node.metadata?.content?.trim()
            ? node.metadata.content
            : extractCanvasRichTextPlainText(node.metadata?.richText);
        setTitle(node.title || "文本");
        setContent(initialContent);
        setPreview(false);
        setDirty(false);
        setSaving(false);
        const timer = window.setTimeout(() => textareaRef.current?.focus(), 0);
        return () => window.clearTimeout(timer);
    }, [node?.id, open]);

    const characterCount = content.length;
    const wordCount = useMemo(() => countWords(content), [content]);

    const save = async () => {
        if (!node || !dirty || saving) return;
        setSaving(true);
        try {
            await onSave(node.id, title.trim() || "文本", content.trimEnd(), undefined);
            setDirty(false);
            message.success("文本节点已保存");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "文本保存失败");
        } finally {
            setSaving(false);
        }
    };

    const close = () => {
        if (!dirty || saving) return onClose();
        modal.confirm({
            title: "放弃未保存的修改？",
            content: "关闭后，本次文本编辑不会写回画布节点。",
            okText: "放弃修改",
            cancelText: "继续编辑",
            onOk: onClose,
        });
    };

    useEffect(() => {
        if (!open) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            void save();
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [content, dirty, node?.id, open, saving, title]);

    const wrapSelection = (before: string, after = "", placeholder = "") => {
        const el = textareaRef.current;
        if (preview || !el) return;
        const start = el.selectionStart ?? content.length;
        const end = el.selectionEnd ?? content.length;
        const selected = content.slice(start, end) || placeholder;
        const next = `${content.slice(0, start)}${before}${selected}${after}${content.slice(end)}`;
        setContent(next);
        setDirty(true);
        requestAnimationFrame(() => {
            el.focus();
            const cursorStart = start + before.length;
            el.setSelectionRange(cursorStart, cursorStart + selected.length);
        });
    };

    const prefixLine = (prefix: string) => {
        const el = textareaRef.current;
        if (preview || !el) return;
        const start = el.selectionStart ?? 0;
        const lineStart = content.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
        const next = `${content.slice(0, lineStart)}${prefix}${content.slice(lineStart)}`;
        setContent(next);
        setDirty(true);
        requestAnimationFrame(() => {
            el.focus();
            el.setSelectionRange(start + prefix.length, start + prefix.length);
        });
    };

    return (
        <AppModal
            className="canvas-text-editor-modal"
            open={open && Boolean(node)}
            title={null}
            footer={null}
            closable={false}
            centered
            destroyOnHidden
            width="min(980px, calc(100vw - 24px))"
            onCancel={close}
            flush
            styles={{ container: { borderRadius: 10 } }}
        >
            <section className="flex h-[min(86dvh,780px)] flex-col overflow-hidden" style={{ background: theme.node.panel, color: theme.node.text }}>
                <header className="flex h-13 shrink-0 items-center gap-3 border-b px-3" style={{ borderColor: theme.node.stroke }}>
                    <Input
                        variant="borderless"
                        value={title}
                        onChange={(event) => { setTitle(event.target.value); setDirty(true); }}
                        style={{ paddingLeft: 4, paddingRight: 4, height: 36 }}
                        className="min-w-0 max-w-[360px] flex-1 text-sm font-semibold"
                        placeholder="文本节点标题"
                        aria-label="文本节点标题"
                    />
                    <span className="hidden shrink-0 text-[var(--fs-label)] sm:inline" style={{ color: theme.node.muted }}>
                        {characterCount.toLocaleString("zh-CN")} 字 · {wordCount.toLocaleString("zh-CN")} 词
                    </span>
                    <span className="ml-auto hidden text-[var(--fs-label)] sm:inline" style={{ color: dirty ? theme.accent.primary : theme.node.muted }}>
                        {dirty ? "有未保存修改" : "已保存"}
                    </span>
                    <Button size="small" type="primary" icon={<Save className="size-3.5" />} loading={saving} disabled={!dirty} onClick={() => void save()}>
                        保存
                    </Button>
                    <Tooltip title="关闭">
                        <Button size="small" type="text" icon={<X className="size-4" />} aria-label="关闭文本编辑器" onClick={close} />
                    </Tooltip>
                </header>

                <div className="hide-scrollbar flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b px-3" style={{ borderColor: theme.node.stroke, background: theme.node.panel }}>
                    <ToolIconButton label="标题 1" disabled={preview} onClick={() => prefixLine("# ")}><Heading1 className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="标题 2" disabled={preview} onClick={() => prefixLine("## ")}><Heading2 className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="粗体" disabled={preview} onClick={() => wrapSelection("**", "**", "加粗文本")}><Bold className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="斜体" disabled={preview} onClick={() => wrapSelection("*", "*", "斜体文本")}><Italic className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="列表" disabled={preview} onClick={() => prefixLine("- ")}><List className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="引用" disabled={preview} onClick={() => prefixLine("> ")}><Quote className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="行内代码" disabled={preview} onClick={() => wrapSelection("`", "`", "code")}><Code2 className="size-3.5" /></ToolIconButton>
                    <ToolIconButton label="链接" disabled={preview} onClick={() => wrapSelection("[", "](https://)", "链接文字")}><Link2 className="size-3.5" /></ToolIconButton>
                    <div className="ml-auto flex items-center gap-1">
                        <button
                            type="button"
                            aria-pressed={preview}
                            className="inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ borderColor: theme.node.stroke, color: preview ? theme.accent.primary : theme.node.muted }}
                            onClick={() => setPreview((value) => !value)}
                        >
                            {preview ? <><Pencil className="size-3.5" />返回编辑</> : <><Eye className="size-3.5" />Markdown 预览</>}
                        </button>
                    </div>
                </div>

                <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto" style={{ background: theme.canvas.background }}>
                    {preview ? (
                        <article className="mx-auto min-h-full w-full max-w-[820px] px-8 py-6 text-[var(--fs-body)] leading-7 [&_a]:underline [&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:pl-4 [&_blockquote]:opacity-75 [&_code]:rounded [&_code]:bg-black/6 [&_code]:px-1 [&_code]:py-0.5 dark:[&_code]:bg-white/8 [&_h1]:mb-3 [&_h1]:mt-5 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-xl [&_h2]:font-semibold [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-black/85 [&_pre]:p-3 [&_pre]:text-white [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-6">
                            {content.trim() ? (
                                <ReactMarkdown
                                    remarkPlugins={[remarkGfm]}
                                    skipHtml
                                    components={{
                                        a: ({ node: _node, href, ...props }) => (
                                            <a
                                                {...props}
                                                href={href && isSafeCanvasRichTextLink(href) ? href : undefined}
                                                target="_blank"
                                                rel="noopener noreferrer nofollow"
                                            />
                                        ),
                                    }}
                                >
                                    {content}
                                </ReactMarkdown>
                            ) : (
                                <p style={{ color: theme.node.muted }}>暂无内容</p>
                            )}
                        </article>
                    ) : (
                        <div className="mx-auto flex min-h-full w-full max-w-[820px] flex-col">
                            <textarea
                                ref={textareaRef}
                                value={content}
                                onChange={(event) => { setContent(event.target.value); setDirty(true); }}
                                placeholder="输入文本或 Markdown 内容…"
                                aria-label="文本节点编辑区"
                                className="min-h-[calc(min(86dvh,780px)-124px)] w-full flex-1 resize-none border-0 bg-transparent px-8 py-6 text-[var(--fs-body-lg)] leading-7 outline-none sm:px-10"
                                style={{ color: theme.node.text }}
                            />
                        </div>
                    )}
                </div>

                <footer className="flex h-8 shrink-0 items-center gap-3 border-t px-3 text-[var(--fs-tiny)]" style={{ borderColor: theme.node.stroke, color: theme.node.muted }}>
                    <span className="hidden sm:inline">支持纯文本与 Markdown 排版预览</span>
                    <span className="ml-auto">Ctrl/⌘S 保存</span>
                </footer>
            </section>
        </AppModal>
    );
}

function ToolIconButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
    return (
        <Tooltip title={label}>
            <button
                type="button"
                aria-label={label}
                disabled={disabled}
                className="grid size-7 shrink-0 place-items-center rounded-md opacity-75 transition hover:bg-black/5 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:hover:bg-white/10"
                onClick={onClick}
            >
                {children}
            </button>
        </Tooltip>
    );
}

function countWords(text: string): number {
    const trimmed = text.trim();
    if (!trimmed) return 0;
    const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (trimmed.replace(/[\u4e00-\u9fff]/g, " ").match(/\S+/g) || []).length;
    return cjk + latin;
}
