import { ArrowUp, LoaderCircle, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";

import { cn } from "@/lib/utils";

type Props = {
    title: string;
    placeholder: string;
    busy?: boolean;
    allowEmptySend?: boolean;
    className?: string;
    onClose: () => void;
    onSubmit: (instruction: string, options: { autoSend: boolean }) => void | Promise<void>;
};

function stopCanvasPropagation(event: SyntheticEvent) {
    event.stopPropagation();
}

/**
 * 画布媒体原地返工气泡：用于图片涂鸦标注与视频时间点局部精修，
 * 支持回车直接发送给助手，也可降级填入右侧对话框继续补充。
 */
export function CanvasAssistantReworkBubble({
    title,
    placeholder,
    busy = false,
    allowEmptySend = false,
    className,
    onClose,
    onSubmit,
}: Props) {
    const [text, setText] = useState("");
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        inputRef.current?.focus();
    }, []);

    const canDirectSend = !busy && (allowEmptySend || text.trim().length > 0);

    const submit = (autoSend: boolean) => {
        if (busy) return;
        if (autoSend && !canDirectSend) return;
        void onSubmit(text.trim(), { autoSend });
    };

    const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
            event.preventDefault();
            if (!busy) onClose();
        }
    };

    return (
        <div
            role="dialog"
            aria-label={title}
            data-canvas-keyboard-scope
            data-canvas-no-zoom="true"
            className={cn(
                "pointer-events-auto flex w-[min(360px,calc(100vw-32px))] flex-col gap-2 rounded-2xl border border-white/14 bg-[#1f1f22]/96 p-2.5 text-white shadow-2xl backdrop-blur-xl",
                className,
            )}
            onPointerDown={stopCanvasPropagation}
            onMouseDown={stopCanvasPropagation}
            onClick={stopCanvasPropagation}
            onDoubleClick={stopCanvasPropagation}
            onWheel={stopCanvasPropagation}
            onKeyDown={handleContainerKeyDown}
        >
            <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-white/90">
                    <Sparkles className="size-3.5 text-amber-300" aria-hidden="true" />
                    <span>{title}</span>
                </span>
                <button
                    type="button"
                    aria-label="关闭修改气泡"
                    disabled={busy}
                    className="grid size-6 place-items-center rounded-lg text-white/70 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                    onClick={onClose}
                >
                    <X className="size-3.5" aria-hidden="true" />
                </button>
            </div>
            <div className="flex items-center gap-1.5">
                <input
                    ref={inputRef}
                    type="text"
                    aria-label={title}
                    value={text}
                    disabled={busy}
                    placeholder={placeholder}
                    className="h-8 min-w-0 flex-1 rounded-xl border border-white/16 bg-white/10 px-2.5 text-xs text-white placeholder:text-white/60 outline-none focus:border-white/45"
                    onChange={(event) => setText(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter" && !event.shiftKey) {
                            event.stopPropagation();
                            event.preventDefault();
                            submit(true);
                        }
                    }}
                />
                <button
                    type="button"
                    aria-label="直接发送给助手"
                    disabled={!canDirectSend}
                    onClick={() => submit(true)}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl bg-white px-2.5 text-xs font-medium text-neutral-950 transition hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                    {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-3.5" aria-hidden="true" />}
                    <span>发送</span>
                </button>
            </div>
            <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] text-white/70">
                <span>Enter 直接发送 · Esc 关闭</span>
                <button
                    type="button"
                    disabled={busy}
                    onClick={() => submit(false)}
                    className="rounded-md px-1.5 py-0.5 text-white/85 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                >
                    填到对话框
                </button>
            </div>
        </div>
    );
}
