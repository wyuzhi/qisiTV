import { createContext, useContext } from "react";

import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

// 批次子图操作条（下载/创建副本/删除）与主图位下载需要调用画布级动作，
// 但画布节点经 CanvasProjectWorldLayers 渲染、不便逐个透传 handler，
// 通过 Context 注入，避免改动 world-layers。无 Provider 时静默降级为 no-op。
export type CanvasNodeActionContextValue = {
    pageUi?: CanvasPageUiStoreHook;
    upload?: (node: CanvasNodeData) => void;
    download?: (node: CanvasNodeData) => void;
    duplicate?: (node: CanvasNodeData) => void;
    deleteNode?: (node: CanvasNodeData) => void;
    /** 合并式更新节点 metadata；扩展节点（如调色）在自己的面板里改参数时用。 */
    updateMetadata?: (nodeId: string, patch: CanvasNodeMetadata) => void;
    /** 更新单个节点；媒体尺寸回写使用它，避免触发全量节点时间戳归并。 */
    updateNode?: (nodeId: string, update: (node: CanvasNodeData) => CanvasNodeData) => void;
    /** 合并延迟提交媒体测量结果，避免首屏图片同时解码时反复刷新画布。 */
    updateMediaNode?: (nodeId: string, update: (node: CanvasNodeData) => CanvasNodeData) => void;
    /** 改节点宽高；图片首次量到真实尺寸后按比例校正节点用。 */
    resizeNode?: (nodeId: string, size: { width: number; height: number }) => void;
    /** 打开节点级肖像排查工作台；任务生命周期由画布页面持有。 */
    /** 全景节点导出截图：上传 dataUrl 并在源节点右侧创建派生图片节点。 */
    addPanoramaCaptureNode?: (node: CanvasNodeData, dataUrl: string, title: string) => Promise<void> | void;
    /** 打开视频片段剪辑工作流（智能剪辑节点复用）。 */
    openVideoSegment?: (node: CanvasNodeData) => void;
    prepareUpscaleResource?: (node: CanvasNodeData) => Promise<string>;
    startUpscaleBatch?: (node: CanvasNodeData, quotes?: import("@/lib/canvas/canvas-upscale").CanvasUpscaleQuote[]) => Promise<void>;
    recoverUpscaleResult?: (node: CanvasNodeData) => Promise<void>;
    stepImageHistory?: (nodeId: string, offset: -1 | 1) => Promise<boolean> | void;
    restorePreviousHistoryImage?: (nodeId: string) => Promise<boolean> | void;
    focusNode?: (nodeId: string) => void;
    editGenerationInput?: (node: CanvasNodeData) => void;
    canEditGenerationInput?: (node: CanvasNodeData) => boolean;
    /** 视频播放器点击「让助手修改此处」时，携带节点与当前时间点直接发送或打开助手草稿。 */
    askVideoAtTime?: (node: CanvasNodeData, seconds: number, instruction?: string, options?: { autoSend?: boolean }) => void;
    /** 图片标注编辑器点击「发给助手重做」时，保存标注节点并把原图与标注图直接发送或送进助手草稿。 */
    sendAnnotationToAssistant?: (node: CanvasNodeData, dataUrl: string, instruction?: string, options?: { autoSend?: boolean }) => Promise<void> | void;
    /** 视频反推提示词结果节点点击「发送到视频节点」时，按编译段数在右侧创建下游视频节点。 */
    spawnReversePromptVideoNodes?: (node: CanvasNodeData) => void;
};

export const CanvasNodeActionContext = createContext<CanvasNodeActionContextValue>({});

export function useCanvasNodeActions() {
    return useContext(CanvasNodeActionContext);
}
