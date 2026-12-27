import { useState } from "react";
import { Button, Segmented } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { ImagePlus } from "lucide-react";

import { MAX_UPSCALE_LONG_EDGE, resolveUpscaleSize, type ImageUpscaleAlgorithm, type ImageUpscaleParams } from "@/lib/canvas/canvas-image-data";

export type CanvasImageUpscaleParams = ImageUpscaleParams;

const algorithms: Array<{ value: ImageUpscaleAlgorithm; title: string; description: string }> = [
    { value: "high", title: "高质量插值", description: "适合照片和细节图" },
    { value: "bilinear", title: "双线性", description: "平滑、速度快" },
    { value: "nearest", title: "最近邻", description: "适合像素风格" },
];

const targetOptions = [
    { label: "1K", value: 1024 },
    { label: "2K", value: 2048 },
    { label: "4K", value: MAX_UPSCALE_LONG_EDGE },
];

const defaultParams: CanvasImageUpscaleParams = {
    targetLongEdge: 2048,
    algorithm: "high",
};

export function CanvasNodeUpscaleDialog({ dataUrl, open, onClose, onConfirm }: { dataUrl: string; open: boolean; onClose: () => void; onConfirm: (params: CanvasImageUpscaleParams) => void }) {
    const [params, setParams] = useState<CanvasImageUpscaleParams>(defaultParams);
    const [result, setResult] = useState<{ source: string; size: { width: number; height: number } | null }>();
    const image = result?.source === dataUrl ? result.size : undefined;
    const sourceLongEdge = image ? Math.max(image.width, image.height) : 0;
    const outputSize = image ? resolveUpscaleSize(image.width, image.height, params.targetLongEdge) : null;
    const canUpscale = Boolean(image && sourceLongEdge < params.targetLongEdge && params.targetLongEdge <= MAX_UPSCALE_LONG_EDGE);
    const reachedMax = sourceLongEdge >= MAX_UPSCALE_LONG_EDGE;

    function onImageReady(width: number, height: number) {
        const size = width > 0 && height > 0 ? { width, height } : null;
        setResult({ source: dataUrl, size });
        const target = targetOptions.find(option => Math.max(width, height) < option.value);
        setParams({ ...defaultParams, targetLongEdge: target?.value ?? MAX_UPSCALE_LONG_EDGE });
    }

    const footer = (
        <div className="flex flex-wrap items-center justify-between gap-2 text-start">
            <div role="status" className="flex flex-col text-xs sm:flex-row sm:items-center sm:gap-3">
                <span className="opacity-70">输出尺寸</span>
                <span className="font-semibold tabular-nums sm:text-sm">{outputSize ? `${outputSize.width} x ${outputSize.height} px` : "未知"}</span>
            </div>
            <Button type="primary" icon={<ImagePlus className="size-4" />} disabled={!canUpscale} onClick={() => onConfirm(params)}>
                生成放大图
            </Button>
        </div>
    );

    return (
        <AppModal
            title="调整尺寸"
            open={open && Boolean(dataUrl)}
            onCancel={onClose}
            width={820}
            footer={footer}
            scrollBody
            styles={{ body: { maxHeight: "calc(100dvh - 184px)" } }}
        >
            <div className="space-y-4">
                <p className="text-sm opacity-70">在本机放大图片并另存为新节点，保留原图。插值放大不会补回缺失的细节。</p>
                <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_360px]">
                    <div className="min-w-0 rounded-xl border p-3">
                        <div className="flex h-[clamp(80px,23dvh,160px)] items-center justify-center rounded-lg bg-black/5 md:h-[clamp(164px,40dvh,320px)]">
                            {image === null ? (
                                <p role="alert" className="px-4 text-sm">原图无法显示。请检查文件是否完整，或重新导入图片。</p>
                            ) : (
                                <img
                                    src={dataUrl}
                                    alt="待调整尺寸的原图"
                                    className="max-h-full max-w-full rounded-lg object-contain shadow-xl"
                                    draggable={false}
                                    onLoad={({ currentTarget }) => onImageReady(currentTarget.naturalWidth, currentTarget.naturalHeight)}
                                    onError={() => onImageReady(0, 0)}
                                />
                            )}
                        </div>
                        <div className="mt-2 flex items-center justify-between text-xs tabular-nums sm:text-sm">
                            <span className="opacity-60">源图</span>
                            <span className="font-semibold">{image ? `${image.width} x ${image.height} px` : image === null ? "读取失败" : "读取中"}</span>
                        </div>
                    </div>
                    <div className="min-w-0 space-y-4">
                        <div className="space-y-2">
                            <div className="font-medium opacity-75">目标长边</div>
                            <Segmented
                                block
                                disabled={!image}
                                value={params.targetLongEdge}
                                options={targetOptions.map((option) => ({
                                    label: <span>{option.label}<span className="hidden sm:inline"> · {option.value}px</span></span>,
                                    value: option.value,
                                    disabled: Boolean(image && sourceLongEdge >= option.value),
                                }))}
                                onChange={(value) => setParams((current) => ({ ...current, targetLongEdge: Number(value) }))}
                            />
                            {image && !canUpscale ? <div className="text-xs font-medium text-[#ef4444]">{reachedMax ? "图片已达到 4K，无需放大" : "原图长边已达到所选尺寸"}</div> : null}
                        </div>
                        <div className="space-y-2">
                            <div className="font-medium opacity-75">放大算法</div>
                            <Segmented
                                block
                                disabled={!image}
                                value={params.algorithm}
                                options={algorithms.map((item) => ({
                                    value: item.value,
                                    label: <span className="text-xs sm:text-sm">{item.title}</span>,
                                }))}
                                onChange={(value) => setParams((current) => ({ ...current, algorithm: value as ImageUpscaleAlgorithm }))}
                            />
                            <p className="text-xs opacity-70">{algorithms.find((item) => item.value === params.algorithm)?.description}</p>
                        </div>
                    </div>
                </div>
            </div>
        </AppModal>
    );
}
