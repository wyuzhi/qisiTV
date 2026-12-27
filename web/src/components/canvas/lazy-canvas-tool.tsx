import { Button } from "antd";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { Suspense, use, useEffect, useState, type ComponentType, type ReactNode } from "react";

import { AppModal } from "@/components/ui/product/app-modal";

type ToolExit = { onClose: () => void } | { onCancel: () => void };

/** 只缓存已加载的工具和进行中的请求。失败不触发自动重试，也不再抛到画布路由。 */
export function lazyCanvasTool<P extends object>(
    load: () => Promise<ComponentType<P>>,
    placeholder: (props: P, retry?: () => void) => ReactNode,
) {
    type Attempt = Promise<ComponentType<P> | null>;
    let current: Attempt | undefined;
    function read(): Attempt {
        current ??= Promise.resolve().then(load).catch(() => {
            current = undefined;
            return null;
        });
        return current;
    }

    function Content({ attempt, input, retry }: { attempt: Attempt; input: P; retry: () => void }) {
        const Tool = use(attempt);
        return Tool ? <Tool {...input} /> : placeholder(input, retry);
    }

    return function CanvasTool(props: P) {
        // 固定本次打开的请求，避免外层画布刷新状态时自动重试。
        const [attempt, setAttempt] = useState(read);
        return (
            <Suspense fallback={placeholder(props)}>
                <Content attempt={attempt} input={props} retry={() => setAttempt(read())} />
            </Suspense>
        );
    };
}

function ToolMessage({ title }: { title: string }) {
    return (
        <div className="flex items-start gap-2 text-sm leading-6" role="alert">
            <CircleAlert aria-hidden className="mt-1 size-4 shrink-0" />
            <span>{title}加载失败。请检查网络后重试。若仍无法加载，请先确认画布已保存，再刷新网页。</span>
        </div>
    );
}

export function CanvasToolError({ title, retry }: { title: string; retry: () => void }) {
    return (
        <div className="m-auto flex max-h-full max-w-sm flex-col items-center gap-3 overflow-auto p-3">
            <ToolMessage title={title} />
            <Button onClick={retry}>重新加载</Button>
        </div>
    );
}

type NoticeProps = {
    title: string;
    onClose: () => void;
    retry?: () => void;
    errorMessage?: string;
};

export function CanvasToolNotice({ title, retry, errorMessage, onClose }: NoticeProps) {
    const failed = Boolean(retry || errorMessage);
    const [visible, setVisible] = useState(false);
    const [trigger] = useState(() => typeof document === "undefined" ? null : document.activeElement);
    useEffect(() => {
        const timer = window.setTimeout(() => setVisible(true), 220);
        return () => window.clearTimeout(timer);
    }, []);
    if (!visible && !failed) return null;

    function close() {
        onClose();
        requestAnimationFrame(() => {
            if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body) {
                trigger.focus({ preventScroll: true });
            }
        });
    }

    function reload() {
        setVisible(true);
        retry?.();
    }

    return (
        <AppModal
            open
            title={title}
            width={420}
            onCancel={close}
            footer={(
                <>
                    <Button onClick={close}>{failed ? "关闭" : "取消等待"}</Button>
                    {retry && <Button type="primary" onClick={reload}>重新加载</Button>}
                </>
            )}
        >
            {errorMessage ? <div role="alert">{errorMessage}</div> : retry ? <ToolMessage title={title} /> : (
                <div role="status" className="flex items-center gap-2 text-sm">
                    <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />
                    正在打开{title}…
                </div>
            )}
        </AppModal>
    );
}

export function lazyCanvasDialog<P extends ToolExit>(title: string, load: () => Promise<ComponentType<P>>) {
    return lazyCanvasTool(load, (props, retry) => (
        <CanvasToolNotice title={title} retry={retry} onClose={"onClose" in props ? props.onClose : props.onCancel} />
    ));
}
