import { AppModal } from "@/components/ui/product/app-modal";
import { Tooltip } from "@/components/ui/base/tooltip";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronDown, Link2, Maximize2, SlidersHorizontal } from "lucide-react";

import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { useRuntimeProtocolCatalogVersion } from "@/lib/model-protocols";
import { modelOptionName, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { buildGenerationConfig as buildNodeConfig } from "@/lib/canvas/canvas-generation-config";
import {
    PROMPT_EDITOR_VIEWPORT_MARGIN,
    readPreferredPromptHeight,
    readPreferredPromptModalSize,
    writePreferredPromptHeight,
    writePreferredPromptModalSize,
} from "@/lib/canvas/canvas-prompt-editor-size";
import { canvasThemes } from "@/lib/canvas-theme";
import { hasDeclaredModelCapability, isBeefTVModelRoute, mergedImageCapabilityConfig, resolvedAudioSpeechProfile } from "@/lib/model-selection";
import { isMidjourneyImageModel, syncMidjourneySizeFromPromptChange } from "@/lib/midjourney-image";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasPromptFontControl } from "./canvas-prompt-font-control";
import { DEFAULT_PROMPT_FONT_SIZE, useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { isNodeRegenerateBlocked } from "@/lib/task-outcome";
import { CanvasPresetPicker, type CanvasPromptPreset } from "./canvas-preset-picker";
import { CanvasPromptOptimizerDrawer } from "./canvas-prompt-optimizer-drawer";
import { CanvasNodeType, type CanvasConnection, type CanvasGenerationMode, type CanvasNodeData, type CanvasNodeMetadata, type CanvasWorkspaceMode } from "@/types/canvas";
import { autoMentionCanvasResourceReferences, buildCanvasResourceReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { useAssetStore } from "@/stores/use-asset-store";
import { getCanvasNodePromptSelection, insertCanvasResourceMentionAtSelection, setCanvasNodePromptSelection, useCanvasPickConnectStore } from "@/lib/canvas/canvas-text-mention";
import { resolveVideoReferenceCapabilities, resolveVideoReferenceModeState, stripPromptFirstFrameClauses } from "@/lib/canvas/video-reference-mode";
import { syncActiveClientPlugins } from "@/lib/plugins/plugin-client-loader";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { useResolvedCanvasResourceReferences } from "./use-resolved-canvas-resource-references";
import { useCanvasReferenceCheck } from "./canvas-reference-feedback";
import type { CanvasReferenceAction } from "@/lib/canvas/canvas-reference-issues";
import { VideoReferenceModeSwitch } from "./canvas-node-reference-shelf";
import { CanvasAudioModeSwitcher } from "./canvas-audio-mode-controls";
import { isAudioNodeVideoTranslationMode } from "@/lib/audio-mode-bundle";
import { CanvasNodePromptFooterControls, useCanvasNodeGenerationPreview } from "./canvas-node-prompt-panel-controls";
import {
    CanvasNodePromptComposerHeader,
    CanvasNodePromptEditorSection,
    CanvasNodePromptVideoToolsSection,
    defaultMode,
} from "./canvas-node-prompt-sections";
import {
    PROMPT_EDITOR_MODAL_DEFAULT_HEIGHT,
    PROMPT_EDITOR_MODAL_DEFAULT_WIDTH,
    PROMPT_EDITOR_MODAL_WIDTH,
    PROMPT_REFERENCE_SHELF_HEIGHT,
    PromptModalResizeHandle,
    clampExpandedModalSize,
    clampPromptHeight,
    estimatePromptContentHeight,
    promptEditorBounds,
} from "./canvas-prompt-resize-handles";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    config?: AiConfig;
    projectId: string;
    node: CanvasNodeData;
    isRunning: boolean;
    onPromptChange: (nodeId: string, prompt: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onGenerate: (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => void;
    onOpenGenerationHistory?: () => void;
    onCreateGenerationReplacement?: (nodeId: string) => void;
    mentionReferences?: CanvasResourceReference[];
    onAddReference?: (nodeId: string, reference: CanvasResourceReference) => CanvasResourceReference | undefined;
    onRemoveReference?: (nodeId: string, reference: CanvasResourceReference) => void;
    onReorderReferences?: (nodeId: string, orderedNodeIds: string[]) => void;
    onReplaceReference?: (nodeId: string, oldReference: CanvasResourceReference, sourceNodeId: string) => void;
    onReplaceReferenceFiles?: (nodeId: string, oldReference: CanvasResourceReference, files: File[]) => void;
    referenceNodes?: CanvasNodeData[];
    referenceConnections?: CanvasConnection[];
    onLocateReferenceNode?: (nodeId: string) => void;
    onClose?: () => void;
    onNodeMouseDown?: (event: ReactPointerEvent, nodeId: string) => void;
    onImageSettingsOpenChange?: (open: boolean) => void;
    workspaceMode?: CanvasWorkspaceMode;
};

export function CanvasNodePromptPanel({ config: configProp, projectId, node, isRunning, onPromptChange, onConfigChange, onGenerate, onOpenGenerationHistory, onCreateGenerationReplacement, mentionReferences = [], onAddReference, onRemoveReference, onReorderReferences, onReplaceReference, onReplaceReferenceFiles, referenceNodes = [node], referenceConnections = [], onLocateReferenceNode, onClose, onNodeMouseDown, onImageSettingsOpenChange, workspaceMode = "professional" }: CanvasNodePromptPanelProps) {
    const effectiveConfig = useEffectiveConfig();
    const globalConfig = configProp || effectiveConfig;
    const themeName = useActiveTheme();
    const theme = canvasThemes[themeName];
    const preferredFontSize = useCreationPreferencesStore((state) => state.preferences.promptFontSize);
    const promptFontSize = preferredFontSize ?? DEFAULT_PROMPT_FONT_SIZE;
    const expandedFontSize = promptFontSize;
    useEffect(() => {
        syncActiveClientPlugins();
    }, []);
    const promptActionEntries = usePluginSlot("canvas.promptActions");
    const promptOptimizerEntry = useMemo(
        () => promptActionEntries.find((entry) => Boolean(entry.payload.optimizer) || entry.payload.id === "prompt-optimizer"),
        [promptActionEntries],
    );
    const promptOptimizerProvider = promptOptimizerEntry?.payload.optimizer ?? null;
    const simpleMode = workspaceMode === "simple";
    const mode = defaultMode(node.type);
    const autoLinkLabel = mode === "image" || mode === "video" || mode === "audio" ? "AutoLink" : "引用";
    const hasTextContent = node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim());
    const hasImageContent = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content);
    const savedPrompt = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
    const [prompt, setPrompt] = useState(savedPrompt);
    const [presetOpen, setPresetOpen] = useState(false);
    const [expandedPresetOpen, setExpandedPresetOpen] = useState(false);
    const [expandedPromptOpen, setExpandedPromptOpen] = useState(false);
    const [expandedModalRendered, setExpandedModalRendered] = useState(false);
    const [expandedModalSize, setExpandedModalSize] = useState<{ width: number; height: number } | null>(() => readPreferredPromptModalSize());
    const expandedModalRef = useRef<HTMLDivElement>(null);
    const [promptContentHeight, setPromptContentHeight] = useState(() => estimatePromptContentHeight(savedPrompt, false));
    const [expandedPromptContentHeight, setExpandedPromptContentHeight] = useState(() => estimatePromptContentHeight(savedPrompt, true));
    const [manualPromptHeight, setManualPromptHeight] = useState<number | null>(() => readPreferredPromptHeight());
    const [paramsExpanded, setParamsExpanded] = useState(false); // #98 决策2：B区参数区折叠状态（手风琴）
    const [promptOptimizerOpen, setPromptOptimizerOpen] = useState(false);
    const [autoLinkEnabled, setAutoLinkEnabled] = useState(true);
    const pickConnectTargetNodeId = useCanvasPickConnectStore((state) => state.pickConnectTargetNodeId);
    const togglePickConnectTargetNodeId = useCanvasPickConnectStore((state) => state.togglePickConnectTargetNodeId);
    const pickConnectActive = pickConnectTargetNodeId === node.id;
    const allMentionReferences = useMemo(() => {
        if (referenceNodes.length <= 1) return mentionReferences;
        const existingNodeIds = new Set(mentionReferences.map((item) => item.nodeId).filter(Boolean));
        const unconnected = buildCanvasResourceReferences(referenceNodes, referenceConnections).filter(
            (item) => item.kind !== "skill" && item.nodeId && item.nodeId !== node.id && !existingNodeIds.has(item.nodeId),
        );
        return unconnected.length ? [...mentionReferences, ...unconnected] : mentionReferences;
    }, [mentionReferences, node.id, referenceConnections, referenceNodes]);
    const suppressPromptMentions = mode === "audio" && !simpleMode && isAudioNodeVideoTranslationMode(globalConfig, node);
    const resolvedMentionReferences = useResolvedCanvasResourceReferences(allMentionReferences, { projectId });
    const referenceCheck = useCanvasReferenceCheck(
        node.id,
        suppressPromptMentions ? "" : prompt,
        resolvedMentionReferences,
        referenceNodes,
        referenceConnections,
    );
    const [referenceAction, setReferenceAction] = useState<CanvasReferenceAction | null>(null);
    const [caretRequest, setCaretRequest] = useState<{ offset: number; key: number } | null>(null);
    const promptSelectionRef = useRef<{ start: number; end: number } | null>(null);
    const missingSubmissionIdentity = ["submitting", "unknown"].includes(node.metadata?.generationSubmissionState || "") && !node.metadata?.taskId && !node.metadata?.taskClientOperationId?.trim();
    const needsRecoverySection = missingSubmissionIdentity || (!isRunning && isNodeRegenerateBlocked(node.metadata));
    const assets = useAssetStore((state) => state.assets);
    const activeReferences = useMemo(() => resolvedMentionReferences.filter((item) => item.active && item.kind !== "skill"), [resolvedMentionReferences]);
    const videoFrameOptions = useMemo(() => resolvedMentionReferences.filter((item) => item.active && item.kind === "image").map((item) => ({ nodeId: item.nodeId, label: item.label, title: item.title, previewUrl: item.previewUrl })), [resolvedMentionReferences]);
    const connectedImageNodeIds = useMemo(() => new Set(videoFrameOptions.map((item) => item.nodeId)), [videoFrameOptions]);
    const preview = useCanvasNodeGenerationPreview({
        globalConfig,
        node,
        mode,
        prompt,
        referenceNodes,
        referenceConnections,
        assets,
        simpleMode,
        isRunning,
        connectedImageNodeIds,
    });
    const { config, requirements, priceChannel, currentModelCompatibilityError, livePreflightError, modelAllowsEmptyPrompt, allowsEmptyPrompt, effectiveVideoOperation, audioNodeState } = preview;
    const activeReferenceCount = activeReferences.length;
    useRuntimeProtocolCatalogVersion();
    const isBeefTVRoute = isBeefTVModelRoute(config.model, config);
    const videoProfile = mode === "video" ? modelCapabilityConfigFor(config, config.model).video : undefined;
    const {
        endFrameSupported,
        lastFrameOnlySupported,
        referenceVideoSupported,
        maxFrameAudios,
        middleFrameSupport,
        middleFrameSupported,
        referenceOrderSupported,
        controlsSupported,
        preferReferenceMode,
    } = mode === "video"
        ? resolveVideoReferenceCapabilities(config.model, videoProfile, hasDeclaredModelCapability(config, config.model, "video"), isBeefTVRoute)
        : {
              endFrameSupported: false,
              lastFrameOnlySupported: false,
              referenceVideoSupported: false,
              maxFrameAudios: 0,
              middleFrameSupport: "unsupported" as const,
              middleFrameSupported: false,
              referenceOrderSupported: false,
              controlsSupported: false,
              preferReferenceMode: false,
          };
    const hasVisualOrVideoReference = activeReferences.some((item) => item.kind === "image" || item.kind === "character" || item.kind === "video");
    const videoModeState = useMemo(() => {
        if (mode !== "video" || simpleMode || !hasVisualOrVideoReference || ["extend", "inpaint"].includes(effectiveVideoOperation || "")) return undefined;
        return resolveVideoReferenceModeState({
            metadata: node.metadata,
            preferredMode: effectiveVideoOperation === "reference_to_video" ? "all" : undefined,
            references: resolvedMentionReferences,
            endFrameSupported,
            lastFrameOnlySupported,
            referenceVideoSupported,
            maxFrameAudios,
            preferReferenceMode,
            prompt,
        });
    }, [effectiveVideoOperation, endFrameSupported, hasVisualOrVideoReference, lastFrameOnlySupported, maxFrameAudios, mode, node.metadata, preferReferenceMode, prompt, referenceVideoSupported, resolvedMentionReferences, simpleMode]);
    const videoReferenceInputs = useMemo(() => activeReferences.flatMap((reference) => reference.kind === "skill" ? [] : [{ nodeId: reference.nodeId, type: reference.kind, title: reference.title }]), [activeReferences]);
    const selectedVideoFrames = [node.metadata?.videoStartFrameNodeId, node.metadata?.videoEndFrameNodeId, node.metadata?.videoMiddleFrameNodeId]
        .filter((id): id is string => Boolean(id && connectedImageNodeIds.has(id)));
    const hasReferenceOrder = referenceOrderSupported && videoReferenceInputs.some((input) => ["image", "character", "video", "audio"].includes(input.type) && !selectedVideoFrames.includes(input.nodeId));
    const hasVideoPromptTools = mode === "video" && !simpleMode && ((middleFrameSupported && videoFrameOptions.length > 0) || hasReferenceOrder);
    const renderVideoPromptTools = () => (
        <CanvasNodePromptVideoToolsSection
            node={node}
            middleFrameSupported={middleFrameSupported}
            endFrameSupported={endFrameSupported}
            canSelectAll={videoModeState?.canSelectAll}
            resolvedStartFrameNodeId={videoModeState?.startFrameNodeId}
            resolvedEndFrameNodeId={videoModeState?.endFrameNodeId}
            referenceOrderSupported={referenceOrderSupported}
            videoFrameOptions={videoFrameOptions}
            videoReferenceInputs={videoReferenceInputs}
            referenceSummary={requirements.input}
            onConfigChange={onConfigChange}
        />
    );
    const monochromeAccent = theme.node.activeStroke;
    const composerTokens = {
        "--canvas-composer-surface": theme.node.panel,
        "--canvas-composer-control-surface": theme.toolbar.itemHover,
        "--canvas-composer-control-hover": theme.toolbar.activeBg,
        "--canvas-composer-shadow": theme.node.shadow,
        "--cn-text": theme.node.text,
    } as CSSProperties;
    const composerSurfaceStyle = {
        ...composerTokens,
        background: theme.node.panel,
        color: theme.node.text,
        boxShadow: theme.node.shadow,
    } as CSSProperties;
    const promptBounds = promptEditorBounds(false, activeReferenceCount > 0, promptFontSize);
    const expandedPromptBounds = promptEditorBounds(true, activeReferenceCount > 0, expandedFontSize);
    const composerHeight = manualPromptHeight !== null
        ? clampPromptHeight(manualPromptHeight, { min: promptBounds.min, max: promptBounds.manualMax })
        : clampPromptHeight(promptContentHeight + (activeReferenceCount ? PROMPT_REFERENCE_SHELF_HEIGHT : 0), promptBounds);
    const expandedComposerHeight = clampPromptHeight(expandedPromptContentHeight + (activeReferenceCount ? PROMPT_REFERENCE_SHELF_HEIGHT : 0), expandedPromptBounds);
    const handleManualPromptHeightChange = (next: number | null) => {
        setManualPromptHeight(next);
        writePreferredPromptHeight(next);
    };
    const handleExpandedModalSizeChange = (next: { width: number; height: number } | null) => {
        setExpandedModalSize(next);
        writePreferredPromptModalSize(next);
    };
    const measureExpandedModalSize = () => {
        const rect = expandedModalRef.current?.getBoundingClientRect();
        if (!rect?.width || !rect.height) return { width: PROMPT_EDITOR_MODAL_DEFAULT_WIDTH, height: PROMPT_EDITOR_MODAL_DEFAULT_HEIGHT };
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const canOptimizePrompt = Boolean(promptOptimizerProvider) && (mode === "image" || mode === "video");
    const isPortraitTexture = mode === "image" && Boolean(node.metadata?.portraitTexture);
    const autoMentionedPrompt = useMemo(() => autoMentionCanvasResourceReferences(prompt, resolvedMentionReferences), [prompt, resolvedMentionReferences]);
    const canAutoMention = autoMentionedPrompt !== prompt;

    useEffect(() => {
        setPrompt(savedPrompt);
    }, [node.id, savedPrompt]);

    useEffect(() => {
        setReferenceAction(null);
        setCaretRequest(null);
        promptSelectionRef.current = null;
        setCanvasNodePromptSelection(node.id, null);
        setExpandedPromptOpen(false);
        setExpandedPresetOpen(false);
        setPromptContentHeight(estimatePromptContentHeight(savedPrompt, false));
        setExpandedPromptContentHeight(estimatePromptContentHeight(savedPrompt, true));
        return () => {
            setCanvasNodePromptSelection(node.id, null);
            if (useCanvasPickConnectStore.getState().pickConnectTargetNodeId === node.id) {
                useCanvasPickConnectStore.getState().setPickConnectTargetNodeId(null);
            }
        };
    }, [node.id]);

    useEffect(() => {
        if (!expandedPromptOpen) return;
        const constrainSize = () => setExpandedModalSize((size) => {
            if (!size) return size;
            const next = clampExpandedModalSize(size);
            return next.width === size.width && next.height === size.height ? size : next;
        });
        constrainSize();
        window.addEventListener("resize", constrainSize);
        return () => window.removeEventListener("resize", constrainSize);
    }, [expandedPromptOpen]);

    const skillReferences = useMemo(() => resolvedMentionReferences.filter((item) => item.kind === "skill"), [resolvedMentionReferences]);

    const updatePrompt = (value: string) => {
        const previousPrompt = prompt;
        setPrompt(value);
        onPromptChange(node.id, value);
        const patch: Partial<CanvasNodeMetadata> = {};
        if (node.metadata?.generationPreflightError) patch.generationPreflightError = undefined;
        if (mode === "image" && isMidjourneyImageModel(config.model)) {
            const presets = mergedImageCapabilityConfig(config, config.model).size.presets;
            const syncedSize = syncMidjourneySizeFromPromptChange(previousPrompt, value, config.size, presets);
            if (syncedSize) patch.size = syncedSize;
        }
        if (Object.keys(patch).length) onConfigChange(node.id, patch);
        if (/(^|\s)\/[\p{L}\p{N}_-]*$/u.test(value)) {
            if (expandedPromptOpen) setExpandedPresetOpen(true);
            else setPresetOpen(true);
        }
    };

    const applyPreset = (preset: CanvasPromptPreset) => {
        const withoutSlash = prompt.replace(/(^|\s)\/[\p{L}\p{N}_-]*$/u, "$1").trimEnd();
        updatePrompt(withoutSlash ? `${withoutSlash}\n${preset.prompt}` : preset.prompt);
    };

    const insertPromptReference = (reference: CanvasResourceReference) => {
        const selection = promptSelectionRef.current ?? getCanvasNodePromptSelection(node.id);
        const inserted = insertCanvasResourceMentionAtSelection(prompt, reference, selection);
        const nextSelection = { start: inserted.cursor, end: inserted.cursor };
        promptSelectionRef.current = nextSelection;
        setCanvasNodePromptSelection(node.id, nextSelection);
        updatePrompt(inserted.prompt);
        setCaretRequest({ offset: inserted.cursor, key: Date.now() });
    };

    const submit = () => {
        const isVideoTranslation = mode === "audio" && audioNodeState?.effectiveOperation === "video_translation";
        const text = isVideoTranslation ? "" : prompt.trim();
        if ((!text && !allowsEmptyPrompt) || isRunning || currentModelCompatibilityError || livePreflightError) return false;
        if (!isVideoTranslation && referenceCheck.issues.length) {
            setReferenceAction({ type: "locate", token: referenceCheck.issues[0].token, key: Date.now() });
            return false;
        }
        onGenerate(node.id, mode, text);
        return true;
    };

    const submitExpandedPrompt = () => {
        if (submit()) {
            setExpandedPresetOpen(false);
            setExpandedPromptOpen(false);
        }
    };

    const handleSelectVideoReferenceMode = (nextMode: "frames" | "all") => {
        if (nextMode === "frames" && videoModeState?.promptFirstFrameNodeId) {
            updatePrompt(stripPromptFirstFrameClauses(prompt));
        }
    };

    const audioPromptCounter = useMemo(() => {
        if (mode !== "audio" || audioNodeState?.effectiveOperation === "video_translation") return null;
        const trimmed = prompt.trim();
        if (!trimmed) return null;
        const effectiveModel = audioNodeState?.effectiveModelOption || config.model || config.audioModel;
        const profile = resolvedAudioSpeechProfile(config, effectiveModel);
        if (!profile.promptMaxChars || profile.promptMaxChars <= 0) return null;
        const chars = Array.from(trimmed).length;
        const exceeded = chars > profile.promptMaxChars;
        const nearLimit = !exceeded && chars > profile.promptMaxChars * 0.85;
        const label = `${chars}/${profile.promptMaxChars}`;
        const tooltip = `当前 ${chars} / ${profile.promptMaxChars} 字`;
        return { label, tooltip, exceeded, nearLimit };
    }, [audioNodeState?.effectiveModelOption, audioNodeState?.effectiveOperation, config, mode, prompt]);

    const renderComposerHeader = (expanded: boolean) => (
        <CanvasNodePromptComposerHeader
            expanded={expanded}
            node={node}
            mode={mode}
            config={config}
            prompt={prompt}
            isRunning={isRunning}
            isPortraitTexture={isPortraitTexture}
            activeReferences={activeReferences}
            monochromeAccent={monochromeAccent}
            theme={theme}
            videoModeState={videoModeState}
            promptActionEntries={promptActionEntries}
            canOptimizePrompt={canOptimizePrompt}
            onNodeMouseDown={onNodeMouseDown}
            onConfigChange={onConfigChange}
            onSelectVideoReferenceMode={handleSelectVideoReferenceMode}
            onUpdatePrompt={updatePrompt}
            onOpenOptimizer={() => setPromptOptimizerOpen(true)}
            onExpandPrompt={() => setExpandedPromptOpen(true)}
            onClose={onClose}
        />
    );

    const renderComposerControls = (expanded: boolean) => (
        <CanvasNodePromptFooterControls
            expanded={expanded}
            simpleMode={simpleMode}
            mode={mode}
            node={node}
            globalConfig={globalConfig}
            preview={preview}
            presetControl={
                <CanvasPresetPicker
                    mode={mode}
                    skillReferences={skillReferences}
                    open={expanded ? expandedPresetOpen : presetOpen}
                    onOpenChange={expanded ? setExpandedPresetOpen : setPresetOpen}
                    onSelect={applyPreset}
                    currentPrompt={prompt}
                    appearance="quiet"
                    compact
                />
            }
            activeReferenceCount={activeReferenceCount}
            canAutoMention={canAutoMention}
            autoLinkEnabled={autoLinkEnabled}
            autoLinkLabel={autoLinkLabel}
            pickConnectActive={pickConnectActive}
            isRunning={isRunning}
            controlsSupported={controlsSupported}
            middleFrameSupported={middleFrameSupport !== "unsupported"}
            endFrameSupported={endFrameSupported}
            theme={theme}
            onAutoMention={() => updatePrompt(autoMentionedPrompt)}
            onAutoLinkEnabledChange={setAutoLinkEnabled}
            onTogglePickConnect={() => togglePickConnectTargetNodeId(node.id)}
            onConfigChange={onConfigChange}
            onImageSettingsOpenChange={onImageSettingsOpenChange}
            onSubmit={() => (expanded ? submitExpandedPrompt() : submit())}
        />
    );

    const renderPromptEditor = (expanded: boolean, fill = false) => (
        <CanvasNodePromptEditorSection
            expanded={expanded}
            fill={fill}
            bounds={expanded ? expandedPromptBounds : promptBounds}
            height={expanded ? expandedComposerHeight : composerHeight}
            fontSize={expanded ? expandedFontSize : promptFontSize}
            node={node}
            mode={mode}
            config={config}
            prompt={prompt}
            theme={theme}
            videoModeState={videoModeState}
            audioNodeState={audioNodeState}
            pickConnectActive={pickConnectActive}
            hasConnectedVideo={(requirements.input?.videoCount || 0) > 0}
            onTogglePickConnect={() => togglePickConnectTargetNodeId(node.id)}
            resolvedMentionReferences={resolvedMentionReferences}
            referenceCheck={referenceCheck}
            expandedPromptOpen={expandedPromptOpen}
            referenceAction={referenceAction}
            caretRequest={caretRequest}
            autoLinkEnabled={autoLinkEnabled}
            hasImageContent={hasImageContent}
            hasTextContent={hasTextContent}
            allowsEmptyPrompt={modelAllowsEmptyPrompt}
            currentModelCompatibilityError={currentModelCompatibilityError}
            livePreflightError={livePreflightError}
            needsRecoverySection={needsRecoverySection}
            onReferenceActionChange={setReferenceAction}
            onSelectionChange={(range) => {
                promptSelectionRef.current = range;
            }}
            onInsertReference={insertPromptReference}
            onRemoveReference={onRemoveReference}
            onReorderReferences={onReorderReferences}
            onReplaceReference={onReplaceReference}
            onReplaceReferenceFiles={onReplaceReferenceFiles}
            onAddReference={onAddReference}
            onConfigChange={onConfigChange}
            onUpdatePrompt={updatePrompt}
            onContentSizeChange={expanded ? setExpandedPromptContentHeight : setPromptContentHeight}
            onManualResize={handleManualPromptHeightChange}
            onResetManualResize={() => handleManualPromptHeightChange(null)}
            onLocateReferenceNode={onLocateReferenceNode}
            onOpenGenerationHistory={onOpenGenerationHistory}
            onCreateGenerationReplacement={onCreateGenerationReplacement}
        />
    );

    return (
        <CanvasPromptOptimizerDrawer
            open={promptOptimizerOpen}
            prompt={prompt}
            generationMode={mode === "image" || mode === "video" ? mode : "image"}
            targetModel={modelOptionName(config.model) || config.model}
            targetProtocol={priceChannel.modelProfiles?.find((item) => item.model === modelOptionName(config.model))?.protocol || priceChannel.interfaceType}
            config={globalConfig}
            optimizerModel={globalConfig.textModel}
            references={activeReferences}
            provider={promptOptimizerProvider}
            onClose={() => setPromptOptimizerOpen(false)}
            onApply={(nextPrompt) => updatePrompt(nextPrompt)}
        >
            <div
                className="canvas-node-composer canvas-node-composer--libtv canvas-node-composer-type"
                style={composerSurfaceStyle}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onWheel={(event) => event.stopPropagation()}
            >
                {renderComposerHeader(false)}

                <div className="canvas-node-composer-prompt-tools">
                    {videoModeState ? (
                        <div className="mr-auto flex min-w-0 items-center">
                            <VideoReferenceModeSwitch state={videoModeState} theme={theme} onSelectMode={handleSelectVideoReferenceMode} onChange={(patch) => onConfigChange(node.id, patch)} />
                        </div>
                    ) : mode === "audio" && audioNodeState?.bundle?.hasModes ? (
                        <div className="mr-auto flex min-w-0 items-center">
                            <CanvasAudioModeSwitcher
                                bundle={audioNodeState.bundle}
                                selectedMode={audioNodeState.selectedMode}
                                theme={theme}
                                onChange={(nextMode) => onConfigChange(node.id, { audioMode: nextMode })}
                            />
                        </div>
                    ) : null}
                    {audioPromptCounter ? (
                        <Tooltip title={audioPromptCounter.tooltip}>
                            <span
                                className="shrink-0 select-none px-1 text-xs tabular-nums"
                                style={{
                                    color: audioPromptCounter.exceeded
                                        ? theme.accent.danger
                                        : audioPromptCounter.nearLimit
                                          ? "var(--status-warning)"
                                          : theme.node.muted,
                                }}
                            >
                                {audioPromptCounter.label}
                            </span>
                        </Tooltip>
                    ) : null}
                    <Tooltip title={pickConnectActive ? "正在点选连线引用（点击画布节点自动连线并插入 @引用，按 Esc 退出）" : "点选连线引用（或按住 Option/Alt 点击画布节点）"}>
                        <button
                            type="button"
                            aria-pressed={pickConnectActive}
                            aria-label="点选连线引用"
                            className="canvas-node-composer-header-action inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5"
                            style={pickConnectActive ? { background: monochromeAccent, color: theme.canvas.background } : undefined}
                            onClick={() => togglePickConnectTargetNodeId(node.id)}
                        >
                            <Link2 className="size-3" />
                            <span className="font-medium">点选连线</span>
                        </button>
                    </Tooltip>
                    {!(mode === "audio" && audioNodeState?.effectiveOperation === "video_translation") ? <CanvasPromptFontControl /> : null}
                    {!(mode === "audio" && audioNodeState?.effectiveOperation === "video_translation") ? <button type="button" className="canvas-node-composer-header-action grid size-6 place-items-center rounded-md" onClick={() => setExpandedPromptOpen(true)} aria-label="放大编辑提示词" title="放大编辑提示词"><Maximize2 className="size-3" /></button> : null}
                </div>

                {renderPromptEditor(false)}

                {/* B区 参数区（对应 #98 决策2：默认折叠，手风琴展开）*/}
                {hasVideoPromptTools ? (
                    <div className="canvas-node-composer-parameters overflow-hidden">
                        <button
                            type="button"
                            className="canvas-node-composer-parameters-toggle flex w-full items-center gap-1.5 rounded-[var(--r-md)] px-2 py-1 font-medium transition-colors"
                            style={{ color: theme.node.muted }}
                            onClick={() => setParamsExpanded(!paramsExpanded)}
                            aria-expanded={paramsExpanded}
                            aria-label={paramsExpanded ? "收起参数" : "展开参数"}
                        >
                            <SlidersHorizontal className="size-3" strokeWidth={1.8} />
                            <span className="flex-1 text-left">参数</span>
                            <ChevronDown className={`size-3 transition-transform duration-200 ${paramsExpanded ? "rotate-180" : ""}`} strokeWidth={1.8} />
                        </button>
                        {paramsExpanded ? (
                            <div className="pt-1">
                                {renderVideoPromptTools()}
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {renderComposerControls(false)}

                <AppModal
                    className="canvas-prompt-editor-modal"
                    open={expandedPromptOpen}
                    afterOpenChange={setExpandedModalRendered}
                    title={null}
                    footer={null}
                    width={expandedModalSize ? expandedModalSize.width : PROMPT_EDITOR_MODAL_WIDTH}
                    style={{ maxWidth: `calc(100vw - ${PROMPT_EDITOR_VIEWPORT_MARGIN}px)` }}
                    onCancel={() => {
                        setExpandedPresetOpen(false);
                        setExpandedPromptOpen(false);
                    }}
                    styles={{
                        container: { border: 0, borderRadius: "var(--canvas-composer-radius)", padding: 0, overflow: "hidden", background: theme.node.panel, boxShadow: theme.node.shadow },
                        body: { minHeight: 0, padding: 0 },
                    }}
                >
                    {expandedPromptOpen || expandedModalRendered ? (
                        <div ref={expandedModalRef} className="canvas-node-composer-type relative flex min-h-0 flex-col" style={{ ...composerTokens, color: theme.node.text, maxHeight: `calc(100dvh - ${PROMPT_EDITOR_VIEWPORT_MARGIN}px)`, ...(expandedModalSize ? { height: expandedModalSize.height } : null) }}>
                            <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                                <div className="shrink-0 pr-8">{renderComposerHeader(true)}</div>
                                {renderPromptEditor(true, Boolean(expandedModalSize))}
                                {hasVideoPromptTools ? (
                                    <div className="canvas-node-composer-parameters shrink-0">
                                        {renderVideoPromptTools()}
                                    </div>
                                ) : null}
                                <div className="shrink-0">{renderComposerControls(true)}</div>
                            </div>
                            <PromptModalResizeHandle size={expandedModalSize} measure={measureExpandedModalSize} onResize={handleExpandedModalSizeChange} onReset={() => handleExpandedModalSizeChange(null)} accent={theme.node.muted} />
                        </div>
                    ) : null}
                </AppModal>
            </div>
        </CanvasPromptOptimizerDrawer>
    );
}

export { buildNodeConfig };
