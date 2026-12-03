import { Button, Popover, Select, Tooltip } from "antd";
import { ArrowUp, Check, Eye, ImagePlus, Minimize2, Paperclip, ShieldCheck, SlidersHorizontal, Sparkles, Square, X, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { CanvasResourceMentionTextarea } from "@/components/canvas/canvas-resource-mention-textarea";
import { CANVAS_OUTLINE_NODE_DND_TYPE, parseCanvasNodeDragPayload } from "@/lib/canvas/canvas-node-dnd";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { ProviderExternalAssetSnapshot } from "@/lib/provider-external-assets";
import type { AssistantContextUsage, AssistantPermissionMode, AssistantProductionMandate, AssistantSkillSelection, AssistantThinkingLevel, CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import type { Skill } from "@/services/api/skills";
import { formatMandateCny } from "./canvas-assistant-approval-card";
import { CanvasAssistantModelPicker } from "./canvas-assistant-model-picker";
import { CanvasAssistantSlashMenu, useAssistantSlashSkill } from "./canvas-assistant-slash-menu";
import "./canvas-assistant-composer.css";

const LINE_HEIGHT = 21;
const MIN_LINES = 2;
const MAX_LINES = 7;
const MIN_CUSTOM_BUDGET_CNY = 1;
const MAX_CUSTOM_BUDGET_CNY = 10_000;

const MANDATE_PRESET_OPTIONS = [
    { value: 20, label: "¥20", desc: "几镜首帧试拍" },
    { value: 50, label: "¥50", desc: "短片首帧与视频" },
    { value: 100, label: "¥100", desc: "完整多镜制作" },
    { value: 200, label: "¥200", desc: "长镜头批量制作" },
] as const;

const THINKING_SHORT_LABEL: Record<AssistantThinkingLevel, string> = {
    off: "关闭",
    minimal: "极简",
    low: "轻量",
    medium: "标准",
    high: "深度",
};

const PERMISSION_SHORT_LABEL: Record<AssistantPermissionMode, string> = {
    "read-only": "只读",
    canvas: "画布",
    "full-access": "全部",
};

const PASSIVE_TOOLTIP_STYLES = {
    root: { pointerEvents: "none" as const },
    container: { pointerEvents: "none" as const },
};

function formatUsageCount(count: number): string {
    if (!Number.isFinite(count) || count <= 0) return "0";
    if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
    return String(Math.round(count));
}

function formatContextTooltip(usage: AssistantContextUsage): string {
    const parts: string[] = [];
    if (usage.contextWindow > 0) {
        parts.push(`当前上下文约 ${formatUsageCount(usage.estimatedTokens)} / ${formatUsageCount(usage.contextWindow)}`);
    } else {
        parts.push(`当前上下文约 ${formatUsageCount(usage.estimatedTokens)}`);
    }
    if (usage.cacheRead > 0) {
        parts.push(`本会话已复用缓存 ${formatUsageCount(usage.cacheRead)}`);
    }
    return parts.join(" · ");
}

function ContextRing({ percent }: { percent: number }) {
    const clamped = Math.max(0, Math.min(100, percent));
    const r = 4.5;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - clamped / 100);
    return (
        <svg className="canvas-assistant-context-ring" viewBox="0 0 12 12" aria-hidden="true">
            <circle cx="6" cy="6" r={r} fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.5" />
            <circle
                cx="6"
                cy="6"
                r={r}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={offset}
                transform="rotate(-90 6 6)"
            />
        </svg>
    );
}

type Props = {
    value: string;
    onChange: (value: string) => void;
    onSend: () => void;
    onStop: () => void;
    streaming: boolean;
    disabled: boolean;
    disabledReason?: string;
    references: CanvasResourceReference[];
    persistedExternalReferences?: Record<string, ProviderExternalAssetSnapshot>;
    onSelectExternalReference?: (reference: CanvasResourceReference) => void;
    selectedCount: number;
    selectionAttached: boolean;
    onDetachSelection: () => void;
    modelBusy?: boolean;
    canSupplement?: boolean;
    supplementBusy?: boolean;
    hasAttachments?: boolean;
    inputBusy?: boolean;
    sendBlocked?: boolean;
    onFiles?: (files: File[]) => void;
    onOpenSkills?: () => void;
    onOpenReferences?: () => void;
    skillsActive?: boolean;
    referencesActive?: boolean;
    inputContent?: React.ReactNode;
    permissionMode?: AssistantPermissionMode;
    permissionLocked?: boolean;
    onPermissionChange?: (mode: AssistantPermissionMode) => void;
    thinkingLevel?: AssistantThinkingLevel;
    onThinkingLevelChange?: (level: AssistantThinkingLevel) => void;
    activeMandate?: AssistantProductionMandate | null;
    pendingMandateDraft?: CreateAssistantMandateInput | null;
    mandateBusy?: boolean;
    onCreateMandate?: (input: CreateAssistantMandateInput) => void;
    onSetPendingMandate?: (input: CreateAssistantMandateInput | null) => void;
    onRevokeMandate?: () => void;
    contextUsage?: AssistantContextUsage | null;
    canCompact?: boolean;
    compacting?: boolean;
    compactNotice?: string | null;
    onCompact?: () => void;
    availableSkills?: Skill[];
    selectedSkills?: AssistantSkillSelection[];
    skillsLoading?: boolean;
    skillsError?: string;
    onSelectSlashSkill?: (skill: Skill) => void;
    onRequestSkills?: () => void;
    onInstallSkill?: () => void;
    onDropNodes?: (nodeIds: string[]) => void;
    nodeDropActive?: boolean;
    externalCaretRequest?: { offset: number; key: number } | null;
};

export function CanvasAssistantComposer({
    value,
    onChange,
    onSend,
    onStop,
    streaming,
    disabled,
    disabledReason,
    references,
    persistedExternalReferences,
    onSelectExternalReference,
    selectedCount,
    selectionAttached,
    onDetachSelection,
    modelBusy,
    canSupplement,
    supplementBusy,
    hasAttachments,
    inputBusy,
    sendBlocked,
    onFiles,
    onOpenSkills,
    onOpenReferences,
    skillsActive,
    referencesActive,
    inputContent,
    permissionMode = "canvas",
    permissionLocked,
    onPermissionChange,
    thinkingLevel = "low",
    onThinkingLevelChange,
    activeMandate = null,
    pendingMandateDraft = null,
    mandateBusy = false,
    onCreateMandate,
    onSetPendingMandate,
    onRevokeMandate,
    contextUsage,
    canCompact,
    compacting,
    compactNotice,
    onCompact,
    availableSkills = [],
    selectedSkills = [],
    skillsLoading = false,
    skillsError = "",
    onSelectSlashSkill,
    onRequestSkills,
    onInstallSkill,
    onDropNodes,
    nodeDropActive = false,
    externalCaretRequest = null,
}: Props) {
    const [contentHeight, setContentHeight] = useState(LINE_HEIGHT);
    const [execMenuOpen, setExecMenuOpen] = useState(false);
    const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
    const [budgetSectionOpen, setBudgetSectionOpen] = useState(false);
    const [customBudgetText, setCustomBudgetText] = useState("");
    const [customBudgetError, setCustomBudgetError] = useState("");
    const [mandateAllowUnquoted, setMandateAllowUnquoted] = useState(false);
    const [selectionRange, setSelectionRange] = useState({ start: 0, end: 0 });
    const caretSeqRef = useRef(0);
    const [caretRequest, setCaretRequest] = useState<{ offset: number; key: number } | null>(null);
    const [htmlNodeDragOver, setHtmlNodeDragOver] = useState(false);
    const inputHostRef = useRef<HTMLDivElement>(null);
    const fileInput = useRef<HTMLInputElement>(null);

    const requestCaretOffset = (offset: number) => {
        setSelectionRange({ start: offset, end: offset });
        setCaretRequest({ offset, key: ++caretSeqRef.current });
    };

    useEffect(() => {
        if (!externalCaretRequest) return;
        requestCaretOffset(externalCaretRequest.offset);
    }, [externalCaretRequest]);

    const effectiveSelectionStart = Math.min(selectionRange.start, value.length);
    const effectiveSelectionEnd = Math.min(selectionRange.end, value.length);
    const slash = useAssistantSlashSkill({
        value,
        selectionStart: effectiveSelectionStart,
        selectionEnd: effectiveSelectionEnd,
        disabled: disabled || streaming,
        availableSkills,
        skillsLoading,
        skillsError,
        onChange,
        onSelectSkill: onSelectSlashSkill,
        onRequestSkills,
        onCaretMove: requestCaretOffset,
    });
    const isNodeDropHighlighted = !disabled && (nodeDropActive || htmlNodeDragOver);
    const height = Math.min(MAX_LINES * LINE_HEIGHT, Math.max(MIN_LINES * LINE_HEIGHT, contentHeight));
    const canSend = !disabled && !compacting && (!streaming || canSupplement) && !supplementBusy && !inputBusy && !sendBlocked && (Boolean(value.trim()) || Boolean(hasAttachments));
    const showContext = Boolean(contextUsage && (contextUsage.estimatedTokens > 0 || canCompact));
    const contextLabel = contextUsage
        ? (typeof contextUsage.percent === "number" ? `上下文 ${contextUsage.percent}%` : `上下文 ${formatUsageCount(contextUsage.estimatedTokens)}`)
        : "";
    const thinkingOptions = [
        { value: "off" as const, label: "关闭思考", title: "直接回答，不展开思考过程" },
        ...(thinkingLevel === "minimal" ? [{ value: "minimal" as const, label: "极简思考", title: "仅做简短思考" }] : []),
        { value: "low" as const, label: "轻量思考", title: "默认强度，兼顾速度与规划质量" },
        { value: "medium" as const, label: "标准思考", title: "适合分镜拆解和多步修改" },
        { value: "high" as const, label: "深度思考", title: "适合复杂整片策划与排查" },
    ];
    const mandateActive = Boolean(activeMandate && activeMandate.status === "active");
    const isReadOnlyMode = permissionMode === "read-only";
    const hasPendingMandate = Boolean(!mandateActive && pendingMandateDraft && pendingMandateDraft.maxAmountCny > 0);
    const hasAutoBudget = !isReadOnlyMode && (mandateActive || hasPendingMandate);
    const canConfigureBudget = Boolean(onCreateMandate || onSetPendingMandate);
    const canSwitchFromReadOnly = !permissionLocked && Boolean(onPermissionChange);
    const showExecModeControl = Boolean(onPermissionChange || canConfigureBudget);
    const showSettingsControl = Boolean(onThinkingLevelChange || onPermissionChange);
    const settingsModified = thinkingLevel !== "low" || permissionMode === "full-access";

    const execModeLabel = isReadOnlyMode
        ? "仅查看"
        : mandateActive && activeMandate
            ? `自动 · 余 ${formatMandateCny(activeMandate.remainingCny)}`
            : hasPendingMandate && pendingMandateDraft
                ? `自动 · ${formatMandateCny(pendingMandateDraft.maxAmountCny)}`
                : "生成前询问";

    const execModeTooltip = isReadOnlyMode
        ? "当前为仅查看分析模式，点击切换执行方式"
        : hasAutoBudget
            ? "已启用本片制作预算包：额度内连续出片，超额自动暂停询问"
            : "当前为生成前询问模式：点击可开启预算包免打断或切为仅查看";

    const execMutationDisabled = disabled || mandateBusy || Boolean(permissionLocked);

    const clearBudgetAuthorizations = () => {
        if (mandateActive) onRevokeMandate?.();
        if (pendingMandateDraft) onSetPendingMandate?.(null);
    };

    const applyBudgetAmount = (amountCny: number) => {
        if (execMutationDisabled) return;
        if (isReadOnlyMode) {
            if (!canSwitchFromReadOnly) return;
            onPermissionChange?.("canvas");
        }
        const payload: CreateAssistantMandateInput = {
            maxAmountCny: amountCny,
            maxUnquotedCount: mandateAllowUnquoted ? 4 : 0,
        };
        if (onCreateMandate) {
            onCreateMandate(payload);
        } else if (onSetPendingMandate) {
            onSetPendingMandate(payload);
        }
        setCustomBudgetError("");
        setExecMenuOpen(false);
    };

    const applyCustomBudget = () => {
        if (execMutationDisabled) return;
        const parsed = Number(customBudgetText.trim());
        if (!Number.isFinite(parsed) || parsed < MIN_CUSTOM_BUDGET_CNY || parsed > MAX_CUSTOM_BUDGET_CNY) {
            setCustomBudgetError(`请输入 ${MIN_CUSTOM_BUDGET_CNY}–${MAX_CUSTOM_BUDGET_CNY} 之间的金额`);
            return;
        }
        const rounded = Math.round(parsed * 100) / 100;
        setCustomBudgetText("");
        applyBudgetAmount(rounded);
    };

    const selectAskBeforeSpend = () => {
        if (execMutationDisabled) return;
        if (isReadOnlyMode) {
            if (!canSwitchFromReadOnly) return;
            onPermissionChange?.("canvas");
        }
        clearBudgetAuthorizations();
        setBudgetSectionOpen(false);
        setCustomBudgetError("");
        setExecMenuOpen(false);
    };

    const handlePermissionSelect = (nextMode: AssistantPermissionMode) => {
        if (execMutationDisabled || !onPermissionChange) return;
        if (nextMode === "read-only") {
            clearBudgetAuthorizations();
        }
        onPermissionChange(nextMode);
    };

    const selectReadOnlyMode = () => {
        if (execMutationDisabled || !onPermissionChange) return;
        clearBudgetAuthorizations();
        onPermissionChange("read-only");
        setBudgetSectionOpen(false);
        setCustomBudgetError("");
        setExecMenuOpen(false);
    };

    return (
        <div className="canvas-assistant-composer-wrap">
            <footer
                className="canvas-assistant-composer"
                data-assistant-node-dropzone={!disabled && onDropNodes ? "true" : undefined}
                data-node-drop-active={isNodeDropHighlighted ? "true" : undefined}
                onDragOver={event => {
                    if (disabled) return;
                    const types = event.dataTransfer.types;
                    if (onDropNodes && types.includes(CANVAS_OUTLINE_NODE_DND_TYPE)) {
                        event.preventDefault();
                        event.stopPropagation();
                        event.dataTransfer.dropEffect = "copy";
                        if (!htmlNodeDragOver) setHtmlNodeDragOver(true);
                        return;
                    }
                    if (onFiles && types.includes("Files")) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                }}
                onDragLeave={event => {
                    if (htmlNodeDragOver && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setHtmlNodeDragOver(false);
                    }
                }}
                onDrop={event => {
                    setHtmlNodeDragOver(false);
                    if (disabled) return;
                    const rawNodePayload = event.dataTransfer.getData(CANVAS_OUTLINE_NODE_DND_TYPE);
                    if (onDropNodes && rawNodePayload) {
                        event.preventDefault();
                        event.stopPropagation();
                        const ids = parseCanvasNodeDragPayload(rawNodePayload);
                        if (ids.length) onDropNodes(ids);
                        return;
                    }
                    if (onFiles && event.dataTransfer.files.length) {
                        event.preventDefault();
                        event.stopPropagation();
                        onFiles([...event.dataTransfer.files]);
                    }
                }}
                onPasteCapture={event => { const files = [...event.clipboardData.files]; if (onFiles && !disabled && files.length) { event.preventDefault(); event.stopPropagation(); onFiles(files); const text = event.clipboardData.getData("text/plain"); if (text) onChange(value + text); } }}
            >
                <input ref={fileInput} type="file" multiple hidden aria-label="添加文件或素材" onChange={event => { onFiles?.([...event.target.files || []]); event.target.value = ""; }} />
                {isNodeDropHighlighted ? (
                    <div className="canvas-assistant-drop-banner" role="status">松开即可将画布节点引用到对话</div>
                ) : null}
                {!streaming && selectionAttached && selectedCount > 0 ? (
                    <div className="canvas-assistant-chips">
                        <span className="canvas-assistant-chip">
                            已选 {selectedCount} 个节点
                            <button type="button" aria-label="这条消息不带已选节点" onClick={onDetachSelection}>
                                <X className="size-3" />
                            </button>
                        </span>
                    </div>
                ) : null}

                {inputContent}

                <div ref={inputHostRef} className="canvas-assistant-input" style={{ height: height + 10 }}>
                    <CanvasResourceMentionTextarea
                        value={value}
                        references={references}
                        onChange={onChange}
                        onSelectionRangeChange={setSelectionRange}
                        caretRequest={caretRequest}
                        onBeforeKeyDown={slash.handleBeforeKeyDown}
                        onBlur={() => slash.dismiss()}
                        onFocus={() => {
                            if (execMenuOpen) setExecMenuOpen(false);
                            if (settingsMenuOpen) setSettingsMenuOpen(false);
                        }}
                        onSubmit={() => { if (canSend) onSend(); }}
                        includeAssetLibrary
                        includeExternalAssets
                        persistedExternalReferences={persistedExternalReferences}
                        onSelectExternalReference={onSelectExternalReference}
                        containerClassName="h-full min-h-0"
                        className="thin-scrollbar h-full w-full resize-none overflow-y-auto border-none bg-transparent px-1.5 py-1 text-[var(--fs-caption)] leading-[21px] !shadow-none !outline-none !ring-0 focus:!shadow-none focus:!outline-none focus:!ring-0 placeholder:text-[var(--muted-foreground)]"
                        onContentSizeChange={setContentHeight}
                        disabled={disabled}
                        placeholder={streaming ? "补充这次创作的要求…" : "描述你的想法，输入 @ 引用素材，/ 选择技能"}
                        aria-label="给助手的消息"
                    />
                    <CanvasAssistantSlashMenu
                        open={slash.open}
                        anchor={inputHostRef.current?.querySelector<HTMLElement>('[role="textbox"], textarea') || inputHostRef.current}
                        cursorOffset={effectiveSelectionEnd}
                        query={slash.query}
                        skills={slash.skills}
                        selectedSkills={selectedSkills}
                        loading={skillsLoading}
                        error={skillsError}
                        activeIndex={slash.activeIndex}
                        onActiveIndexChange={slash.setActiveIndex}
                        onSelect={slash.selectSkill}
                        onClose={slash.dismiss}
                        onInstall={onInstallSkill}
                        onRetry={onRequestSkills}
                    />
                </div>

                {disabled && disabledReason ? <span className="canvas-assistant-meta">{disabledReason}</span> : null}
                {compactNotice ? <span className="canvas-assistant-meta" role="status">{compactNotice}</span> : null}

                <div className="canvas-assistant-composer-bar">
                    <div className="canvas-assistant-composer-tools">
                        {onFiles ? (
                            <Tooltip title="添加文件或素材">
                                <button
                                    type="button"
                                    className="canvas-assistant-icon-btn"
                                    aria-label="添加文件或素材"
                                    disabled={disabled || inputBusy}
                                    onClick={() => fileInput.current?.click()}
                                >
                                    <Paperclip size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        ) : null}
                        {onOpenReferences ? (
                            <Tooltip title="引用画布素材">
                                <button
                                    type="button"
                                    className="canvas-assistant-icon-btn"
                                    aria-label="画布素材"
                                    aria-expanded={Boolean(referencesActive)}
                                    data-active={referencesActive ? "true" : undefined}
                                    disabled={disabled}
                                    onClick={onOpenReferences}
                                >
                                    <ImagePlus size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        ) : null}
                        {onOpenSkills ? (
                            <Tooltip title="选择技能">
                                <button
                                    type="button"
                                    className="canvas-assistant-icon-btn"
                                    aria-label="选择技能"
                                    aria-expanded={Boolean(skillsActive)}
                                    data-active={skillsActive ? "true" : undefined}
                                    disabled={disabled}
                                    onClick={onOpenSkills}
                                >
                                    <Sparkles size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        ) : null}

                        {showContext || (canCompact && onCompact) ? (
                            <div className="canvas-assistant-context">
                                {showContext && contextUsage ? (
                                    <Tooltip title={formatContextTooltip(contextUsage)}>
                                        <span className="inline-flex items-center gap-1.5">
                                            <ContextRing percent={contextUsage.percent ?? 0} />
                                            <span className={`canvas-assistant-context-usage${(contextUsage.percent ?? 0) >= 80 ? " canvas-assistant-context-usage-high" : ""}`}>
                                                {contextLabel}
                                            </span>
                                        </span>
                                    </Tooltip>
                                ) : null}
                                {canCompact && onCompact ? (
                                    <Tooltip title="压缩较早对话上下文，释放更多空间">
                                        <button
                                            type="button"
                                            className="canvas-assistant-compact-btn"
                                            aria-label="压缩上下文"
                                            disabled={disabled || streaming || permissionLocked || compacting}
                                            onClick={onCompact}
                                        >
                                            <Minimize2 size={12} aria-hidden="true" />
                                        </button>
                                    </Tooltip>
                                ) : null}
                            </div>
                        ) : null}
                    </div>

                    <div className="canvas-assistant-composer-actions">
                        {streaming ? (
                            <>
                                <Button size="small" disabled={!canSend} loading={supplementBusy} onClick={onSend}>补充</Button>
                                <Tooltip title="停止当前处理">
                                    <Button size="small" shape="circle" aria-label="停止" icon={<Square className="size-3" />} onClick={onStop} />
                                </Tooltip>
                            </>
                        ) : (
                            <Tooltip title="Enter 发送 · Shift + Enter 换行" placement="topRight">
                                <Button
                                    className="canvas-assistant-send"
                                    shape="circle"
                                    type="primary"
                                    aria-label="发送"
                                    disabled={!canSend}
                                    icon={<ArrowUp className="size-4" />}
                                    onClick={onSend}
                                />
                            </Tooltip>
                        )}
                    </div>
                </div>
            </footer>

            {/* 外置单行控制轨：模型 · 执行模式（3 档 + 预算包） · 运行设置，零换行、不挤占输入盒 */}
            <div className="canvas-assistant-control-rail" aria-label="助手运行设置">
                <CanvasAssistantModelPicker busy={disabled || streaming || Boolean(modelBusy)} />

                {showExecModeControl ? (
                    <Popover
                        open={execMenuOpen && !disabled}
                        onOpenChange={(next) => {
                            const willOpen = next && !disabled;
                            setExecMenuOpen(willOpen);
                            if (willOpen) {
                                setBudgetSectionOpen(hasAutoBudget);
                                setMandateAllowUnquoted(Boolean((activeMandate?.maxUnquotedCount ?? pendingMandateDraft?.maxUnquotedCount ?? 0) > 0));
                                setCustomBudgetError("");
                                setSettingsMenuOpen(false);
                            }
                        }}
                        trigger="click"
                        placement="topRight"
                        content={
                            <div
                                className="canvas-assistant-autoconfirm-menu"
                                role="group"
                                aria-label="执行模式"
                                data-canvas-keyboard-scope
                                onKeyDown={(event) => event.stopPropagation()}
                            >
                                <div className="canvas-assistant-autoconfirm-menu-head">
                                    <div className="canvas-assistant-autoconfirm-menu-title">执行模式</div>
                                    <div className="canvas-assistant-autoconfirm-menu-sub">
                                        {mandateActive && activeMandate
                                            ? `上限 ${formatMandateCny(activeMandate.maxAmountCny)} · 已用 ${formatMandateCny(activeMandate.spentAmountCny)} · 预留 ${formatMandateCny(activeMandate.reservedAmountCny)}`
                                            : hasPendingMandate && pendingMandateDraft
                                                ? `首条发送后自动按 ${formatMandateCny(pendingMandateDraft.maxAmountCny)} 启用预算包，额度内连续出片。`
                                                : "决定助手推进画布修改与付费生成时的确认方式。"}
                                    </div>
                                </div>

                                <button
                                    type="button"
                                    className="canvas-assistant-autoconfirm-option"
                                    aria-pressed={!isReadOnlyMode && !hasAutoBudget}
                                    disabled={execMutationDisabled || (isReadOnlyMode && !canSwitchFromReadOnly)}
                                    onClick={selectAskBeforeSpend}
                                >
                                    <span className="canvas-assistant-mode-copy">
                                        <span className="canvas-assistant-mode-title">生成前询问</span>
                                        <span className="canvas-assistant-autoconfirm-option-desc">画布可直接搭建，付费前先确认</span>
                                    </span>
                                    {!isReadOnlyMode && !hasAutoBudget ? <Check size={13} aria-hidden="true" /> : null}
                                </button>

                                {canConfigureBudget ? (
                                    <div className="canvas-assistant-budget-tier">
                                        <button
                                            type="button"
                                            className="canvas-assistant-autoconfirm-option"
                                            aria-pressed={hasAutoBudget}
                                            aria-expanded={budgetSectionOpen}
                                            disabled={execMutationDisabled || (isReadOnlyMode && !canSwitchFromReadOnly)}
                                            onClick={() => setBudgetSectionOpen((open) => !open)}
                                        >
                                            <span className="canvas-assistant-mode-copy">
                                                <span className="canvas-assistant-mode-title">预算内自动执行</span>
                                                <span className="canvas-assistant-autoconfirm-option-desc">额度内连续出片，超额自动暂停</span>
                                            </span>
                                            {hasAutoBudget ? <Check size={13} aria-hidden="true" /> : <Zap size={13} aria-hidden="true" />}
                                        </button>

                                        {budgetSectionOpen ? (
                                            <div className="canvas-assistant-budget-panel">
                                                <div className="canvas-assistant-budget-presets">
                                                    {MANDATE_PRESET_OPTIONS.map((opt) => {
                                                        const selected = (mandateActive && activeMandate?.maxAmountCny === opt.value)
                                                            || (hasPendingMandate && pendingMandateDraft?.maxAmountCny === opt.value);
                                                        return (
                                                            <button
                                                                key={opt.value}
                                                                type="button"
                                                                className="canvas-assistant-budget-preset"
                                                                title={opt.desc}
                                                                aria-pressed={selected}
                                                                disabled={execMutationDisabled}
                                                                onClick={() => applyBudgetAmount(opt.value)}
                                                            >
                                                                <span>{opt.label}</span>
                                                                <span className="canvas-assistant-budget-preset-desc">{opt.desc}</span>
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                                <div className="canvas-assistant-budget-custom">
                                                    <input
                                                        type="number"
                                                        min={MIN_CUSTOM_BUDGET_CNY}
                                                        max={MAX_CUSTOM_BUDGET_CNY}
                                                        step="1"
                                                        inputMode="decimal"
                                                        aria-label="自定义预算金额"
                                                        placeholder="自定义 ¥1–10000"
                                                        value={customBudgetText}
                                                        disabled={execMutationDisabled}
                                                        onChange={(event) => {
                                                            setCustomBudgetText(event.target.value);
                                                            if (customBudgetError) setCustomBudgetError("");
                                                        }}
                                                        onKeyDown={(event) => {
                                                            event.stopPropagation();
                                                            if (event.key === "Enter") {
                                                                event.preventDefault();
                                                                applyCustomBudget();
                                                            }
                                                        }}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="canvas-assistant-budget-apply"
                                                        disabled={execMutationDisabled || !customBudgetText.trim()}
                                                        onClick={applyCustomBudget}
                                                    >
                                                        启用
                                                    </button>
                                                </div>
                                                {customBudgetError ? <p className="canvas-assistant-budget-error" role="alert">{customBudgetError}</p> : null}
                                                <label className="canvas-assistant-autoconfirm-menu-sub inline-flex items-center gap-1.5 px-1 pt-1 cursor-pointer select-none">
                                                    <input
                                                        type="checkbox"
                                                        checked={mandateAllowUnquoted}
                                                        disabled={execMutationDisabled}
                                                        onChange={(event) => setMandateAllowUnquoted(event.target.checked)}
                                                    />
                                                    <span>允许无报价/自带 Key 调用（限 4 次，不计入 ¥ 上限）</span>
                                                </label>
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null}

                                {onPermissionChange ? (
                                    <button
                                        type="button"
                                        className="canvas-assistant-autoconfirm-option"
                                        aria-pressed={isReadOnlyMode}
                                        disabled={execMutationDisabled}
                                        onClick={selectReadOnlyMode}
                                    >
                                        <span className="canvas-assistant-mode-copy">
                                            <span className="canvas-assistant-mode-title">仅查看分析</span>
                                            <span className="canvas-assistant-autoconfirm-option-desc">只读画布与素材，不做任何修改</span>
                                        </span>
                                        {isReadOnlyMode ? <Check size={13} aria-hidden="true" /> : null}
                                    </button>
                                ) : null}
                            </div>
                        }
                    >
                        <Tooltip styles={PASSIVE_TOOLTIP_STYLES} title={execMenuOpen && !disabled ? "" : execModeTooltip}>
                            <button
                                type="button"
                                className="canvas-assistant-autoconfirm-btn"
                                aria-label="执行模式"
                                data-active={hasAutoBudget ? "true" : undefined}
                                disabled={disabled || mandateBusy}
                            >
                                {isReadOnlyMode ? (
                                    <Eye size={12} aria-hidden="true" />
                                ) : hasAutoBudget ? (
                                    <span className="canvas-assistant-autoconfirm-dot" aria-hidden="true" />
                                ) : (
                                    <ShieldCheck size={12} aria-hidden="true" />
                                )}
                                <span>{execModeLabel}</span>
                            </button>
                        </Tooltip>
                    </Popover>
                ) : null}

                {showSettingsControl ? (
                    <Popover
                        open={settingsMenuOpen && !disabled}
                        onOpenChange={(next) => {
                            const willOpen = next && !disabled;
                            setSettingsMenuOpen(willOpen);
                            if (willOpen) setExecMenuOpen(false);
                        }}
                        trigger="click"
                        placement="topRight"
                        content={
                            <div
                                className="canvas-assistant-settings-menu"
                                role="group"
                                aria-label="高级运行设置"
                                data-canvas-keyboard-scope
                                onKeyDown={(event) => event.stopPropagation()}
                            >
                                <div className="canvas-assistant-autoconfirm-menu-head">
                                    <div className="canvas-assistant-autoconfirm-menu-title">运行设置</div>
                                    <div className="canvas-assistant-autoconfirm-menu-sub">按需调节思考深度与助手访问范围。</div>
                                </div>

                                {onThinkingLevelChange ? (
                                    <div className="canvas-assistant-settings-row">
                                        <span className="canvas-assistant-settings-label">思考深度</span>
                                        <Tooltip styles={PASSIVE_TOOLTIP_STYLES} title={permissionLocked ? "处理中暂不可切换思考深度" : "调节当前对话的思考深度"}>
                                            <Select
                                                className="canvas-assistant-thinking"
                                                size="small"
                                                variant="outlined"
                                                aria-label="思考深度"
                                                value={thinkingLevel}
                                                disabled={disabled || permissionLocked}
                                                placement="topRight"
                                                popupMatchSelectWidth={false}
                                                getPopupContainer={(trigger) => trigger.parentElement || document.body}
                                                onChange={onThinkingLevelChange}
                                                labelRender={({ value: current }) => THINKING_SHORT_LABEL[current as AssistantThinkingLevel] || String(current ?? "")}
                                                options={thinkingOptions}
                                            />
                                        </Tooltip>
                                    </div>
                                ) : null}

                                {onPermissionChange ? (
                                    <div className="canvas-assistant-settings-row">
                                        <span className="canvas-assistant-settings-label">访问范围</span>
                                        <Tooltip styles={PASSIVE_TOOLTIP_STYLES} title={permissionLocked ? "本轮权限已固定，结束后可更改" : "选择助手可访问和修改的范围"}>
                                            <Select
                                                className="canvas-assistant-permission"
                                                size="small"
                                                variant="outlined"
                                                aria-label="助手权限"
                                                value={permissionMode}
                                                disabled={disabled || permissionLocked}
                                                placement="topRight"
                                                popupMatchSelectWidth={false}
                                                getPopupContainer={(trigger) => trigger.parentElement || document.body}
                                                onChange={handlePermissionSelect}
                                                labelRender={({ value: current }) => PERMISSION_SHORT_LABEL[current as AssistantPermissionMode] || String(current ?? "")}
                                                options={[
                                                    { value: "read-only", label: "只读", title: "查看和分析，不修改内容" },
                                                    { value: "canvas", label: "当前画布", title: "查看素材并修改当前画布" },
                                                    { value: "full-access", label: "完全访问", title: "查看素材，可修改所有画布" },
                                                ]}
                                            />
                                        </Tooltip>
                                    </div>
                                ) : null}
                            </div>
                        }
                    >
                        <Tooltip styles={PASSIVE_TOOLTIP_STYLES} title={settingsMenuOpen && !disabled ? "" : "运行设置（思考深度与访问范围）"}>
                            <button
                                type="button"
                                className="canvas-assistant-settings-btn"
                                aria-label="运行设置"
                                aria-expanded={settingsMenuOpen && !disabled}
                                data-modified={settingsModified ? "true" : undefined}
                                disabled={disabled}
                            >
                                <SlidersHorizontal size={13} aria-hidden="true" />
                                {settingsModified ? <span className="canvas-assistant-settings-dot" aria-hidden="true" /> : null}
                            </button>
                        </Tooltip>
                    </Popover>
                ) : null}
            </div>
        </div>
    );
}
