import { describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CanvasImageSettingsPopover } from "@/components/canvas/canvas-image-settings-popover";
import { buildImageToolbarTools } from "@/components/canvas/canvas-image-toolbar-tools";
import { promptPlaceholder } from "@/components/canvas/canvas-node-prompt-sections";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { buildGenerationConfig } from "@/lib/canvas/canvas-generation-config";
import * as canvasProjectGeneration from "@/lib/canvas/canvas-project-generation";
import * as canvasStyleExecution from "@/lib/canvas/canvas-style-execution";
import {
    imageCapabilityAllowsEmptyPrompt,
    imageCapabilitySupportsDirectMatting,
    type ImageCapabilityConfig,
} from "@/lib/model-capabilities";
import { imageModelAllowsEmptyPrompt, mergedImageCapabilityConfig, modelCompatibilityIssue } from "@/lib/model-selection";
import { createImageMatting, findDirectMattingImageModel } from "@/pages/canvas/canvas-generation-orchestration";
import { useCanvasGenerationRetry } from "@/pages/canvas/use-canvas-generation-retry";
import { backendProviderConfig } from "@/services/api/generation-task";
import { createModelChannel, defaultConfig, useConfigStore } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const mattingCapability: ImageCapabilityConfig = {
    references: { promptMaxChars: 0, maxImages: 1, maxImageBytes: 0, maskSupported: false },
    size: { parameter: "none", values: [], default: "", allowCustom: false },
    quality: { supported: false, values: [], default: "" },
    transparentBackground: { supported: true, default: false },
    responseFormat: { supported: false },
    outputFormat: { supported: false },
    maxOutputs: 1,
};

const unlimitedPromptSizedCapability: ImageCapabilityConfig = {
    references: { promptMaxChars: 0, maxImages: 16, maxImageBytes: 0, maskSupported: true },
    size: { parameter: "size", values: ["1024x1024"], default: "1024x1024", allowCustom: false },
    quality: { supported: false, values: [], default: "" },
    transparentBackground: { supported: true, default: false },
    responseFormat: { supported: false },
    outputFormat: { supported: false },
    maxOutputs: 1,
};

const sourceImage: CanvasNodeData = {
    id: "photo-1",
    type: CanvasNodeType.Image,
    title: "人像",
    position: { x: 40, y: 60 },
    width: 320,
    height: 320,
    metadata: { storageKey: "resource:photo-1", model: "official::regular-image-model" },
};

const config = {
    ...defaultConfig,
    imageModel: "official::regular-image-model",
    channels: [
        createModelChannel({
            id: "official",
            enabled: true,
            interfaceType: "openai-image",
            models: ["regular-image-model", "reference-matting-model"],
            modelProfiles: [
                {
                    model: "regular-image-model",
                    capability: "image",
                    imageCapabilitiesVersion: "v1",
                    capabilityConfig: { version: 1, image: unlimitedPromptSizedCapability },
                },
                {
                    model: "reference-matting-model",
                    capability: "image",
                    imageCapabilitiesVersion: "v1",
                    capabilityConfig: { version: 1, image: mattingCapability },
                },
            ],
        }),
    ],
};

