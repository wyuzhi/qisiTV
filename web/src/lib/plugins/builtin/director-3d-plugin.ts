import { useSyncExternalStore } from "react";

import { getRegisteredPlugin, registerPlugin } from "@/lib/plugins/plugin-registry";
import { PLUGIN_API_VERSION_V2, type PluginInstallation, type PluginManifestV2 } from "@/lib/plugins/plugin-types";
import type { PluginState } from "@/services/api/plugins";
import { usePluginStore } from "@/stores/use-plugin-store";

export const DIRECTOR_3D_PLUGIN_ID = "beeftv-plugin-director-3d" as const;

export const director3DPluginManifest: PluginManifestV2 = {
    apiVersion: PLUGIN_API_VERSION_V2,
    id: DIRECTOR_3D_PLUGIN_ID,
    name: "3D 导演台",
    version: "1.0.0",
    author: "BeefTV",
    trusted: true,
    description: "提供 3D 分镜布景、摄影机机位推拉摇移、角色骨骼摆姿与白模出图工作台；默认关闭，需要专业 3D 运镜布景时按需开启。",
    documentation: [
        "# 3D 导演台插件",
        "",
        "默认关闭，以保持普通创作画布与新建菜单轻量简洁。",
        "",
        "## 开启后可获得",
        "- 在画布创建菜单与右键菜单中出现「导演台」入口",
        "- 支持新建并打开 3D 导演台工作台（分镜布景、摄影机运镜、角色摆姿、白模与多视角出图）",
        "- 历史画布中已有的导演台节点数据会完整保留，开启插件后即可立即继续编辑",
    ].join("\n"),
    surfaces: ["node", "fullscreen"],
    permissions: ["canvas.read", "canvas.write", "media.read"],
    contributes: {},
};

export function registerDirector3DPlugin() {
    if (getRegisteredPlugin(DIRECTOR_3D_PLUGIN_ID)) return;
    registerPlugin({
        source: "bundled",
        manifest: director3DPluginManifest,
    });
}

export function isDirector3DPluginEnabled(
    installations: readonly PluginInstallation[],
    pluginStates: Record<string, PluginState>,
): boolean {
    const serverState = pluginStates[DIRECTOR_3D_PLUGIN_ID];
    if (serverState) return serverState.effectiveEnabled;
    return Boolean(installations.find((item) => item.manifest.id === DIRECTOR_3D_PLUGIN_ID)?.enabled);
}

export function isDirector3DPluginCurrentlyEnabled(): boolean {
    const state = usePluginStore.getState();
    return isDirector3DPluginEnabled(state.installations, state.pluginStates);
}

export function useDirector3DPluginEnabled(): boolean {
    return useSyncExternalStore(
        usePluginStore.subscribe,
        isDirector3DPluginCurrentlyEnabled,
        isDirector3DPluginCurrentlyEnabled,
    );
}
