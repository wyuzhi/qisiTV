import { Button, InputNumber } from "antd";
import { useMemo, type CSSProperties, type ReactNode } from "react";
import { ArrowUp, LoaderCircle, Volume2, VolumeX } from "lucide-react";

import { GenerationCostLabel, useGenerationCostEstimateState } from "@/components/generation/generation-cost-badge";
import { useOptionalBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { ModelPicker } from "@/components/model-picker";
import { Tooltip } from "@/components/ui/base/tooltip";
import { AUDIO_GENERATION_PARAM_KEYS } from "@/lib/audio-generation";
import { isAudioNodeVideoTranslationMode, resolveEffectiveAudioNodeState, type EffectiveAudioNodeState } from "@/lib/audio-mode-bundle";
import { buildCanvasGenerationRequirements, buildGenerationConfig as buildNodeConfig, canvasVideoOperationPreference, imageModelSelectionPatch, videoModelSelectionPatch } from "@/lib/canvas/canvas-generation-config";
import { hasConnectedExplicitVideoFrame } from "@/lib/canvas/video-reference-mode";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { canvasNodeCostTarget, formatInlineCostEstimate, type InlineCostDisplay } from "@/lib/generation-cost-estimate";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import {
    configuredModelDisplayName,
    declaredOrOmniVideoCapability,
    hasDeclaredAudioMediaCapability,
    imageModelAllowsEmptyPrompt,
    isBeefTVModelRoute,
    modelCompatibilityError,
    modelRequestOptions,
    resolveVideoOperation,
    type ModelRequirements,
} from "@/lib/model-selection";
import { evaluateProviderExternalAssetCompatibility } from "@/lib/provider-external-assets";
import { navigateToSettings } from "@/lib/settings-navigation";
import { resolveCanvasVideoSettingsConstraints, type VideoSettingsConstraints } from "@/lib/video-settings-constraints";
import type { Asset } from "@/stores/use-asset-store";
import { isBeefTVAuthenticated } from "@/services/api/beeftv-connection";
import { MANAGED_BEEFTV_CREDENTIAL_REF, resolveModelChannel, resolveModelRequestConfig, selectableModelsByCapability, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { usePluginStore } from "@/stores/use-plugin-store";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import type { CanvasConnection, CanvasGenerationMode, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasCameraControlPopover } from "./canvas-camera-control-popover";
import { CanvasH3Controls, CanvasH3UnsupportedFrames } from "./canvas-h3-controls";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { resolveCanvasNodeGenerationPreview } from "./canvas-node-generation";
import { ReferenceToolsPopover } from "./canvas-node-reference-shelf";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";

export type CanvasNodeGenerationPanelPreview = {
    config: AiConfig;
    requirements: ModelRequirements;
    availableModels: string[];
    resolvedRequirements: ModelRequirements;
    priceChannel: ModelChannel;
    costDisplay: InlineCostDisplay | null;
    activeTeamBillingLabel: string;
    costRefreshing: boolean;
    currentModelCompatibilityError: string;
    livePreflightError: string;
    modelAllowsEmptyPrompt: boolean;
    allowsEmptyPrompt: boolean;
    isSubmitDisabled: boolean;
    effectiveVideoOperation?: string;
    videoTaskConstraints?: VideoSettingsConstraints;
    audioNodeState?: EffectiveAudioNodeState;
};

export function useCanvasNodeGenerationPreview({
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
}: {
    globalConfig: AiConfig;
    node: CanvasNodeData;
    mode: CanvasGenerationMode;
    prompt: string;
    referenceNodes: CanvasNodeData[];
    referenceConnections: CanvasConnection[];
    assets: Asset[];
    simpleMode: boolean;
    isRunning: boolean;
    connectedImageNodeIds?: ReadonlySet<string> | readonly string[];
}): CanvasNodeGenerationPanelPreview {
    const isAudioVideoTranslation = mode === "audio" && !simpleMode && isAudioNodeVideoTranslationMode(globalConfig, node);
    const effectivePreviewPrompt = isAudioVideoTranslation ? "" : prompt;
    const { inputSummary, preflightError: baseLivePreflightError, providerExternalReferences, referenceVideos, referenceAudios } = useMemo(
        () => resolveCanvasNodeGenerationPreview(node, mode, effectivePreviewPrompt, referenceNodes, referenceConnections, assets),
        [assets, effectivePreviewPrompt, mode, node, referenceConnections, referenceNodes],
    );
    const installations = usePluginStore((state) => state.installations);
    const preferredReferenceMode = useCreationPreferencesStore((state) => state.preferences.videoReferenceMode ?? "all");
    // 订阅全局「视频默认生成声音」，当助手或设置弹窗修改后未单独设置的视频节点立即可见变化。
    useWorkspaceSettingsStore((state) => state.preferences.videoDefaultAudio);
    const requirements = buildCanvasGenerationRequirements(globalConfig, node, mode, inputSummary, preferredReferenceMode, connectedImageNodeIds);
    const config = buildNodeConfig(globalConfig, node, mode, requirements);
    const availableModels = selectableModelsByCapability(config, mode);
    const resolvedRequirements: ModelRequirements = {
        ...requirements,
        options: modelRequestOptions(config, mode),
        videoSeconds: mode === "video" ? config.videoSeconds : undefined,
    };
    const audioNodeState = useMemo(
        () =>
            mode === "audio" && !simpleMode
                ? resolveEffectiveAudioNodeState({
                      config,
                      modelOption: config.model,
                      node,
                      inputSummary,
                      referenceVideos,
                      referenceAudios,
                  })
                : undefined,
        [config, inputSummary, mode, node, referenceAudios, referenceVideos, simpleMode],
    );
    const baseModelCompatibilityError = !simpleMode && availableModels.length && config.model
        ? modelCompatibilityError(config, config.model, { ...requirements, videoSeconds: undefined, imageSize: undefined, options: undefined })
        : "";
    const currentModelCompatibilityError =
        mode === "audio" && audioNodeState?.bundle
            ? audioNodeState.compatibilityError
            : baseModelCompatibilityError;
    const externalAssetCompatibilityError = useMemo(() => {
        if (!providerExternalReferences.length || !config.model) return "";
        const requestConfig = resolveModelRequestConfig(config, config.model);
        const isManagedBeefTV = Boolean(requestConfig.credentialRef) || isBeefTVModelRoute(config.model, config);
        for (const item of providerExternalReferences) {
            const result = evaluateProviderExternalAssetCompatibility(
                item.providerAsset,
                { interfaceType: requestConfig.interfaceType, model: requestConfig.model, isManagedBeefTV },
                installations,
                item.label,
            );
            if (!result.ok) return result.message;
        }
        return "";
    }, [config, installations, providerExternalReferences]);
    const livePreflightError = baseLivePreflightError || externalAssetCompatibilityError;
    const priceChannel = resolveModelChannel(config, audioNodeState?.effectiveModelOption || config.model);
    const effectiveAudioTarget = useMemo(
        () =>
            mode === "audio" && audioNodeState
                ? {
                      modelKey: audioNodeState.effectiveModelOption,
                      kind: audioNodeState.effectiveMediaKind,
                      seconds: audioNodeState.durationSeconds,
                      allowEmptyPrompt: Boolean(audioNodeState.bundle || hasDeclaredAudioMediaCapability(config, config.model)),
                  }
                : undefined,
        [audioNodeState, config, mode],
    );
    const costTarget = useMemo(
        () => canvasNodeCostTarget({
            mode,
            config,
            referenceImages: (requirements.input?.imageCount || 0) + (requirements.input?.characterCount || 0),
            referenceVideos: requirements.input?.videoCount || 0,
            prompt: effectivePreviewPrompt,
            effectiveAudioTarget,
        }),
        [config, effectiveAudioTarget, effectivePreviewPrompt, mode, requirements.input?.characterCount, requirements.input?.imageCount, requirements.input?.videoCount],
    );
    const beefConnection = useOptionalBeefTVConnection()?.connection;
    const catalogConfigRevision = beefConnection?.catalogConfigRevision ?? 0;
    const isOfficialBeefTVChannel = priceChannel.id === "beeftv" || priceChannel.credentialRef === MANAGED_BEEFTV_CREDENTIAL_REF;
    const activeTeamBillingLabel = isOfficialBeefTVChannel && isBeefTVAuthenticated(beefConnection) && beefConnection?.activeTeamId
        ? (beefConnection.activeTeamName || beefConnection.activeTeamId)
        : "";
    const { estimate, previousEstimate } = useGenerationCostEstimateState(costTarget, {
        refreshKey: `${priceChannel.modelProfiles?.length || 0}:${catalogConfigRevision}`,
    });
    const previousImagePrice = mode === "image" ? previousEstimate : null;
    const costRefreshing = Boolean(previousImagePrice?.label);
    const costDisplay = useMemo(() => {
        const display = formatInlineCostEstimate(estimate || previousImagePrice);
        return display && costRefreshing ? { ...display, tooltip: `正在更新，上一笔预估为 ${display.label}` } : display;
    }, [estimate, previousImagePrice, costRefreshing]);
    const visualReferenceCount = (requirements.input?.imageCount || 0) + (requirements.input?.characterCount || 0);
    const modelAllowsEmptyPrompt = mode === "image" && imageModelAllowsEmptyPrompt(config, config.model);
    const audioAllowsEmptyPrompt = mode === "audio" && Boolean(audioNodeState && !audioNodeState.requiresPrompt);
    const allowsEmptyPrompt = (modelAllowsEmptyPrompt && visualReferenceCount > 0) || audioAllowsEmptyPrompt;
    const isSubmitDisabled = !isRunning && ((!prompt.trim() && !allowsEmptyPrompt) || Boolean(currentModelCompatibilityError) || Boolean(livePreflightError));
    // Compute post-routing video operation preference once from the resolved config.model so
    // the mode switcher and settings constraints always agree even after sibling model routing.
    const postRoutingVideoOperationPreference = mode === "video" && requirements.input
        ? canvasVideoOperationPreference(config, node, requirements.input, preferredReferenceMode, undefined, connectedImageNodeIds)
        : undefined;
    const effectiveVideoOperation = mode === "video" && requirements.input
        ? resolveVideoOperation(
              requirements.input,
              postRoutingVideoOperationPreference,
              declaredOrOmniVideoCapability(config, config.model),
              { hasExplicitFrame: hasConnectedExplicitVideoFrame(node.metadata, connectedImageNodeIds) },
          )
        : undefined;
    const videoTaskConstraints = useMemo(
        () =>
            mode === "video"
                ? resolveCanvasVideoSettingsConstraints({
                      config,
                      node,
                      input: requirements.input,
                      preferredOperation: postRoutingVideoOperationPreference,
                      connectedImageNodeIds,
                  })
                : undefined,
        [config, connectedImageNodeIds, mode, node, postRoutingVideoOperationPreference, requirements.input],
    );
    return {
        config,
        requirements,
        availableModels,
        resolvedRequirements,
        priceChannel,
        activeTeamBillingLabel,
        costDisplay,
        costRefreshing,
        currentModelCompatibilityError,
        livePreflightError,
        modelAllowsEmptyPrompt,
        allowsEmptyPrompt,
        isSubmitDisabled,
        effectiveVideoOperation,
        videoTaskConstraints,
        audioNodeState,
    };
}

export function CanvasNodePromptWarnings({
    config,
    currentModelCompatibilityError,
    directCompatibilityMessage = false,
    livePreflightError,
    persistedPreflightError,
    needsRecoverySection,
    theme,
    onOpenGenerationHistory,
    onCreateGenerationReplacement,
}: {
    config: AiConfig;
    currentModelCompatibilityError: string;
    directCompatibilityMessage?: boolean;
    livePreflightError: string;
    persistedPreflightError?: string;
    needsRecoverySection: boolean;
    theme: CanvasTheme;
    onOpenGenerationHistory?: () => void;
    onCreateGenerationReplacement?: () => void;
}) {
    return (
        <>
            {currentModelCompatibilityError ? (
                <p role="status" className="mx-2.5 my-2 whitespace-pre-wrap break-words" style={{ color: "var(--status-warning)" }}>
                    {directCompatibilityMessage
                        ? currentModelCompatibilityError
                        : `当前模型（${configuredModelDisplayName(config, config.model)}）${currentModelCompatibilityError}，请切换兼容模型或调整已连接的参考素材。`}
                </p>
            ) : livePreflightError ? (
                <p role="status" className="mx-2.5 my-2 whitespace-pre-wrap break-words" style={{ color: "var(--status-warning)" }}>
                    {livePreflightError}
                </p>
            ) : null}
            {persistedPreflightError && persistedPreflightError !== livePreflightError ? (
                <p role="alert" className="mx-2.5 my-2 whitespace-pre-wrap break-words" style={{ color: theme.accent.danger }}>
                    未开始生成：{persistedPreflightError}
                </p>
            ) : null}
            {needsRecoverySection && (onOpenGenerationHistory || onCreateGenerationReplacement) ? (
                <section aria-label="生成恢复" className="mx-2.5 my-2">
                    <p style={{ color: theme.node.muted }}>可以取回已有结果，或保留原节点、新建节点继续。</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                        {onOpenGenerationHistory ? <Button className="min-h-10" onClick={onOpenGenerationHistory}>查看生成历史</Button> : null}
                        {onCreateGenerationReplacement ? <Button className="min-h-10" onClick={onCreateGenerationReplacement}>新建节点继续</Button> : null}
                    </div>
                </section>
            ) : null}
        </>
    );
}

export function CanvasNodePromptFooterControls({
    expanded,
    simpleMode,
    mode,
    node,
    globalConfig,
    preview,
    presetControl,
    activeReferenceCount,
    canAutoMention,
    autoLinkEnabled,
    autoLinkLabel,
    pickConnectActive,
    isRunning,
    controlsSupported,
    middleFrameSupported,
    endFrameSupported,
    theme,
    onAutoMention,
    onAutoLinkEnabledChange,
    onTogglePickConnect,
    onConfigChange,
    onImageSettingsOpenChange,
    onSubmit,
}: {
    expanded: boolean;
    simpleMode: boolean;
    mode: CanvasGenerationMode;
    node: CanvasNodeData;
    globalConfig: AiConfig;
    preview: CanvasNodeGenerationPanelPreview;
    presetControl: ReactNode;
    activeReferenceCount: number;
    canAutoMention: boolean;
    autoLinkEnabled: boolean;
    autoLinkLabel: string;
    pickConnectActive: boolean;
    isRunning: boolean;
    controlsSupported: boolean;
    middleFrameSupported: boolean;
    endFrameSupported: boolean;
    theme: CanvasTheme;
    onAutoMention: () => void;
    onAutoLinkEnabledChange: (enabled: boolean) => void;
    onTogglePickConnect: () => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onImageSettingsOpenChange?: (open: boolean) => void;
    onSubmit: () => void;
}) {
    const rememberImageSettings = useCreationPreferencesStore((state) => state.rememberImageSettings);
    const rememberVideoAudioPreference = useCreationPreferencesStore((state) => state.rememberVideoAudioPreference);
    const { config, requirements, availableModels, resolvedRequirements, costDisplay, isSubmitDisabled, audioNodeState } = preview;
    const monochromeAccent = theme.node.activeStroke;
    const actionLabel = isRunning ? "生成中" : audioNodeState?.submitLabel || "生成";
    const effectiveAudioConfig = useMemo(
        () =>
            mode === "audio" && audioNodeState?.effectiveModelOption && audioNodeState.effectiveModelOption !== config.model
                ? { ...config, model: audioNodeState.effectiveModelOption, audioModel: audioNodeState.effectiveModelOption }
                : config,
        [audioNodeState?.effectiveModelOption, config, mode],
    );

    const submitControl = (() => {
        const button = (
            <Button
                type="text"
                className="canvas-node-composer-submit canvas-node-composer-submit-canvas"
                disabled={isRunning || isSubmitDisabled}
                style={
                    {
                        color: isSubmitDisabled ? theme.node.faint : theme.node.text,
                        "--canvas-composer-submit-action": isSubmitDisabled ? theme.toolbar.itemHover : monochromeAccent,
                        "--canvas-composer-submit-action-fg": isSubmitDisabled ? theme.node.faint : theme.canvas.background,
                    } as CSSProperties
                }
                onClick={onSubmit}
                aria-label={actionLabel}
                title={actionLabel}
            >
                <span className="canvas-node-composer-submit-action" aria-hidden>
                    {isRunning ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" /> : <ArrowUp className="size-3.5" strokeWidth={2.4} />}
                </span>
            </Button>
        );
        return (
            <div
                aria-busy={preview.costRefreshing || undefined}
                className={costDisplay ? "inline-flex h-8 shrink-0 items-center rounded-full pl-2.5" : "inline-flex h-8 shrink-0 items-center"}
                style={costDisplay ? { background: "var(--canvas-composer-control-surface)" } : undefined}
            >
                {costDisplay ? (
                    <GenerationCostLabel
                        display={costDisplay}
                        className={`canvas-node-composer-submit-cost pr-1 font-medium${mode === "image" ? " canvas-image-submit-cost" : ""}`}
                        style={{ color: isSubmitDisabled ? theme.node.muted : theme.node.text }}
                    />
                ) : null}
                {preview.activeTeamBillingLabel ? (
                    <span
                        className="mr-1 rounded-full px-1.5 py-0.5 text-xs font-medium leading-tight"
                        style={{
                            background: theme.toolbar.itemHover,
                            color: theme.node.muted,
                        }}
                        title={`当前工作于「${preview.activeTeamBillingLabel}」，本次官方生成将从团队共享余额池扣费`}
                    >
                        团队池
                    </span>
                ) : null}
                {button}
            </div>
        );
    })();

    const videoCapabilities = mode === "video" ? modelCapabilityConfigFor(config, config.model).video : undefined;
    const videoAudioSupported = Boolean(mode === "video" && videoCapabilities?.generateAudio.supported);
    const videoAudioEnabled = config.videoGenerateAudio === "true";
    const videoEditOperations = (
        [
            { value: "extend", label: "视频续写" },
            { value: "inpaint", label: "视频局部修改" },
            { value: "replace_element", label: "元素替换" },
            { value: "style_transfer", label: "风格迁移" },
        ] as const
    ).filter((item) => videoCapabilities?.operations.includes(item.value));
    const hasVideoReferenceMedia = Boolean(
        (requirements.input?.imageCount || 0) +
            (requirements.input?.characterCount || 0) +
            (requirements.input?.videoCount || 0) +
            (requirements.input?.audioCount || 0),
    );

    const settingsControl = simpleMode ? null : mode === "text" ? (
        <Tooltip title="文本生成份数（默认 1，可在生成配置中调整）">
            <InputNumber
                size="small"
                variant="borderless"
                min={1}
                max={15}
                value={Math.max(1, Math.min(15, Math.floor(Math.abs(Number(node.metadata?.textCount) || 1))))}
                onChange={(value) => onConfigChange(node.id, { textCount: Math.max(1, Math.min(15, Math.floor(Math.abs(Number(value)) || 1))) })}
                aria-label="文本生成份数"
                className="!w-14 !h-7 [&_.ant-input-number-input]:!text-[length:var(--canvas-composer-ui-fs)] [&_.ant-input-number-input]:!leading-[var(--canvas-composer-ui-lh)]"
            />
        </Tooltip>
    ) : mode === "image" ? (
        <CanvasImageSettingsPopover
            config={config}
            buttonClassName="canvas-node-composer-settings-trigger [&>span]:min-w-0 [&_.lucide]:!size-3"
            onConfigChange={(key, value) => {
                rememberImageSettings(imagePreferencePatch(key, value));
                onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value });
            }}
            onImageControlsChange={(imageControls) => onConfigChange(node.id, { imageControls })}
            onMissingConfig={() => navigateToSettings({ continueCreation: true })}
            onOpenChange={expanded ? undefined : onImageSettingsOpenChange}
        />
    ) : mode === "video" ? (
        <CanvasVideoSettingsPopover
            config={config}
            hasReferenceMedia={hasVideoReferenceMedia}
            taskConstraints={preview.videoTaskConstraints}
            buttonClassName="canvas-node-composer-settings-trigger [&>span]:min-w-0 [&_.lucide]:!size-3"
            onConfigChange={(key, value) => {
                if (key === "videoGenerateAudio" && config.model) {
                    rememberVideoAudioPreference(config.model, value);
                }
                onConfigChange(node.id, videoConfigPatch(key, value));
            }}
        >
            {controlsSupported ? (
                <CanvasH3Controls
                    controls={videoCapabilities?.controls}
                    durationConfig={videoCapabilities?.duration}
                    value={node.metadata?.videoH3Options}
                    onChange={(videoH3Options) => onConfigChange(node.id, { videoH3Options })}
                    duration={config.videoSeconds}
                    onDurationChange={(seconds) => onConfigChange(node.id, { seconds })}
                />
            ) : null}
            {(requirements.input?.videoCount || 0) > 0 && videoEditOperations.length > 0 ? (
                <div className="space-y-1.5 border-t pt-2.5" style={{ borderColor: theme.toolbar.border }}>
                    <div style={{ color: theme.node.muted }}>参考视频模式</div>
                    <div className="grid grid-cols-3 gap-1.5">
                        {([{ value: undefined, label: "参考生成" }, ...videoEditOperations] as const).map((item) => {
                            const active = (node.metadata?.videoEditOperation || undefined) === item.value;
                            return (
                                <button
                                    key={item.label}
                                    type="button"
                                    className="h-8 cursor-pointer rounded-md px-1.5 transition-colors"
                                    style={{ background: active ? theme.toolbar.activeBg : theme.toolbar.itemHover, color: theme.node.text }}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={() => onConfigChange(node.id, { videoEditOperation: item.value, size: item.value ? "adaptive" : node.metadata?.size })}
                                >
                                    {item.label}
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : null}
            <CanvasH3UnsupportedFrames
                metadata={node.metadata}
                middleFrameSupported={middleFrameSupported}
                endFrameSupported={endFrameSupported}
                onChange={(patch) => onConfigChange(node.id, patch)}
            />
        </CanvasVideoSettingsPopover>
    ) : mode === "audio" ? (
        <CanvasAudioSettingsPopover
            config={effectiveAudioConfig}
            hasReferenceAudio={Boolean(
                (requirements.input?.audioCount || 0) > 0 ||
                    (requirements.input?.characterVoiceAudioCount || 0) > 0,
            )}
            buttonClassName="canvas-node-composer-settings-trigger [&>span]:min-w-0 [&_.lucide]:!size-3"
            onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))}
        />
    ) : null;

    const actions = (
        <div className="canvas-node-composer-actions ml-auto flex min-w-0 items-center gap-1">
            {presetControl}
            <ReferenceToolsPopover
                canAutoMention={canAutoMention}
                autoLinkEnabled={autoLinkEnabled}
                onAutoMention={onAutoMention}
                onAutoLinkEnabledChange={onAutoLinkEnabledChange}
                pickConnectActive={pickConnectActive}
                onTogglePickConnect={onTogglePickConnect}
                accent={monochromeAccent}
                compact={simpleMode || !expanded}
                label={autoLinkLabel}
            />
            {!simpleMode && (mode === "image" || mode === "video") ? (
                <CanvasCameraControlPopover
                    cameraControl={node.metadata?.cameraControl}
                    onCameraControlChange={(cameraControl) => onConfigChange(node.id, { cameraControl })}
                    theme={theme}
                    compact={!expanded}
                    label={mode === "video" ? "运镜" : undefined}
                />
            ) : null}
            {!simpleMode && videoAudioSupported ? (
                <Tooltip
                    title={videoAudioEnabled ? "当前生成有声视频（点击切换为静音）" : "当前生成静音视频（点击开启生成声音）"}
                    delay={150}
                >
                    <button
                        type="button"
                        className={`canvas-node-composer-audio-toggle inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[length:var(--canvas-composer-ui-fs,var(--fs-tiny))] font-normal transition-colors${videoAudioEnabled ? " is-active" : ""}`}
                        style={{
                            "--canvas-audio-active-bg": theme.toolbar.activeBg,
                            color: videoAudioEnabled ? theme.toolbar.activeText : theme.node.muted,
                        } as CSSProperties}
                        aria-pressed={videoAudioEnabled}
                        aria-label={videoAudioEnabled ? "生成声音：已开启，点击关闭" : "生成声音：已关闭，点击开启"}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={() => {
                            const next = videoAudioEnabled ? "false" : "true";
                            if (config.model) rememberVideoAudioPreference(config.model, next);
                            onConfigChange(node.id, { generateAudio: next });
                        }}
                    >
                        {videoAudioEnabled ? <Volume2 className="size-3.5 shrink-0" aria-hidden="true" /> : <VolumeX className="size-3.5 shrink-0" aria-hidden="true" />}
                        <span>{videoAudioEnabled ? "有声" : "静音"}</span>
                    </button>
                </Tooltip>
            ) : null}
            {settingsControl}
            {submitControl}
        </div>
    );

    if (simpleMode) {
        return (
            <div className="canvas-node-composer-footer">
                <span className="min-w-0 truncate px-2" style={{ color: theme.node.muted }}>
                    {activeReferenceCount ? `已连接 ${activeReferenceCount} 个素材` : "将使用默认模型与参数"}
                </span>
                {actions}
            </div>
        );
    }

    return (
        <div className="canvas-node-composer-footer">
            <div className="canvas-node-composer-model">
                {availableModels.length ? (
                    <ModelPicker
                        className="!h-7 !min-w-0 !font-normal [&_img]:!size-3 [&_.lucide]:!size-3"
                        config={config}
                        value={config.model}
                        onChange={(model) => {
                            if (mode === "video") {
                                if (model !== config.model) onConfigChange(node.id, videoModelSelectionPatch(globalConfig, model, config.size, node.metadata));
                                return;
                            }
                            const patch =
                                mode === "image"
                                    ? imageModelSelectionPatch(config, model)
                                    : mode === "audio" && model !== config.model
                                      ? {
                                            model,
                                            audioMode: undefined,
                                            ...(Object.fromEntries(AUDIO_GENERATION_PARAM_KEYS.map((key) => [key, undefined])) as Partial<CanvasNodeMetadata>),
                                            videoTranslationTargetLanguage: undefined,
                                            videoTranslationDialogueEnhancement: undefined,
                                            videoTranslationAuxMode: undefined,
                                            videoTranslationGlossaries: undefined,
                                            videoTranslationSubtitleText: undefined,
                                        }
                                      : { model };
                            if (mode === "image") {
                                const nextConfig = buildNodeConfig(globalConfig, { ...node, metadata: { ...node.metadata, ...patch } }, mode, { ...requirements, options: undefined });
                                rememberImageSettings({ model: nextConfig.model, ratio: nextConfig.size, quality: nextConfig.quality, count: nextConfig.count, transparentBackground: nextConfig.transparentBackground });
                            }
                            onConfigChange(node.id, patch);
                        }}
                        capability={mode}
                        requirements={resolvedRequirements}
                        onMissingConfig={() => navigateToSettings({ section: "channels", continueCreation: true })}
                        variant="canvas"
                        showConfiguredModelName
                        showVideoPriceDetails={false}
                    />
                ) : (
                    <button
                        type="button"
                        className="canvas-composer-model-picker flex !h-7 min-w-0 items-center px-2 text-left !font-normal"
                        aria-label="暂无模型可用，连接内置算力"
                        title="暂无模型可用，连接内置算力"
                        onClick={() => navigateToSettings({ section: "channels", continueCreation: true })}
                    >
                        <span className="truncate">暂无模型可用，连接内置算力</span>
                    </button>
                )}
            </div>
            {actions}
        </div>
    );
}

function imagePreferencePatch(key: keyof AiConfig, value: string) {
    if (key === "size") return { ratio: value };
    if (key === "quality") return { quality: value };
    if (key === "count") return { count: String(Number(value) || 1) };
    if (key === "transparentBackground") return { transparentBackground: value };
    return {};
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "count") return { count: Number(value) };
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoDraft") return { draft: value };
    if (key === "videoReturnLastFrame") return { returnLastFrame: value };
    if (key === "videoWebSearch") return { videoWebSearch: value };
    if (key === "videoScenePreset") return { videoScenePreset: value };
    if (key === "videoArkPrivateAssetUpload") return { arkPrivateAssetUpload: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioEmotion") return { audioEmotion: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSampleRate") return { audioSampleRate: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    if (key === "audioPitch") return { audioPitch: value };
    if (key === "audioVolume") return { audioVolume: value };
    if (key === "audioRefText") return { audioRefText: value };
    if (key === "audioLanguage") return { audioLanguage: value };
    return { audioInstructions: value };
}
