import { QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider, theme as antdTheme } from "antd";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";

import { RequireLocalEngine } from "@/components/workspace/engine-feature-notice";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { appQueryClient } from "@/lib/query-client";
import CreatePage from "@/pages/create";
import { CreationConversationArchiveDrawer } from "@/pages/create/creation-conversation-archive-drawer";
import { configureApiRuntime } from "@/services/api/request";
import { saveAssistantInputDraft } from "@/services/assistant-attachments";
import { hydrateModelConfig } from "@/services/model-config-repository";
import { useAssetStore } from "@/stores/use-asset-store";
import { useConfigStore } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

if (!isBrowserWorkspace()) {
    configureApiRuntime(`${window.location.origin}/api`, "synthetic-desktop-preview");
    const { config } = await hydrateModelConfig();
    if (config) useConfigStore.getState().replaceConfig(config);
}
const creationEntry = <RequireLocalEngine feature="内置创作助手"><CreatePage /></RequireLocalEngine>;
if (new URLSearchParams(window.location.search).has("composerPreview")) {
    useUserStore.getState().setUser({ id: "test-owner", username: "test", displayName: "测试", role: "user", status: "active" });
    useUserStore.getState().setHydrated(true);
    useAssetStore.setState({
        hydrated: true,
        assets: [{
            id: "composer-storyboard", kind: "text", title: "分镜准备", coverUrl: "", tags: ["分镜"],
            createdAt: "2026-12-05T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z", status: "confirmed",
            data: { content: "在清晨的车站等待下一班列车。" },
        }],
    });
}

if (new URLSearchParams(window.location.search).has("seedVideoAttachment")) {
    await saveAssistantInputDraft("__create_launchpad__", {
        text: "",
        attachments: [{ kind: "video", resourceId: "clip-res", assetId: "clip-asset", name: "clip.mp4", mimeType: "video/mp4", bytes: 1024, purpose: "analysis" }],
        skills: [],
    });
}

const isDark = new URLSearchParams(window.location.search).get("theme") === "dark";
if (isDark) document.documentElement.classList.add("dark");

createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={appQueryClient}>
        <ConfigProvider theme={{ algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}>
            <App>
                <BrowserRouter>
                    <div className="app-user-workspace app-product-workspace" style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
                        <Routes>
                            <Route path="/project" element={<main data-testid="project-target">Projects</main>} />
                            <Route path="/create" element={creationEntry} />
                            <Route path="/launch" element={creationEntry} />
                            <Route path="/legacy-archive" element={<CreationConversationArchiveDrawer onClose={() => undefined} />} />
                            <Route path="/canvas/:id" element={<main data-testid="canvas-editor-target">Canvas Target</main>} />
                            <Route path="/skills" element={<main data-testid="skills-target">Skills Target</main>} />
                            <Route path="/settings" element={<main data-testid="settings-target">Settings Target</main>} />
                            <Route path="*" element={<CreatePage />} />
                        </Routes>
                    </div>
                </BrowserRouter>
            </App>
        </ConfigProvider>
    </QueryClientProvider>,
);
