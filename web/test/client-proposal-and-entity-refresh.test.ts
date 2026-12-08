import { describe, expect, test } from "bun:test";

import { refreshCanvasEntityReferenceNodes } from "@/lib/entity-card";
import { AssistantProposalBlockedError, type ProposalSourceState } from "@/pages/canvas/canvas-assistant-proposal-snapshot";
import { prepareProposalSnapshotWithCanvasCatchup } from "@/pages/canvas/use-canvas-assistant-proposal";
import { defaultConfig } from "@/stores/use-config-store";
import type { EntityAsset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

describe("Bug 1: assistant proposal catch-up & entity card canonical comparison", () => {
    const proposal = {
        proposalId: "prop-1",
        kind: "video" as const,
        model: "m",
        modelKey: "beeftv::m",
        nodeIds: ["vid-1"],
        source: { canvasId: "canvas-1", canvasRevision: 5, modelConfigRevision: 2 },
    };

    const makeNode = (id: string, prompt: string): CanvasNodeData => ({
        id,
        title: "镜头 1",
        type: CanvasNodeType.Video,
        position: { x: 0, y: 0 },
        width: 320,
        height: 200,
        metadata: { prompt },
    });

    test("prepareProposalSnapshotWithCanvasCatchup refreshes lagging store once and succeeds without false canvas_changed", async () => {
        const staleNodes = [makeNode("vid-1", "旧提示词")];
        const freshNodes = [makeNode("vid-1", "新提示词")];
        const connections: CanvasConnection[] = [];
        let storeRevision = 4;
        let storeNodes = staleNodes;
        let refreshCalls = 0;

        // Simulate CreatePage where React nodesRef still holds staleNodes until next render,
        // while Zustand store synchronously receives revision 5 + freshNodes inside refreshCanvas.
        const result = await prepareProposalSnapshotWithCanvasCatchup(
            proposal,
            "canvas-1",
            (): ProposalSourceState => ({
                canvasId: "canvas-1",
                canvasRevision: storeRevision,
                modelConfigRevision: 2,
                canvasHasUnconfirmedEdits: false,
                modelConfigHasUnconfirmedEdits: false,
                nodes: staleNodes,
                connections,
                config: defaultConfig,
                assets: [],
                skills: [],
            }),
            async () => ({
                canvasId: "canvas-1",
                canvasRevision: 5,
                modelConfigRevision: 2,
                nodes: freshNodes,
                connections,
                config: defaultConfig,
            }),
            {
                hasUnconfirmedEdits: () => false,
                refreshCanvas: async () => {
                    refreshCalls += 1;
                    storeRevision = 5;
                    storeNodes = freshNodes;
                },
                readStoreProject: () => ({
                    revision: storeRevision,
                    summaryOnly: false,
                    nodes: storeNodes,
                    connections,
                }),
            },
        );

        expect(refreshCalls).toBe(1);
        expect(result.nodes[0]?.metadata?.prompt).toBe("新提示词");
    });

    test("prepareProposalSnapshotWithCanvasCatchup does not mask real unconfirmed edits or newer revisions", async () => {
        const nodes = [makeNode("vid-1", "改过")];
        let refreshCalls = 0;

        await expect(
            prepareProposalSnapshotWithCanvasCatchup(
                proposal,
                "canvas-1",
                (): ProposalSourceState => ({
                    canvasId: "canvas-1",
                    canvasRevision: 4,
                    modelConfigRevision: 2,
                    canvasHasUnconfirmedEdits: false,
                    modelConfigHasUnconfirmedEdits: false,
                    nodes,
                    connections: [],
                    config: defaultConfig,
                    assets: [],
                    skills: [],
                }),
                async () => ({
                    canvasId: "canvas-1",
                    canvasRevision: 5,
                    modelConfigRevision: 2,
                    nodes,
                    connections: [],
                    config: defaultConfig,
                }),
                {
                    hasUnconfirmedEdits: () => true,
                    refreshCanvas: async () => {
                        refreshCalls += 1;
                    },
                },
            ),
        ).rejects.toThrow(AssistantProposalBlockedError);
        expect(refreshCalls).toBe(0);

        await expect(
            prepareProposalSnapshotWithCanvasCatchup(
                proposal,
                "canvas-1",
                (): ProposalSourceState => ({
                    canvasId: "canvas-1",
                    canvasRevision: 6,
                    modelConfigRevision: 2,
                    canvasHasUnconfirmedEdits: false,
                    modelConfigHasUnconfirmedEdits: false,
                    nodes,
                    connections: [],
                    config: defaultConfig,
                    assets: [],
                    skills: [],
                }),
                async () => ({
                    canvasId: "canvas-1",
                    canvasRevision: 6,
                    modelConfigRevision: 2,
                    nodes,
                    connections: [],
                    config: defaultConfig,
                }),
                {
                    hasUnconfirmedEdits: () => false,
                    refreshCanvas: async () => {
                        refreshCalls += 1;
                    },
                },
            ),
        ).rejects.toThrow(AssistantProposalBlockedError);
        expect(refreshCalls).toBe(0);
    });

    test("refreshCanvasEntityReferenceNodes treats relative vs desktop local resource cover URL and null vs {} definition as identical", () => {
        const entity: EntityAsset = {
            id: "entity-s14",
            kind: "entity",
            title: "雨夜码头",
            category: "environment",
            coverUrl: "http://127.0.0.1:18421/api/resources/res-cover-1/file",
            tags: [],
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            data: {
                version: 1,
                definition: {},
                representations: [
                    {
                        id: "rep-1",
                        role: "primary",
                        resourceId: "res-cover-1",
                        storageKey: "resource:res-cover-1",
                        url: "http://127.0.0.1:18421/api/resources/res-cover-1/file",
                    },
                ],
            },
        };
        const placedNode: CanvasNodeData = {
            id: "node-entity-1",
            type: CanvasNodeType.Text,
            title: "雨夜码头",
            position: { x: 0, y: 0 },
            width: 240,
            height: 280,
            metadata: {
                workflowKind: "character",
                entityCategory: "environment",
                entityRepresentationCount: 1,
                entityVersion: 1,
                characterAssetId: "entity-s14",
                characterVersionId: "v1",
                characterName: "雨夜码头",
                characterPrompt: "【场景卡：雨夜码头】",
                characterDefinition: null as unknown as Record<string, string>,
                characterCoverUrl: "/api/resources/res-cover-1/file",
                storageKey: "resource:res-cover-1",
                characterVisualStatus: "ready",
                characterVoiceStatus: "missing",
            },
        };
        const nodes = [placedNode];
        const refreshed = refreshCanvasEntityReferenceNodes(nodes, [entity]);
        expect(refreshed).toBe(nodes);

        // Changing to a genuinely different cover resource must still refresh the node.
        const updatedEntity: EntityAsset = {
            ...entity,
            coverUrl: "http://127.0.0.1:18421/api/resources/res-cover-2/file",
            data: {
                ...entity.data,
                representations: [
                    {
                        id: "rep-2",
                        role: "primary",
                        resourceId: "res-cover-2",
                        storageKey: "resource:res-cover-2",
                        url: "http://127.0.0.1:18421/api/resources/res-cover-2/file",
                    },
                ],
            },
        };
        const updated = refreshCanvasEntityReferenceNodes(nodes, [updatedEntity]);
        expect(updated).not.toBe(nodes);
        expect(updated[0]?.metadata?.storageKey).toBe("resource:res-cover-2");
    });
});
