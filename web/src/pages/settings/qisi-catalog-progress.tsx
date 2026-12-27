import { Button } from "antd";
import { LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { QISI_CATALOG_TIMEOUT_MS } from "@/lib/likeai-service";

export function QisiCatalogProgress({ onStop }: { onStop: () => void }) {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const started = performance.now();
        const id = window.setInterval(() => {
            setSeconds(Math.floor((performance.now() - started) / 1000));
        }, 1000);
        return () => window.clearInterval(id);
    }, []);

    const slow = seconds >= 10;
    return (
        <section className="flex min-w-0 flex-1 items-center justify-between gap-2" aria-label="正在读取 qisi API 模型目录">
            <div className="min-w-0 text-xs text-foreground/70">
                <div className="flex flex-wrap items-center gap-1.5 text-foreground">
                    <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden />
                    <span>正在读取模型</span>
                    <span role="timer" className="tabular-nums">{seconds} 秒</span>
                </div>
                <div role="status" className="mt-1">{slow ? `最多等待 ${QISI_CATALOG_TIMEOUT_MS / 1000} 秒` : "只获取可用模型列表"}</div>
            </div>
            <Button className="shrink-0" htmlType="button" onClick={onStop}>停止读取</Button>
        </section>
    );
}
