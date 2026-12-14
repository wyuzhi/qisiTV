import { Popover, Select } from "antd";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { assistantModelOptions, resolveAssistantModel, resolveAssistantSupportedThinkingLevels } from "@/lib/assistant-model";
import { clampAssistantThinkingLevel, type AssistantModelInfo, type AssistantThinkingLevel } from "@/services/api/agent-assistant";
import { modelDisplayName, resolveModelChannel, useConfigStore } from "@/stores/use-config-store";
import { anchorLaunchpadMenu, dismissLaunchpadMenuOnEscape, getLaunchpadMenuContainer, launchpadMenuAlign, launchpadMenuAnchorProps, launchpadMenuEnd, launchpadMenuFade, useAssistantMenuPanel } from "./canvas-assistant-launchpad-menu";

const THINKING_LABELS: Record<AssistantThinkingLevel, string> = {
    off: "关闭", minimal: "极简", low: "轻量", medium: "标准", high: "深度",
};

export function CanvasAssistantModelPicker({ busy, hideWhenEmpty = false, studio = false, launchpad = false, thinkingLevel = "low", onThinkingLevelChange, thinkingLocked = false, hostModel }: { busy: boolean; hideWhenEmpty?: boolean; studio?: boolean; launchpad?: boolean; thinkingLevel?: AssistantThinkingLevel; onThinkingLevelChange?: (level: AssistantThinkingLevel) => void; thinkingLocked?: boolean; hostModel?: AssistantModelInfo | null }) {
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<"effort" | "models">("effort");
    const trigger = useRef<HTMLButtonElement>(null);
    const menuPanel = useAssistantMenuPanel(open && !busy, trigger, launchpad, view);
    const dismissOnEscape = (event: KeyboardEvent) =>
        dismissLaunchpadMenuOnEscape(event, () => setOpen(false), trigger.current);
    const config = useConfigStore((state) => state.config);
    const selected = resolveAssistantModel(config);
    const options = assistantModelOptions(config).map((value) => {
        const channel = resolveModelChannel(config, value);
        const label = modelDisplayName(config, value);
        return { value, label, channel: channel.name, title: `${label} · ${channel.name}` };
    });
    if (hideWhenEmpty && options.length === 0) {
        return null;
    }
    const nameCounts = new Map<string, number>();
    if (studio) {
        for (const { label } of options) nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    }
    const menuOptions = studio && !launchpad
        ? Array.from(new Set(options.map((option) => option.channel)), (label) => ({ label, options: options.filter((option) => option.channel === label) }))
        : options.map((option) => (nameCounts.get(option.label) ?? 0) > 1 ? { ...option, label: option.title } : option);
    const setModel = (value: string) => {
        if (!busy && assistantModelOptions(useConfigStore.getState().config).includes(value)) {
            useConfigStore.getState().updateConfig("assistantModel", value);
        }
    };
    if (studio) {
        const selectedOption = options.find((option) => option.value === selected);
        const selectedLabel = selectedOption?.label ?? "选择模型";
        const supportedLevels = resolveAssistantSupportedThinkingLevels(config, selected, hostModel);
        const canAdjustThinking = Boolean(onThinkingLevelChange) && supportedLevels.length > 1;
        const effectiveLevel = clampAssistantThinkingLevel(thinkingLevel, supportedLevels);
        const lastEffortIndex = Math.max(1, supportedLevels.length - 1);
        const effortIndex = Math.max(0, supportedLevels.indexOf(effectiveLevel));
        const effortLabel = THINKING_LABELS[effectiveLevel];
        const menu = (
            <Popover
                open={open && !busy}
                onOpenChange={(next) => { setOpen(next && !busy); if (next) setView("effort"); }}
                trigger="click"
                placement={launchpad ? "bottomRight" : "topRight"}
                {...(launchpad ? launchpadMenuAnchorProps : undefined)}
                motion={launchpad ? { motionName: launchpadMenuFade } : undefined}
                arrow={false}
                styles={{ root: launchpad ? launchpadMenuEnd : undefined, container: { padding: 8 } }}
                content={<div ref={menuPanel} className="canvas-assistant-model-effort-menu" data-view={view} data-canvas-keyboard-scope onKeyDownCapture={dismissOnEscape} onKeyDown={(event) => event.stopPropagation()}>
                    {view === "effort" ? <>
                        {canAdjustThinking ? <div className="canvas-assistant-effort-level">{effortLabel}</div> : null}
                        <button type="button" className="canvas-assistant-model-effort-forward" onClick={() => setView("models")} aria-label="选择模型">
                            <span className="canvas-assistant-model-effort-name">{selectedLabel}</span>
                            <ChevronRight size={13} aria-hidden="true" />
                        </button>
                        {canAdjustThinking ? (
                            <div className="canvas-assistant-effort-scale"
                                style={{ "--effort-progress": `${effortIndex / lastEffortIndex * 100}%` } as CSSProperties}>
                                <input type="range" min={0} max={lastEffortIndex} step={1} value={effortIndex}
                                    aria-label="思考强度" aria-valuetext={effortLabel}
                                    disabled={busy || thinkingLocked}
                                    onChange={(event) => onThinkingLevelChange?.(supportedLevels[event.currentTarget.valueAsNumber]!)} />
                                <span className="canvas-assistant-effort-track" aria-hidden="true">
                                    <span className="canvas-assistant-effort-steps">
                                        <span className="canvas-assistant-effort-indicator" />
                                        {supportedLevels.map((level) => <span className="canvas-assistant-effort-tick" key={level} />)}
                                    </span>
                                </span>
                            </div>
                        ) : null}
                        {canAdjustThinking && thinkingLocked ? <span className="canvas-assistant-effort-locked">处理中暂不可调整思考强度</span> : null}
                    </> : <>
                        <button type="button" className="canvas-assistant-model-list-back" onClick={() => setView("effort")}>
                            <ChevronLeft size={16} aria-hidden="true" />选择模型
                        </button>
                        <div className="canvas-assistant-model-list" role="group" aria-label="可用模型">
                            {options.map((option) => <button type="button" key={option.value}
                                className="canvas-assistant-model-list-option" aria-pressed={option.value === selected}
                                title={option.title} onClick={() => { setModel(option.value); setView("effort"); }}>
                                <span>{(nameCounts.get(option.label) ?? 0) > 1 ? option.title : option.label}</span>
                                {option.value === selected ? <Check size={17} aria-hidden="true" /> : null}
                            </button>)}
                        </div>
                    </>}
                </div>}
            >
                <button ref={trigger} type="button" className="canvas-assistant-model-effort-trigger" aria-label="模型与思考强度"
                    aria-expanded={open && !busy} title={selectedLabel}
                    onKeyDownCapture={open ? dismissOnEscape : undefined}
                    disabled={busy || options.length === 0}>
                    <span className="canvas-assistant-model-effort-name">{selectedLabel}</span>
                </button>
            </Popover>
        );
        return anchorLaunchpadMenu(launchpad, menu);
    }
    return (
        <Select<string>
            className="canvas-assistant-model"
            aria-label="助手模型"
            title={launchpad ? "" : selected ? modelDisplayName(config, selected) : undefined}
            size="small"
            variant="borderless"
            prefix={undefined}
            value={selected || undefined}
            placeholder={options.length ? "选择助手模型" : "暂无可用模型"}
            options={menuOptions}
            showSearch={false}
            disabled={busy || options.length === 0}
            placement={launchpad ? "bottomRight" : "topLeft"}
            popupAlign={launchpad ? launchpadMenuAlign : undefined}
            getPopupContainer={launchpad ? getLaunchpadMenuContainer : undefined}
            popupMatchSelectWidth={false}
            onChange={setModel}
        />
    );
}
