import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { createCanvasPageUiStore } from "../../src/stores/canvas/use-canvas-page-ui-store";
const pageUi = createCanvasPageUiStore();

// Run in a separate process: deterministic model/network boundaries must not leak
// into the rest of the frontend suite. The real hook owns confirmation and dispatch.
const confirmations: { onOk: () => void }[] = [];
const dispatched: any[] = [];
const react = await import("react");
const clientDiagnostics = await import("@/services/diagnostics/client-diagnostics");
mock.module("@/lib/canvas/canvas-generation-config", () => ({ canvasVideoOperationPreference: () => undefined, normalizeAudioConfigForEffectiveModel: (_config: any, generationConfig: any, effectiveModelOption: string) => ({ ...generationConfig, model: effectiveModelOption, audioModel: effectiveModelOption, audioInstructions: "" }), supportsCanvasVideoReferenceModes: () => false, resolvedCanvasGenerationRequirements: (config: any, node: any, capability: string, input: any) => ({ capability, input, videoSeconds: config.videoSeconds, videoOperation: node?.metadata?.videoEditOperation }) }));
mock.module("react", () => ({ ...react, default: react.default, useCallback: (fn: any) => fn, useRef: (value: any) => ({ current: value }) }));
mock.module("antd", () => ({ App: { useApp: () => ({ modal: { confirm: (input: any) => { confirmations.push(input); return { destroy() {} }; } }, message: { loading: () => {}, destroy: () => {}, error: (x: string) => { throw Error(x); }, info: () => {}, warning: () => {} } }) } }));
// Only suppress event recording; task/operation dependencies retain real trace helpers.
mock.module("@/services/diagnostics/client-diagnostics", () => ({ ...clientDiagnostics, recordDiagnosticEvent: () => {} }));
mock.module("@/stores/use-config-store", () => ({
    useEffectiveConfig: () => ({}),
    useConfigStore: (select: any) => select({ isAiConfigReady: () => true }),
    resolveModelRequestConfig: () => ({}),
    channelModelProfile: () => undefined,
    modelOptionName: (model: string) => model,
    resolveModelChannel: () => undefined,
}));
mock.module("@/lib/canvas/canvas-resource-references", () => ({ referencedAssetIdsInPrompt: () => [] }));
mock.module("@/services/workspace-asset-read", () => ({ loadWorkspaceAssetsForUse: async () => { throw new Error("unexpected library lookup in live-graph-only fixture"); } }));
mock.module("@/stores/use-asset-store", () => ({ useAssetStore: { getState: () => ({ assets: [] }) } }));
mock.module("@/components/canvas/canvas-node-generation", () => ({ buildNodeGenerationContext: (_nodes: any, _edges: any, _id: any, prompt: string) => ({ prompt, referenceImages: [], referenceVideos: [], referenceAudios: [], characterReferences: [], resolvedCharacterVoices: [] }), hydrateNodeGenerationContext: async (context: any) => context, compileNodeGenerationReferences: (context: any) => context }));
mock.module("@/pages/canvas/canvas-assistant-proposal-execution", () => ({ buildConfirmedGenerationConfig: () => ({ model: "fixture", size: "1:1" }) }));
const submission = await import("@/lib/canvas/canvas-generation-submission");
mock.module("@/lib/canvas/canvas-generation-submission", () => ({ ...submission, canvasGenerationRequestFingerprint: () => "repeat" }));
mock.module("@/lib/canvas/canvas-project-generation", () => ({ MISSING_GENERATION_TASK_IDENTITY_DETAILS: "missing task identity", isGenerationCanceled: () => false, buildVideoGenerationMetadata: () => ({ videoEditOperation: "text_to_video" }) }));
mock.module("@/lib/model-selection", () => ({ audioSubmissionCompatibilityError: () => "", imageModelAllowsEmptyPrompt: () => false, modelCompatibilityError: () => "", modelGroupReferenceLimits: () => undefined, modelRequestOptions: () => ({}), resolvedAudioSpeechProfile: () => ({ kind: "declared", voices: [], formats: [], defaultVoice: "", defaultFormat: "mp3", speedMin: 0.5, speedMax: 2, speedOptions: ["1"] }) }));
mock.module("@/services/skill-runtime", () => ({ skillRuntime: { prepare: async ({ prompt }: any) => ({ prompt, metadata: {} }) } }));
mock.module("@/lib/canvas/canvas-style-execution", () => ({ resolveCanvasStyleExecution: () => undefined }));
mock.module("@/pages/canvas/canvas-generation-failure", () => ({ canvasImagePendingResultMessage: () => "", canvasGenerationFailureMetadata: () => ({}) }));
mock.module("@/components/generation-reference-links", () => ({ createReferenceLinkResolver: () => undefined }));
mock.module("@/pages/canvas/canvas-image-generation-executor", () => ({ executeImageGeneration: async (input: any) => { dispatched.push(input); input.nodesRef.current = input.canvasNodes.map((n: any) => n.id === input.nodeId ? { ...n, metadata: { ...n.metadata, storageKey: "new:" + n.id, taskId: "new-task:" + n.id } } : n); } }));
mock.module("@/pages/canvas/canvas-media-generation-executors", () => ({ executeVideoGeneration: async (input: any) => { dispatched.push(input); }, executeAudioGeneration: async () => {} }));
mock.module("@/pages/canvas/canvas-text-generation-executor", () => ({ executeTextGeneration: async () => {} }));

