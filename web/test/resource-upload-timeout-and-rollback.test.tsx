import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "antd";

import * as runtimeMode from "@/lib/runtime-mode";
import { apiClient } from "@/services/api/request";
import { importResourceFromUrl, uploadResourceFile } from "@/services/api/resources";
import * as imageStorage from "@/services/image-storage";
import { createCanvasPageUiStore } from "@/stores/canvas/use-canvas-page-ui-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { useCanvasUpload } from "@/pages/canvas/use-canvas-upload";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
    while (spies.length) spies.pop()?.mockRestore();
});

describe("resource upload timeout budget and desktop blob rollback", () => {
    test("resource upload endpoints receive a 120s timeout while preserving the 4s global startup default", async () => {
        expect(apiClient.defaults.timeout).toBe(4_000);
        const seenTimeouts: Array<{ method: string; url: string; timeout?: number }> = [];
        const previousAdapter = apiClient.defaults.adapter;
        apiClient.defaults.adapter = async (config) => {
            seenTimeouts.push({
                method: String(config.method || "").toLowerCase(),
                url: String(config.url || ""),
                timeout: config.timeout,
            });
            const url = String(config.url || "");
            if (url === "/resources/uploads") {
                return {
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                    data: { code: 0, msg: "", data: { uploadId: "up-1", chunkSize: 30 * 1024 * 1024, chunkCount: 2, received: [] } },
                };
            }
            if (url.includes("/chunks/")) {
                return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, msg: "", data: { index: 0 } } };
            }
            return {
                status: 200,
                statusText: "OK",
                headers: {},
                config,
                data: {
                    code: 0,
                    msg: "",
                    data: { resource: { id: "res-upload-1", kind: "image", status: "ready", publicUrl: "", size: 1024 } },
                },
            };
        };
        try {
            await uploadResourceFile(new Blob([new Uint8Array(700 * 1024)], { type: "image/jpeg" }), "image", { fileName: "ref.jpg" });
            await importResourceFromUrl("https://example.test/ref.jpg", "image");
            const chunkedBlob = Object.assign(new Blob(["chunked"], { type: "video/mp4" }), {
                slice: () => new Blob(["part"], { type: "application/octet-stream" }),
            });
            Object.defineProperty(chunkedBlob, "size", { value: 52 * 1024 * 1024 });
            await uploadResourceFile(chunkedBlob, "video", { fileName: "clip.mp4" });
        } finally {
            apiClient.defaults.adapter = previousAdapter;
        }

        expect(seenTimeouts).toEqual([
            { method: "post", url: "/resources", timeout: 120_000 },
            { method: "post", url: "/resources/import", timeout: 120_000 },
            { method: "post", url: "/resources/uploads", timeout: 120_000 },
            { method: "put", url: "/resources/uploads/up-1/chunks/0", timeout: 120_000 },
            { method: "put", url: "/resources/uploads/up-1/chunks/1", timeout: 120_000 },
            { method: "post", url: "/resources/uploads/up-1/complete", timeout: 120_000 },
        ]);
    });

    test("failed desktop upload never settles a blob URL onto a canvas node and cleans up fallback storage", async () => {
        const originalImage = globalThis.Image;
        const originalCreateObjectURL = URL.createObjectURL;
        const originalRevokeObjectURL = URL.revokeObjectURL;
        const deletedKeys: string[] = [];

        spies.push(spyOn(runtimeMode, "isLocalRuntimeMode").mockReturnValue(true));
        spies.push(spyOn(runtimeMode, "isNativeDesktopRuntime").mockReturnValue(true));
        spies.push(spyOn(imageStorage, "uploadImage").mockImplementation(async () => ({
            url: "blob:http://wails.localhost/dead-fallback-1",
            storageKey: "image:local:dead-fallback-1",
            width: 1024,
            height: 768,
            bytes: 680_000,
            mimeType: "image/jpeg",
            pendingRemoteUpload: true,
            remoteUploadError: "timeout of 4000ms exceeded",
        })));
        spies.push(spyOn(imageStorage, "deleteStoredImages").mockImplementation(async (keys) => {
            deletedKeys.push(...Array.from(keys));
        }));

        try {
            URL.createObjectURL = () => "blob:http://wails.localhost/preview";
            URL.revokeObjectURL = () => undefined;
            globalThis.Image = class {
                src = "";
                naturalWidth = 1024;
                naturalHeight = 768;
                async decode() {}
            } as unknown as typeof Image;

            const existingNode: CanvasNodeData = {
                id: "node-existing",
                type: CanvasNodeType.Image,
                title: "已有参考图",
                position: { x: 40, y: 40 },
                width: 320,
                height: 240,
                metadata: {
                    content: "/api/resources/res-original/file",
                    storageKey: "resource:res-original",
                    status: "success",
                    resultOrigin: "upload",
                },
            };
            const nodesRef = { current: [existingNode] as CanvasNodeData[] };
            const connectionsRef = { current: [] as CanvasConnection[] };
            const selectedNodeIdsRef = { current: new Set<string>() };
            const pageUi = createCanvasPageUiStore();
            let uploadHook!: ReturnType<typeof useCanvasUpload>;

            function Harness() {
                uploadHook = useCanvasUpload({
                    pageUi,
                    canvasId: "canvas-upload-rollback",
                    nodesRef,
                    connectionsRef,
                    selectedNodeIdsRef,
                    getCanvasCenter: () => ({ x: 0, y: 0 }),
                    screenToCanvas: (x, y) => ({ x, y }),
                    setNodes: (value) => {
                        nodesRef.current = typeof value === "function" ? value(nodesRef.current) : value;
                    },
                    setConnections: (value) => {
                        connectionsRef.current = typeof value === "function" ? value(connectionsRef.current) : value;
                    },
                });
                return null;
            }

            renderToStaticMarkup(
                <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                    <App>
                        <Harness />
                    </App>
                </QueryClientProvider>,
            );

            // New upload fails -> marks upload error, NEVER leaves blob: URL or status="success".
            const createdId = await uploadHook.createFileNode(
                new File([new Uint8Array(680_000)], "batch-ref.jpg", { type: "image/jpeg" }),
                { x: 200, y: 200 },
            );
            expect(createdId).toBeNull();
            const failedNode = nodesRef.current.find((node) => node.id !== "node-existing")!;
            expect(failedNode).toBeDefined();
            expect(failedNode.metadata?.fileUpload).toBe("error");
            expect(failedNode.metadata?.errorDetails).toBe("timeout of 4000ms exceeded");
            expect(failedNode.metadata?.status).not.toBe("success");
            expect(String(failedNode.metadata?.content || "")).not.toContain("blob:");
            expect(failedNode.metadata?.storageKey).toBeUndefined();

            // Replacement upload fails -> restores original canonical resource, NEVER leaves blob:.
            const replacedId = await uploadHook.createFileNode(
                new File([new Uint8Array(680_000)], "replace-ref.jpg", { type: "image/jpeg" }),
                { x: 40, y: 40 },
                "node-existing",
            );
            expect(replacedId).toBeNull();
            const restoredNode = nodesRef.current.find((node) => node.id === "node-existing")!;
            expect(restoredNode.metadata?.content).toBe("/api/resources/res-original/file");
            expect(restoredNode.metadata?.storageKey).toBe("resource:res-original");
            expect(restoredNode.metadata?.status).toBe("success");

            expect(deletedKeys).toEqual(["image:local:dead-fallback-1", "image:local:dead-fallback-1"]);
        } finally {
            globalThis.Image = originalImage;
            URL.createObjectURL = originalCreateObjectURL;
            URL.revokeObjectURL = originalRevokeObjectURL;
        }
    });
});
