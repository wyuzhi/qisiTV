import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { restoreEngineSession } from "../../src/services/engine-session";
import { MigratedTaskReceipts } from "../../src/pages/tasks/migrated-task-receipts";
import TasksPage from "../../src/pages/tasks";
import { useCanvasStore } from "../../src/stores/canvas/use-canvas-store";

// An empty loaded-canvas set proves the page discovers records independently of nodes.
useCanvasStore.setState({ projects: [] });
const receipts = new URLSearchParams(location.search).has("receipts");
if (receipts) restoreEngineSession();
createRoot(document.getElementById("root")!).render(
    <ConfigProvider><App><MemoryRouter>{receipts ? <QueryClientProvider client={new QueryClient()}>
        <MigratedTaskReceipts projects={[{ id: "canvas-one", title: "测试画布" }]} />
    </QueryClientProvider> : <TasksPage />}</MemoryRouter></App></ConfigProvider>,
);
