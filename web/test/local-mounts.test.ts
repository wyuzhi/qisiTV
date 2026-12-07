import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { assetPickerItemsToInsertPayloads } from "@/components/canvas/asset-picker-modal";
import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import {
    localMountPickerItemId,
    localMountSourceKey,
    materializeLocalMountPickerItems,
    parseLocalMountSourceId,
} from "@/hooks/use-local-mount-picker";
import { AssetsSourceRail, triggerAddLocalMountAction } from "@/pages/assets/assets-source-rail";
import {
    clearLocalMountMediaTicketCache,
    createLocalMount,
    deleteLocalMount,
    formatLocalMountBytes,
    listLocalMountFolders,
    listLocalMountItems,
    listLocalMounts,
    LOCAL_MOUNTS_QUERY_KEY,
    keepSameLocalMountPlaceholderData,
    localMountItemDirectAssetUrl,
    localMountItemsQueryKey,
    materializeLocalMountItem,
    materializedLocalMountToAsset,
    materializedLocalMountToInsertPayload,
    renameLocalMount,
    rescanLocalMount,
    resolveLocalMountMediaStream,
    type LocalMountItem,
    type LocalMountMaterializeResult,
    type LocalMountView,
} from "@/services/api/local-mounts";
import { apiClient, configureApiRuntime } from "@/services/api/request";
import { chooseLocalMountDirectory, hasLocalMountDirectoryPicker } from "@/services/desktop-runtime";
import { setDirectMediaAssetsEnabled } from "@/services/media-asset-url";
import { resetDesktopBootSnapshot, updateDesktopBootSnapshot } from "@/services/workspace-startup-state";

const originalAdapter = apiClient.defaults.adapter;

const sampleMount: LocalMountView = {
    id: "mnt-1",
    name: "NAS Footage",
    rootPath: "/mnt/nas/footage",
    online: true,
    scanning: false,
    itemCount: 42,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
};

afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
    clearLocalMountMediaTicketCache();
    setDirectMediaAssetsEnabled(null);
    resetDesktopBootSnapshot();
    configureApiRuntime("/api");
});

