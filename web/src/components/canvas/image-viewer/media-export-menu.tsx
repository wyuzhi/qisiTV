import { App } from "antd";
import { ChevronDown, Copy, Download } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

import type { CanvasTheme } from "@/lib/canvas-theme";

type Props = {
    theme: CanvasTheme;
    onDownload: () => Promise<string | void>;
    onCopy?: () => Promise<string | void>;
};

type ExportFeedback = {
    kind: "success" | "error";
    text: string;
};

export function MediaExportMenu({ theme, onDownload, onCopy }: Props) {
    const { message } = App.useApp();
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState<ExportFeedback | null>(null);
    const group = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const feedbackTimerRef = useRef<number | null>(null);
    const mountedRef = useRef(true);
    const id = useId();

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (feedbackTimerRef.current !== null) {
                window.clearTimeout(feedbackTimerRef.current);
                feedbackTimerRef.current = null;
            }
        };
    }, []);

    useEffect(() => {
        if (!open) return;
        const dismiss = (event: PointerEvent) => {
            if (!group.current?.contains(event.target as Node)) setOpen(false);
        };
        document.addEventListener("pointerdown", dismiss, true);
        return () => document.removeEventListener("pointerdown", dismiss, true);
    }, [open]);

    const showFeedback = (next: ExportFeedback) => {
        if (!mountedRef.current) return;
        if (feedbackTimerRef.current !== null) {
            window.clearTimeout(feedbackTimerRef.current);
        }
        setFeedback(next);
        feedbackTimerRef.current = window.setTimeout(() => {
            feedbackTimerRef.current = null;
            if (mountedRef.current) setFeedback(null);
        }, next.kind === "error" ? 4500 : 2800);
    };

    const run = async (action: () => Promise<string | void>) => {
        setOpen(false);
        trigger.current?.focus();
        setBusy(true);
        try {
            const notice = await action();
            if (typeof notice === "string" && notice.trim()) {
                showFeedback({ kind: "success", text: notice.trim() });
            }
        } catch (err) {
            const text = err instanceof Error && err.message.trim() ? err.message.trim() : "操作失败，请重试";
            showFeedback({ kind: "error", text });
            message.error(text);
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    };

    return (
        <div
            ref={group}
            className="relative flex items-center gap-2"
            onKeyDown={(event) => {
                if (open && event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setOpen(false);
                    trigger.current?.focus();
                }
            }}
        >
            {feedback ? (
                <span
                    data-testid="media-export-feedback"
                    role={feedback.kind === "error" ? "alert" : "status"}
                    className="max-w-[220px] truncate rounded-[var(--r-sm)] border px-2 py-1 text-[11px] leading-tight"
                    style={
                        feedback.kind === "error"
                            ? {
                                  background: "color-mix(in srgb, var(--destructive) 12%, transparent)",
                                  borderColor: "color-mix(in srgb, var(--destructive) 36%, transparent)",
                                  color: "var(--destructive-hover)",
                              }
                            : {
                                  background: theme.toolbar.itemHover,
                                  borderColor: theme.toolbar.border,
                                  color: theme.node.text,
                              }
                    }
                    title={feedback.text}
                >
                    {feedback.text}
                </span>
            ) : null}
            <button ref={trigger} type="button" aria-expanded={onCopy ? open : undefined} aria-controls={open ? id : undefined}
                aria-label={onCopy ? "下载与复制图片" : "下载视频"} disabled={busy} onClick={() => onCopy ? setOpen(!open) : void run(onDownload)}
                className="inline-flex h-8 items-center gap-1.5 rounded-[var(--r-md)] px-2.5 disabled:opacity-50"
                style={{ background: theme.toolbar.itemHover }}>
                <Download className="size-3.5" />
                <span className="hidden sm:inline">下载</span>
                {onCopy && <ChevronDown className="size-3" />}
            </button>
            {open && onCopy && (
                <div id={id} role="group" aria-label="图片操作" className="workspace-popup-enter media-export-menu"
                    style={{ background: theme.node.panel, borderColor: theme.toolbar.border, "--viewer-item-hover": theme.toolbar.itemHover } as CSSProperties}>
                    <button
                        type="button"
                        data-testid="canvas-image-download"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => void run(onDownload)}
                    >
                        <Download className="size-3.5" />下载原图
                    </button>
                    <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => void run(onCopy)}
                    >
                        <Copy className="size-3.5" />复制图片
                    </button>
                </div>
            )}
        </div>
    );
}
