import { Layers3, PlugZap } from "lucide-react";

import { CanvasDirectorNodePanel } from "@/components/canvas/director/canvas-director-node-panel";
import type { canvasThemes } from "@/lib/canvas-theme";
import { DIRECTOR_3D_PLUGIN_ID, useDirector3DPluginEnabled } from "@/lib/plugins/builtin/director-3d-plugin";
import { usePluginStore } from "@/stores/use-plugin-store";
import type { CanvasNodeData } from "@/types/canvas";
import type { DirectorScene } from "@/types/director";

type CanvasDirectorPluginGateProps = {
    node: CanvasNodeData;
    scene: DirectorScene | null;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    readNodeContent: (nodeId?: string) => string | undefined;
    readNodeStorageKey?: (nodeId?: string) => string | undefined;
    professional?: boolean;
    onOpen: () => void;
};

export function CanvasDirectorPluginGate({
    node,
    scene,
    theme,
    readNodeContent,
    readNodeStorageKey,
    professional = true,
    onOpen,
}: CanvasDirectorPluginGateProps) {
    const enabled = useDirector3DPluginEnabled();

    if (enabled) {
        return (
            <CanvasDirectorNodePanel
                node={node}
                scene={scene}
                readNodeContent={readNodeContent}
                readNodeStorageKey={readNodeStorageKey}
                professional={professional}
                onOpen={onOpen}
            />
        );
    }

    return (
        <div
            data-director-plugin-disabled="true"
            className="flex h-full w-full flex-col items-center justify-center gap-3 p-5 text-center"
            style={{ background: theme.node.panel, color: theme.node.text }}
        >
            <div
                className="grid size-11 place-items-center rounded-2xl border"
                style={{ background: theme.spatial.surface, borderColor: theme.toolbar.border }}
            >
                <Layers3 className="size-5 opacity-75" />
            </div>
            <div className="max-w-[260px] space-y-1">
                <div className="text-sm font-semibold">3D 导演台插件未启用</div>
                <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                    已保留此节点的 3D 场景与镜头数据，开启插件后即可继续编辑。
                </p>
            </div>
            <button
                type="button"
                data-canvas-no-zoom
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold transition hover:brightness-110"
                style={{ background: theme.accent.primary, color: theme.accent.onPrimary, border: `1px solid ${theme.toolbar.border}` }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                    event.stopPropagation();
                    usePluginStore.getState().setEnabled(DIRECTOR_3D_PLUGIN_ID, true);
                }}
            >
                <PlugZap className="size-3.5" />
                启用 3D 导演台
            </button>
        </div>
    );
}
