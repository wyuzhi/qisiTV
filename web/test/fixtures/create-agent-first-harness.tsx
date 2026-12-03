import { QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider, theme as antdTheme } from "antd";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";

import { appQueryClient } from "@/lib/query-client";
import CreatePage from "@/pages/create";
import { CreationConversationArchiveDrawer } from "@/pages/create/creation-conversation-archive-drawer";
import { configureApiRuntime } from "@/services/api/request";
import { hydrateModelConfig } from "@/services/model-config-repository";

configureApiRuntime(`${window.location.origin}/api`, "synthetic-desktop-preview");
await hydrateModelConfig();

const isDark = new URLSearchParams(window.location.search).get("theme") === "dark";
if (isDark) document.documentElement.classList.add("dark");

createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={appQueryClient}>
        <ConfigProvider theme={{ algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}>
            <App>
                <BrowserRouter>
                    <div className="app-user-workspace app-product-workspace" style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
                        <Routes>
                            <Route path="/create" element={<CreatePage />} />
                            <Route path="/launch" element={<CreatePage />} />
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
