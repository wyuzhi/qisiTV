import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "antd";

import { CanvasAssistantSidebar } from "@/pages/canvas/canvas-assistant-sidebar";
import { useCanvasAssistant } from "@/pages/canvas/use-canvas-assistant";
import { configureApiRuntime } from "@/services/api/request";
import { appQueryClient } from "@/lib/query-client";
import { hydrateModelConfig } from "@/services/model-config-repository";
import "@/pages/canvas/canvas-assistant-sidebar.css";
import "@/pages/create/create-agent-home.css";

configureApiRuntime(location.origin + "/api", "synthetic-desktop-stream");
await hydrateModelConfig();

function Harness() {
    const pageLayout = new URLSearchParams(location.search).has("page");
    const assistant = useCanvasAssistant({ canvasId: "stream-canvas", alwaysOpen: pageLayout });
    return <App>
        <div style={{ height: "100vh", width: "100%", display: "flex" }}>
            <CanvasAssistantSidebar assistant={assistant} canvasTitle="流式显示验证" layout={pageLayout ? "page" : "sidebar"} dockable readOnly={false}
                selectedNodeIds={[]} references={[]} onLocateNodes={() => {}} onRunProposal={() => {}} onOpenModelSettings={() => {}} />
        </div>
        <div style={{ position: "fixed", left: 4, top: 4, zIndex: 100, display: "flex", gap: 4 }}>
            <button onClick={() => void assistant.send("慢慢回答", [])}>开始</button>
            <button onClick={() => void assistant.send("先想再答", [])}>开始思考</button>
            <button onClick={() => void assistant.send("先想再清空", [])}>清空思考</button>
            <button onClick={() => void assistant.send("先想再终态", [])}>终态清空</button>
            <button onClick={() => void assistant.send("长回复", [])}>长回复</button>
        </div>
        <output data-testid="stream-received" data-tail={assistant.streamed.slice(-60)} hidden />
        <output data-testid="streaming">{String(assistant.streaming)}</output>
    </App>;
}

createRoot(document.getElementById("root")!).render(<MemoryRouter><QueryClientProvider client={appQueryClient}><Harness /></QueryClientProvider></MemoryRouter>);
