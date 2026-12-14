import { App } from "antd";
import { useEffect } from "react";
import { registerVideoConfirmation, videoPrice } from "@/lib/qisi-video";

/** One explicit, cancellable approval per order. No images leave the device before this point. */
export function QisiVideoConfirmation() {
    const { modal } = App.useApp();
    useEffect(() => registerVideoConfirmation((order, signal) => new Promise<void>((resolve, reject) => {
        const amount = videoPrice(order.amount);
        const expire = new Date(order.expiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        const cancel = () => reject(new DOMException("已取消视频生成，未扣款", "AbortError"));
        const dialog = modal.confirm({
            title: "确认生成 1 条视频",
            icon: null,
            width: 428,
            autoFocusButton: "cancel",
            content: <div className="flex flex-col gap-3 text-sm">
                <div className="rounded-xl border border-border bg-muted/40 p-4">
                    <div className="flex items-baseline justify-between gap-2">
                        <strong>{order.title}</strong>
                        <strong className="text-xl tabular-nums">{amount}</strong>
                    </div>
                    <div className="mt-1 text-muted-foreground">
                        {order.duration} 秒 · {order.resolution} · {order.aspectRatio === "adaptive" ? "自适应" : order.aspectRatio} · {order.audio ? "有声" : "静音"}
                    </div>
                    <div className="mt-2 text-xs text-muted-foreground">
                        {order.images ? order.frames ? order.images === 2 ? "首尾帧各 1 张" : "首帧 1 张" : "参考图 " + order.images + " 张" : "文字生成视频"}
                        {order.batchCount && order.batchCount > 1 ? " · 本批 " + order.batchCount + " 条，逐条确认" : null}
                    </div>
                    <p className="mt-2 line-clamp-3 break-words">{order.prompt}</p>
                </div>
                <p>从 qisi API 余额预扣，失败确认后自动退回。报价有效至 {expire}。</p>
                <p className="text-xs leading-5 text-muted-foreground">确认后将把本次提示词{order.images ? "和所选图片" : ""}交给 qisi API 及视频服务商处理。关闭画布不会取消已提交的订单。</p>
            </div>,
            okText: "确认支付 " + amount,
            cancelText: "取消",
            onOk: () => {
                if (Date.now() >= order.expiresAt) reject(new Error("视频报价已过期，请重新获取报价。尚未扣款。"));
                else resolve();
            },
            onCancel: cancel,
            afterClose: () => { signal?.removeEventListener("abort", abort); cancel(); },
        });
        const abort = () => { dialog.destroy(); cancel(); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
    })), [modal]);
    return null;
}