describe("local mounts canonical backend wire contract", () => {
    test("matches Go JSON shapes for list, create, rename, rescan, delete, folders, and items", async () => {
        let capturedItemsParams: Record<string, unknown> | undefined;
        apiClient.defaults.adapter = async (config) => {
            const method = (config.method || "get").toLowerCase();
            if (method === "get" && config.url === "/local-mounts") {
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mounts: [sampleMount],
                            desktopPickerAvailable: true,
                            serverAllowlistEnabled: false,
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "post" && config.url === "/local-mounts") {
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mount: { ...sampleMount, id: "mnt-created", name: "Studio NAS" },
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "patch" && config.url === "/local-mounts/mnt-created") {
                const body = JSON.parse(String(config.data || "{}"));
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mount: { ...sampleMount, id: "mnt-created", name: body.name },
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "post" && config.url === "/local-mounts/mnt-created/rescan") {
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mount: { ...sampleMount, id: "mnt-created", scanning: true },
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "delete" && config.url === "/local-mounts/mnt-created") {
                return {
                    data: { code: 0, msg: "", data: { ok: true } },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "get" && config.url === "/local-mounts/mnt-1/folders") {
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            folders: [
                                { path: "shots", name: "shots", parentPath: "", directCount: 2, itemCount: 12 },
                            ],
                            online: true,
                            scanning: false,
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "get" && config.url === "/local-mounts/mnt-1/items") {
                capturedItemsParams = config.params as Record<string, unknown>;
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            items: [
                                {
                                    mountId: "mnt-1",
                                    itemId: "item-hex-01",
                                    relPath: "shots/day1/hero.mp4",
                                    relDir: "shots/day1",
                                    name: "hero.mp4",
                                    ext: ".mp4",
                                    kind: "video",
                                    mimeType: "video/mp4",
                                    sizeBytes: 123456,
                                    mtimeNs: 1700000000000,
                                    previewUrl: "/api/local-mounts/mnt-1/items/item-hex-01/asset?variant=poster&v=1700000000000",
                                },
                            ],
                            total: 1,
                            page: 2,
                            pageSize: 24,
                            hasMore: false,
                            kindCounts: { all: 42, image: 10, video: 32, audio: 0 },
                            online: true,
                            scanning: true,
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            throw new Error(`unexpected request: ${method} ${config.url}`);
        };

        const listed = await listLocalMounts();
        expect(listed.mounts).toHaveLength(1);
        expect(listed.desktopPickerAvailable).toBe(true);
        expect(listed.serverAllowlistEnabled).toBe(false);

        const created = await createLocalMount({ dirToken: "tok-1" });
        expect(created.id).toBe("mnt-created");
        expect(created.name).toBe("Studio NAS");

        const renamed = await renameLocalMount("mnt-created", "Archive NAS");
        expect(renamed.id).toBe("mnt-created");
        expect(renamed.name).toBe("Archive NAS");

        const rescanned = await rescanLocalMount("mnt-created");
        expect(rescanned.scanning).toBe(true);

        const deleted = await deleteLocalMount("mnt-created");
        expect(deleted.ok).toBe(true);

        const foldersResp = await listLocalMountFolders("mnt-1");
        expect(foldersResp.online).toBe(true);
        expect(foldersResp.scanning).toBe(false);
        expect(foldersResp.folders[0]).toEqual({
            path: "shots",
            name: "shots",
            parentPath: "",
            directCount: 2,
            itemCount: 12,
        });

        const page = await listLocalMountItems("mnt-1", {
            page: 2,
            pageSize: 24,
            folder: "shots/day1",
            kind: "video",
            query: "hero",
            sort: "size_desc",
        });
        expect(page.online).toBe(true);
        expect(page.scanning).toBe(true);
        expect(page.items[0].itemId).toBe("item-hex-01");
        expect(page.kindCounts.video).toBe(32);
        expect(capturedItemsParams).toEqual({
            page: 2,
            pageSize: 24,
            folder: "shots/day1",
            kind: "video",
            query: "hero",
            sort: "size_desc",
        });
    });

    test("resolves loopback media ticket with TTL caching and falls back to same-origin asset route", async () => {
        configureApiRuntime("http://127.0.0.1:41234/api", "desktop-token");
        let ticketRequests = 0;
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/local-mounts/mnt-1/items/vid-99/media-ticket") {
                ticketRequests += 1;
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            ticket: `lm-tok-${ticketRequests}`,
                            path: `/media/lm-tok-${ticketRequests}/clip.mp4`,
                            expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
                            mimeType: "video/mp4",
                            size: 12_345_678,
                            variant: "original",
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            throw new Error(`unexpected URL: ${config.url}`);
        };

        const item = { itemId: "vid-99", mtimeNs: 1700000000000 };
        const first = await resolveLocalMountMediaStream("mnt-1", item);
        const second = await resolveLocalMountMediaStream("mnt-1", item);
        expect(first.mode).toBe("loopback-ticket");
        expect(first.url).toBe("http://127.0.0.1:41234/media/lm-tok-1/clip.mp4");
        expect(second.url).toBe(first.url);
        expect(ticketRequests).toBe(1);

        // When loopback is unavailable inside the desktop shell, fall back to same-origin clamped Range.
        setDirectMediaAssetsEnabled(true);
        updateDesktopBootSnapshot({ transportMode: "same-origin-fallback" });
        const fallback = await resolveLocalMountMediaStream("mnt-1", item);
        expect(fallback.mode).toBe("same-origin-fallback");
        expect(fallback.url).toBe(localMountItemDirectAssetUrl("mnt-1", item, "original"));
    });

    test("propagates hasAudio on materialized videos and formats bytes cleanly", () => {
        for (const hasAudio of [true, false]) {
            const videoResult: LocalMountMaterializeResult = {
                resourceId: "res-vid-1",
                storageKey: "resource:res-vid-1",
                assetId: "lm-res-vid-1",
                url: "/api/resources/res-vid-1/file",
                kind: "video",
                mimeType: "video/mp4",
                title: "shot_01",
                width: 1920,
                height: 1080,
                durationMs: 4200,
                hasAudio,
                size: 8_388_608,
                deduplicated: false,
            };
            const asset = materializedLocalMountToAsset(videoResult);
            expect(asset.kind).toBe("video");
            expect(asset.status).toBe("confirmed");
            if (asset.kind === "video") {
                expect(asset.data.hasAudio).toBe(hasAudio);
                expect(asset.data.storageKey).toBe("resource:res-vid-1");
            }

            const payload = materializedLocalMountToInsertPayload(videoResult);
            expect(payload).toEqual({
                kind: "video",
                url: "/api/resources/res-vid-1/file",
                storageKey: "resource:res-vid-1",
                title: "shot_01",
                width: 1920,
                height: 1080,
                durationMs: 4200,
                hasAudio,
                bytes: 8_388_608,
                mimeType: "video/mp4",
                assetId: "lm-res-vid-1",
            });
        }

        expect(formatLocalMountBytes(0)).toBe("0 B");
        expect(formatLocalMountBytes(1536)).toBe("1.5 KB");
        expect(formatLocalMountBytes(12 * 1024 * 1024)).toBe("12 MB");
    });
});

describe("local mount picker materialization and source rail desktop mount flow", () => {
    test("lazily materializes selected local-mount picker items using itemId and 10-min timeout", async () => {
        const calls: Array<{ url: string; addToLibrary: boolean; timeout?: number }> = [];
        apiClient.defaults.adapter = async (config) => {
            if (config.url === "/local-mounts/mnt-nas/items/img-42/materialize") {
                const body = JSON.parse(String(config.data || "{}"));
                calls.push({ url: config.url, addToLibrary: Boolean(body.addToLibrary), timeout: config.timeout });
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            resourceId: "res-42",
                            storageKey: "resource:res-42",
                            url: "/api/resources/res-42/file",
                            kind: "image",
                            mimeType: "image/png",
                            title: "hero_frame",
                            width: 1280,
                            height: 720,
                            size: 204800,
                            deduplicated: true,
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            throw new Error(`unexpected URL: ${config.url}`);
        };

        const rawItem: LocalMountItem = {
            itemId: "img-42",
            mountId: "mnt-nas",
            relPath: "scenes/hero_frame.png",
            relDir: "scenes",
            name: "hero_frame.png",
            ext: ".png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 204800,
            mtimeNs: 1700000000123,
        };
        const pickerId = localMountPickerItemId("mnt-nas", rawItem.itemId);
        const selected: AssetLibraryPickerItem[] = [
            {
                id: pickerId,
                title: rawItem.name,
                category: localMountSourceKey("mnt-nas"),
                kindLabel: "图片",
                mediaKind: "image",
                localMount: { mountId: "mnt-nas", mountName: "NAS", item: rawItem },
            },
        ];

        expect(parseLocalMountSourceId(localMountSourceKey("mnt-nas"))).toBe("mnt-nas");
        expect(parseLocalMountSourceId("external:eagle")).toBe("");

        const resolved = await materializeLocalMountPickerItems(selected);
        expect(calls).toEqual([{ url: "/local-mounts/mnt-nas/items/img-42/materialize", addToLibrary: false, timeout: 0 }]);
        expect(resolved[0].id).toBe(pickerId);
        expect(resolved[0].asset?.kind).toBe("image");

        const payloads = assetPickerItemsToInsertPayloads([pickerId], resolved);
        expect(payloads).toEqual([
            {
                kind: "image",
                dataUrl: "/api/resources/res-42/file",
                storageKey: "resource:res-42",
                title: "hero_frame",
                width: 1280,
                height: 720,
                bytes: 204800,
                mimeType: "image/png",
                assetId: "lm-res-42",
            },
        ]);

        await materializeLocalMountItem("mnt-nas", "img-42", { addToLibrary: true });
        expect(calls[1]).toEqual({ url: "/local-mounts/mnt-nas/items/img-42/materialize", addToLibrary: true, timeout: 0 });
    });

    test("desktop picker UI flow reads desktopPickerAvailable, unwraps res.mount, and selects new mount ID", async () => {
        const originalWindow = globalThis.window;
        Object.assign(globalThis, {
            window: {
                go: {
                    main: {
                        DesktopApp: {
                            ChooseLocalMountDirectory: async () => "  lm-tok-xyz  ",
                        },
                    },
                },
            },
        });
        apiClient.defaults.adapter = async (config) => {
            const method = (config.method || "get").toLowerCase();
            if (method === "get" && config.url === "/local-mounts") {
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mounts: [],
                            desktopPickerAvailable: true,
                            serverAllowlistEnabled: false,
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            if (method === "post" && config.url === "/local-mounts") {
                const body = JSON.parse(String(config.data || "{}"));
                expect(body).toEqual({ dirToken: "lm-tok-xyz" });
                return {
                    data: {
                        code: 0,
                        msg: "",
                        data: {
                            mount: { ...sampleMount, id: "mnt-desktop-99", name: "Shooting Drives" },
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            throw new Error(`unexpected request: ${method} ${config.url}`);
        };

        try {
            expect(hasLocalMountDirectoryPicker()).toBe(true);
            const listed = await listLocalMounts();
            expect(listed.desktopPickerAvailable).toBe(true);

            let selectedMountId = "";
            let invalidated = false;
            let toastText = "";
            const outcome = await triggerAddLocalMountAction({
                desktopPickerAvailable: listed.desktopPickerAvailable,
                serverAllowlistEnabled: listed.serverAllowlistEnabled,
                invalidateMounts: async () => {
                    invalidated = true;
                },
                onSelectMount: (id) => {
                    selectedMountId = id;
                },
                onOpenServerModal: () => {
                    throw new Error("should not open server modal in desktop picker flow");
                },
                onOpenGuideModal: () => {
                    throw new Error("should not open guide modal in desktop picker flow");
                },
                onSuccess: (text) => {
                    toastText = text;
                },
                onError: (text) => {
                    throw new Error(`unexpected mount error: ${text}`);
                },
            });

            expect(outcome).toBe("desktop_mounted");
            expect(invalidated).toBe(true);
            expect(selectedMountId).toBe("mnt-desktop-99");
            expect(toastText).toContain("Shooting Drives");

            // Render AssetsSourceRail with populated QueryClient cache to verify mounted directory renders cleanly.
            const qc = new QueryClient();
            qc.setQueryData(LOCAL_MOUNTS_QUERY_KEY, {
                mounts: [{ ...sampleMount, id: "mnt-desktop-99", name: "Shooting Drives" }],
                desktopPickerAvailable: true,
                serverAllowlistEnabled: false,
            });
            const html = renderToStaticMarkup(
                createElement(
                    QueryClientProvider,
                    { client: qc },
                    createElement(AssetsSourceRail, {
                        activeTab: "mount",
                        activeMountId: "mnt-desktop-99",
                        generationHistoryCount: 5,
                        libraryTotal: 12,
                        onSelectHistory: () => {},
                        onSelectPersonal: () => {},
                        onSelectMount: () => {},
                    }),
                ),
            );
            expect(html).toContain("Shooting Drives");
            expect(html).toContain('aria-label="挂载本地目录"');
        } finally {
            Object.assign(globalThis, { window: originalWindow });
        }

        expect(hasLocalMountDirectoryPicker()).toBe(false);
        expect(await chooseLocalMountDirectory()).toBe("");
    });

    test("keepSameLocalMountPlaceholderData keeps previous page for matching mountId and drops on mount switch", () => {
        const keyPage1 = localMountItemsQueryKey("mnt-1", { page: 1, pageSize: 40 });
        const keyOtherMount = localMountItemsQueryKey("mnt-2", { page: 1, pageSize: 40 });
        const keep = keepSameLocalMountPlaceholderData<{ total: number }>("mnt-1");
        const page1Data = { total: 80 };
        expect(keep(page1Data, { queryKey: keyPage1 })).toBe(page1Data);
        expect(keep(page1Data, { queryKey: keyOtherMount })).toBeUndefined();
    });
});
