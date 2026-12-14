import { Popover, Tooltip } from "antd";
import { Check, Eye, LockKeyhole, ShieldCheck, Zap } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import type { AssistantPermissionMode, AssistantProductionMandate, CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import { formatMandateCny } from "./canvas-assistant-approval-card";
import { anchorLaunchpadMenu, dismissLaunchpadMenuOnEscape, launchpadMenuAnchorProps, launchpadMenuFade, launchpadMenuStart, useAssistantMenuPanel } from "./canvas-assistant-launchpad-menu";

const MIN_CUSTOM_BUDGET_CNY = 1;
const MAX_CUSTOM_BUDGET_CNY = 10_000;
const MANDATE_PRESET_AMOUNTS = [20, 50, 100, 200] as const;

const EDIT_SCOPE_OPTIONS = [
    { value: "canvas", label: "当前画布" },
    { value: "full-access", label: "所有画布" },
] as const;

const PASSIVE_TOOLTIP_STYLES = {
    root: { pointerEvents: "none" as const },
    container: { pointerEvents: "none" as const },
};

type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    disabled: boolean;
    isStudio: boolean;
    studioLaunchpad: boolean;
    permissionMode: AssistantPermissionMode;
    permissionLocked?: boolean;
    onPermissionChange?: (mode: AssistantPermissionMode) => void;
    activeMandate: AssistantProductionMandate | null;
    pendingMandateDraft: CreateAssistantMandateInput | null;
    mandateBusy: boolean;
    onCreateMandate?: (input: CreateAssistantMandateInput) => void;
    onSetPendingMandate?: (input: CreateAssistantMandateInput | null) => void;
    onRevokeMandate?: () => void;
};