describe("capability-driven empty prompt image transform and one-click matting", () => {
    test("only size=none with maxImages>0 and promptMaxChars=0 allows empty prompt and direct matting", () => {
        expect(imageCapabilityAllowsEmptyPrompt(mattingCapability)).toBe(true);
        expect(imageCapabilitySupportsDirectMatting(mattingCapability)).toBe(true);
        expect(imageCapabilityAllowsEmptyPrompt(unlimitedPromptSizedCapability)).toBe(false);
        expect(imageCapabilitySupportsDirectMatting(unlimitedPromptSizedCapability)).toBe(false);
        expect(imageCapabilitySupportsDirectMatting({
            ...mattingCapability,
            transparentBackground: { supported: false, default: false },
        })).toBe(false);
        expect(promptPlaceholder("image", false, false, true)).toContain("无需提示词");
    });

    test("modelCompatibilityIssue accepts any canvas size for size=none and requires at least 1 reference image", () => {
        expect(modelCompatibilityIssue(config, "official::reference-matting-model", {
            capability: "image",
            imageSize: "16:9",
            input: { textCount: 0, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 },
        })).toBeNull();

        const missingRef = modelCompatibilityIssue(config, "official::reference-matting-model", {
            capability: "image",
            imageSize: "1:1",
            input: { textCount: 0, imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 },
        });
        expect(missingRef?.reason).toBe("至少需要 1 张参考图");
    });

    test("createImageMatting discovers model strictly by declared capability without hardcoded names", () => {
        expect(findDirectMattingImageModel(config, () => true)).toBe("official::reference-matting-model");
        expect(findDirectMattingImageModel(config, () => false)).toBe("");

        const created = createImageMatting(sourceImage, config, [sourceImage], () => true);
        if (!created) throw new Error("expected matting plan");
        const wire = backendProviderConfig(buildGenerationConfig(config, created.node, "image"));
        expect(created.prompt).toBe("");
        expect(created.node.title).toBe("智能抠图");
        expect(created.node.metadata?.model).toBe("official::reference-matting-model");
        expect(created.node.metadata?.transparentBackground).toBe("true");
        expect(created.connection).toMatchObject({ fromNodeId: sourceImage.id, toNodeId: created.node.id });
        expect(wire).toMatchObject({ count: "1", transparentBackground: "true" });
    });

    test("pure reference-transform matting model keeps maxOutputs=1 and omits size/count/format controls", () => {
        const merged = mergedImageCapabilityConfig(config, "official::reference-matting-model");
        expect(merged.maxOutputs).toBe(1);

        const mattingConfig = {
            ...config,
            model: "official::reference-matting-model",
            imageModel: "official::reference-matting-model",
            transparentBackground: "true",
        };
        const panelHtml = renderToStaticMarkup(createElement(ImageSettingsPanel, {
            config: mattingConfig,
            theme: canvasThemes.dark,
            onConfigChange: () => undefined,
        }));
        expect(panelHtml).toContain("透明背景");
        for (const hiddenLabel of ["分辨率", "宽高比", "生成张数", "图片格式", "由模型决定"]) {
            expect(panelHtml).not.toContain(hiddenLabel);
        }

        const popoverHtml = renderToStaticMarkup(createElement(CanvasImageSettingsPopover, {
            config: mattingConfig,
            onConfigChange: () => undefined,
        }));
        expect(popoverHtml).toContain("透明");
        expect(popoverHtml).not.toContain("1 张");

        const noSettingsConfig = {
            ...mattingConfig,
            channels: [
                createModelChannel({
                    id: "official",
                    enabled: true,
                    interfaceType: "openai-image",
                    models: ["reference-matting-model"],
                    modelProfiles: [
                        {
                            model: "reference-matting-model",
                            capability: "image",
                            imageCapabilitiesVersion: "v1",
                            capabilityConfig: {
                                version: 1,
                                image: {
                                    ...mattingCapability,
                                    transparentBackground: { supported: false, default: false },
                                },
                            },
                        },
                    ],
                }),
            ],
        };
        const hiddenPopoverHtml = renderToStaticMarkup(createElement(CanvasImageSettingsPopover, {
            config: noSettingsConfig,
            onConfigChange: () => undefined,
        }));
        expect(hiddenPopoverHtml).toBe("");
    });

    test("image toolbar only exposes matting action when handler is enabled", () => {
        const received: CanvasNodeData[] = [];
        const hidden = buildImageToolbarTools(sourceImage, {} as never);
        expect(hidden.some((tool) => tool.id === "matting")).toBe(false);

        const visible = buildImageToolbarTools(sourceImage, {
            onMatting: (node: CanvasNodeData) => received.push(node),
        } as never);
        const matting = visible.find((tool) => tool.id === "matting");
        expect(matting?.label).toBe("智能抠图");
        matting?.onClick();
        expect(received).toEqual([sourceImage]);
    });

    test("failed empty-prompt matting node retries cleanly and bypasses canvas styleboard injection", async () => {
        expect(imageModelAllowsEmptyPrompt(config, "official::reference-matting-model")).toBe(true);
        expect(imageModelAllowsEmptyPrompt(config, "official::regular-image-model")).toBe(false);

        const readyConfig = {
            ...config,
            model: "official::reference-matting-model",
            imageModel: "official::reference-matting-model",
            baseUrl: "https://api.example.test",
            apiKey: "test-key",
            channels: config.channels.map((ch) => ({ ...ch, baseUrl: "https://api.example.test", apiKey: "test-key", hasApiKey: true })),
        };
        const prevConfig = useConfigStore.getState().config;
        useConfigStore.setState({ config: readyConfig });
        const buildConfigSpy = spyOn(canvasProjectGeneration, "buildGenerationConfig").mockReturnValue(readyConfig);

        const styleboardNode: CanvasNodeData = {
            id: "style-1",
            type: CanvasNodeType.Text,
            title: "项目画风",
            position: { x: 0, y: 0 },
            width: 300,
            height: 200,
            metadata: { workflowKind: "styleboard", content: "strict anime style" },
        };
        const failedMattingNode: CanvasNodeData = {
            id: "matting-1",
            type: CanvasNodeType.Image,
            title: "智能抠图",
            position: { x: 460, y: 60 },
            width: 320,
            height: 320,
            metadata: {
                model: "official::reference-matting-model",
                prompt: "",
                composerContent: "",
                status: "error",
                transparentBackground: "true",
                generationResultPlacement: "replace-node",
            },
        };
        const nodesRef = { current: [styleboardNode, sourceImage, failedMattingNode] };
        const connectionsRef = { current: [{ id: "edge-1", fromNodeId: sourceImage.id, toNodeId: failedMattingNode.id }] };
        const consumerCalls: Array<Parameters<typeof canvasProjectGeneration.runCanvasGenerationTaskToConsumer>[0]> = [];

        const styleSpy = spyOn(canvasStyleExecution, "resolveCanvasStyleExecution").mockImplementation(() => {
            throw new Error("styleboard should never run for promptless matting model");
        });
        const consumerSpy = spyOn(canvasProjectGeneration, "runCanvasGenerationTaskToConsumer").mockImplementation(async (input) => {
            consumerCalls.push(input);
        });

        try {
            let handleRetryNode!: ReturnType<typeof useCanvasGenerationRetry>;
            function Harness() {
                handleRetryNode = useCanvasGenerationRetry({
                    projectId: "proj-1",
                    assets: [],
                    addedSkills: [],
                    nodesRef,
                    connectionsRef,
                    setNodes: (updater) => {
                        nodesRef.current = typeof updater === "function" ? updater(nodesRef.current) : updater;
                    },
                    setRunningNodeId: () => undefined,
                    startGenerationRequest: () => new AbortController(),
                    finishGenerationRequest: () => undefined,
                    bindGenerationTask: () => undefined,
                    applyGenerationTaskResult: async () => undefined,
                    regenerateImageBatch: async () => undefined,
                });
                return null;
            }
            renderToStaticMarkup(createElement(Harness));
            await handleRetryNode(failedMattingNode);
            expect(styleSpy).not.toHaveBeenCalled();
            expect(consumerCalls).toHaveLength(1);
            expect(consumerCalls[0]!.prompt).toBe("");
            expect(consumerCalls[0]!.referenceImages).toHaveLength(1);
            expect(consumerCalls[0]!.config.model).toBe("official::reference-matting-model");
        } finally {
            buildConfigSpy.mockRestore();
            styleSpy.mockRestore();
            consumerSpy.mockRestore();
            useConfigStore.setState({ config: prevConfig });
        }
    });
});
