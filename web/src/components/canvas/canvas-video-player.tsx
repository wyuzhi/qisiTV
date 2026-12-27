import { CanvasToolError, lazyCanvasTool } from "./lazy-canvas-tool";

export const CanvasVideoPlayer = lazyCanvasTool(
    () => import("@/components/video-player").then(module => module.VideoPlayer),
    (_, retry) => (
        <div className="grid h-full w-full place-items-center overflow-auto p-3 text-sm">
            {retry ? <CanvasToolError retry={retry} title="播放器" /> : <span role="status">正在读取播放器…</span>}
        </div>
    ),
);
