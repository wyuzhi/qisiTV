import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasDirectorPluginGate } from "@/components/canvas/director/canvas-director-plugin-gate";
import { canvasThemes } from "@/lib/canvas-theme";
import "@/lib/plugins/builtin";
import {
    DIRECTOR_3D_PLUGIN_ID,
    isDirector3DPluginEnabled,
    registerDirector3DPlugin,
} from "@/lib/plugins/builtin/director-3d-plugin";
import { isOfficialApplicationPluginId } from "@/lib/plugins/official-applications";
import { getRegisteredPlugin } from "@/lib/plugins/plugin-registry";
import { usePluginStore } from "@/stores/use-plugin-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const directorNode: CanvasNodeData = {
    id: "director-1",
    type: CanvasNodeType.Director,
    title: "3D 导演台 1",
    position: { x: 0, y: 0 },
    width: 360,
    height: 260,
    metadata: { directorSceneId: "scene-1" },
};

afterEach(() => {
    usePluginStore.setState({ installations: [], pluginStates: {}, runtimeStatuses: {} });
});

describe("3D director workbench pluginization", () => {
    test("registers as a bundled official application plugin and defaults to disabled", () => {
        registerDirector3DPlugin();
        const plugin = getRegisteredPlugin(DIRECTOR_3D_PLUGIN_ID);
        expect(plugin).toBeDefined();
        expect(plugin?.source).toBe("bundled");
        expect(plugin?.manifest.name).toBe("3D 导演台");
        expect(isOfficialApplicationPluginId(DIRECTOR_3D_PLUGIN_ID)).toBe(true);
        expect(isDirector3DPluginEnabled([], {})).toBe(false);

        usePluginStore.getState().ensurePlugin(plugin!.manifest);
        const state = usePluginStore.getState();
        expect(isDirector3DPluginEnabled(state.installations, state.pluginStates)).toBe(false);
    });

    test("renders one-click enable card when disabled and reveals CanvasDirectorNodePanel when enabled", () => {
        const disabledMarkup = renderToStaticMarkup(
            <CanvasDirectorPluginGate
                node={directorNode}
                scene={null}
                theme={canvasThemes.dark}
                readNodeContent={() => undefined}
                onOpen={() => {}}
            />,
        );
        expect(disabledMarkup).toContain('data-director-plugin-disabled="true"');
        expect(disabledMarkup).toContain("3D 导演台插件未启用");
        expect(disabledMarkup).toContain("启用 3D 导演台");

        usePluginStore.getState().setEnabled(DIRECTOR_3D_PLUGIN_ID, true);
        const enabledMarkup = renderToStaticMarkup(
            <CanvasDirectorPluginGate
                node={directorNode}
                scene={null}
                theme={canvasThemes.dark}
                readNodeContent={() => undefined}
                onOpen={() => {}}
            />,
        );
        expect(enabledMarkup).not.toContain('data-director-plugin-disabled="true"');
        expect(enabledMarkup).not.toContain("3D 导演台插件未启用");
    });
});