export function CanvasAssistantExecutionMenu({
    open,
    onOpenChange,
    disabled,
    isStudio,
    studioLaunchpad,
    permissionMode,
    permissionLocked,
    onPermissionChange,
    activeMandate,
    pendingMandateDraft,
    mandateBusy,
    onCreateMandate,
    onSetPendingMandate,
    onRevokeMandate,
}: Props) {
    const execTrigger = useRef<HTMLButtonElement>(null);
    const execPanel = useAssistantMenuPanel(open && !disabled, execTrigger, studioLaunchpad);
    const [budgetSectionOpen, setBudgetSectionOpen] = useState(false);
    const [customBudgetText, setCustomBudgetText] = useState("");
    const [customBudgetError, setCustomBudgetError] = useState("");

    const dismissExecOnEscape = (event: KeyboardEvent) =>
        dismissLaunchpadMenuOnEscape(event, () => onOpenChange(false), execTrigger.current);

    const mandateActive = Boolean(activeMandate && activeMandate.status === "active");
    const isReadOnlyMode = permissionMode === "read-only";
    const hasPendingMandate = Boolean(!mandateActive && pendingMandateDraft && pendingMandateDraft.maxAmountCny > 0);
    const hasAutoBudget = !isReadOnlyMode && (mandateActive || hasPendingMandate);
    const canConfigureBudget = Boolean(onCreateMandate || onSetPendingMandate);
    const canSwitchFromReadOnly = !permissionLocked && Boolean(onPermissionChange);
    const budgetActionDisabled = disabled || mandateBusy;
    const execMutationDisabled = budgetActionDisabled || Boolean(permissionLocked);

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
            maxUnquotedCount: 0,
        };
        if (onCreateMandate) {
            onCreateMandate(payload);
        } else if (onSetPendingMandate) {
            onSetPendingMandate(payload);
        }
        setCustomBudgetError("");
        onOpenChange(false);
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
        onOpenChange(false);
    };

    const selectReadOnlyMode = () => {
        if (execMutationDisabled || !onPermissionChange) return;
        clearBudgetAuthorizations();
        onPermissionChange("read-only");
        setBudgetSectionOpen(false);
        setCustomBudgetError("");
        onOpenChange(false);
    };

    return anchorLaunchpadMenu(studioLaunchpad, (
        <Popover
            open={open && !disabled}
            onOpenChange={(next) => {
                const willOpen = next && !disabled;
                onOpenChange(willOpen);
                if (willOpen) {
                    setBudgetSectionOpen(mandateActive || hasPendingMandate);
                    setCustomBudgetError("");
                }
            }}
            trigger="click"
            placement={studioLaunchpad ? "bottomLeft" : isStudio ? "topLeft" : "topRight"}
            {...(studioLaunchpad ? launchpadMenuAnchorProps : undefined)}
            styles={studioLaunchpad ? { root: launchpadMenuStart } : undefined}
            motion={studioLaunchpad ? { motionName: launchpadMenuFade } : undefined}
            arrow={studioLaunchpad ? false : undefined}
            content={
                <div
                    ref={execPanel}
                    className="canvas-assistant-autoconfirm-menu"
                    role="group"
                    aria-label="执行模式"
                    data-canvas-keyboard-scope
                    onKeyDownCapture={dismissExecOnEscape}
                    onKeyDown={(event) => event.stopPropagation()}
                >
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
                                disabled={budgetActionDisabled || (!mandateActive && (permissionLocked || (isReadOnlyMode && !canSwitchFromReadOnly)))}
                                onClick={() => setBudgetSectionOpen((current) => !current)}
                            >
                                <span className="canvas-assistant-mode-copy">
                                    <span className="canvas-assistant-mode-title">预算内自动执行</span>
                                    <span className="canvas-assistant-autoconfirm-option-desc">额度内连续出片，超额自动暂停</span>
                                    {mandateActive && activeMandate ? (
                                        <span className="canvas-assistant-autoconfirm-option-desc">
                                            上限 {formatMandateCny(activeMandate.maxAmountCny)} · 已用 {formatMandateCny(activeMandate.spentAmountCny)} · 预留 {formatMandateCny(activeMandate.reservedAmountCny)}
                                            {activeMandate.maxUnquotedCount > 0 ? ` · 无报价余 ${activeMandate.remainingUnquoted}/${activeMandate.maxUnquotedCount} 次` : null}
                                        </span>
                                    ) : hasPendingMandate && pendingMandateDraft ? (
                                        <span className="canvas-assistant-autoconfirm-option-desc">首条发送后自动按 {formatMandateCny(pendingMandateDraft.maxAmountCny)} 启用预算包</span>
                                    ) : null}
                                </span>
                                {hasAutoBudget ? <Check size={13} aria-hidden="true" /> : <Zap size={13} aria-hidden="true" />}
                            </button>

                            {budgetSectionOpen ? (
                                <div className="canvas-assistant-budget-panel">
                                    <div className="canvas-assistant-budget-presets">
                                        {MANDATE_PRESET_AMOUNTS.map((amount) => {
                                            const selected = (mandateActive && activeMandate?.maxAmountCny === amount)
                                                || (hasPendingMandate && pendingMandateDraft?.maxAmountCny === amount);
                                            return (
                                                <button
                                                    key={amount}
                                                    type="button"
                                                    className="canvas-assistant-budget-preset"
                                                    aria-pressed={selected}
                                                    disabled={execMutationDisabled}
                                                    onClick={() => applyBudgetAmount(amount)}
                                                >
                                                    {formatMandateCny(amount)}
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
                                    {mandateActive && onRevokeMandate ? (
                                        <button type="button" className="canvas-assistant-budget-apply" disabled={budgetActionDisabled}
                                            onClick={() => {
                                                clearBudgetAuthorizations();
                                                onOpenChange(false);
                                            }}>撤销预算包</button>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    {onPermissionChange ? (
                        <>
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
                            <div className="canvas-assistant-edit-scope" role="group" aria-label="可修改的画布">
                                <span className="canvas-assistant-edit-scope-label">可修改</span>
                                <div className="canvas-assistant-edit-scope-options">
                                    {EDIT_SCOPE_OPTIONS.map(({ value, label }) => (
                                        <button
                                            key={value}
                                            type="button"
                                            aria-pressed={permissionMode === value}
                                            disabled={execMutationDisabled || isReadOnlyMode}
                                            onClick={() => onPermissionChange(value)}
                                        >
                                            {label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            {permissionLocked ? (
                                <div className="canvas-assistant-edit-scope-note">本轮权限已固定，结束后可更改</div>
                            ) : null}
                        </>
                    ) : null}
                </div>
            }
        >
            <Tooltip styles={PASSIVE_TOOLTIP_STYLES} title={studioLaunchpad || open ? null : execModeTooltip}>
                <button
                    ref={execTrigger}
                    type="button"
                    className="canvas-assistant-autoconfirm-btn"
                    data-active={hasAutoBudget ? "true" : undefined}
                    aria-label="执行模式"
                    aria-description={permissionMode === "full-access" ? "可修改所有画布" : undefined}
                    aria-expanded={open && !disabled}
                    onKeyDownCapture={open ? dismissExecOnEscape : undefined}
                    disabled={disabled || mandateBusy}
                >
                    {hasAutoBudget ? (
                        <span className="canvas-assistant-autoconfirm-dot" aria-hidden="true" />
                    ) : isReadOnlyMode ? (
                        <Eye size={12} aria-hidden="true" />
                    ) : isStudio ? (
                        <LockKeyhole size={14} aria-hidden="true" />
                    ) : (
                        <ShieldCheck size={12} aria-hidden="true" />
                    )}
                    <span>{execModeLabel}</span>
                </button>
            </Tooltip>
        </Popover>
    ));
}