const { useCanvasGenerationExecutor } = await import(process.env.BEEFTV_EXECUTOR_MODULE || "@/pages/canvas/use-canvas-generation-executor");
const node = (id: string) => ({ id, type: "image", title: id, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { status: "success", content: "old:" + id, storageKey: "old:" + id, taskId: "old-task:" + id, prompt: "coffee", lastGenerationRequestFingerprint: "repeat" } });
const frozenNodes = [node("image"), node("text")];
const nodesRef = { current: structuredClone(frozenNodes) };
const connectionsRef = { current: [] as any[] };
const no = () => {};
const generate = useCanvasGenerationExecutor({ pageUi, projectId: "canvas", addedSkills: [], assets: [], nodesRef, connectionsRef, setNodes: no, setConnections: no, setRunningNodeId: no, startGenerationRequest: () => new AbortController(), finishGenerationRequest: no, bindGenerationTask: no, applyGenerationTaskResult: async () => {} });
const options = { confirmedInputs: { nodes: frozenNodes, connections: [], config: {} as any, assets: [], skills: [] } };
const first = generate("image", "image", "coffee", options);
const second = generate("text", "image", "coffee", options);
const deadline = Date.now() + 2000;
while (confirmations.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1));
assert.equal(confirmations.length, 2, "both targets must reach duplicate confirmation");
confirmations[0]!.onOk();
await first;
connectionsRef.current = [{ id: "new-link", fromNodeId: "image", toNodeId: "text" }];
// A user may wait until the first paid task finishes before confirming the second.
confirmations[1]!.onOk();
await second;
assert.equal(dispatched.length, 2);
assert.equal(dispatched[1].canvasNodes.find((n: any) => n.id === "image").metadata.storageKey, "new:image");
assert.equal(nodesRef.current.find(n => n.id === "image")!.metadata.taskId, "new-task:image");
assert.equal(nodesRef.current.find(n => n.id === "text")!.metadata.taskId, "new-task:text");
assert.equal(dispatched[1].canvasConnections[0].id, "new-link");
assert.equal(dispatched[1].sourceNode.metadata.storageKey, "old:text");
assert.equal(frozenNodes[0]!.metadata.storageKey, "old:image");
console.log("PASS: shared frozen inputs, two concurrent targets, delayed repeat confirmation retain live results and connections");
