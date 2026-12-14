import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, Plus, Sparkles, Terminal } from "lucide-react";

import { useMentionMenuPosition } from "@/components/canvas/use-mention-menu-position";
import { canvasPopoverLayer } from "@/lib/canvas/canvas-popover-layer";
import type { AssistantSkillSelection } from "@/services/api/agent-assistant";
import type { AssistantPromptTemplate } from "@/services/api/assistant-personalization";
import type { Skill } from "@/services/api/skills";
import {
    filterAssistantSlashPrompts,
    filterAssistantSlashSkills,
    findAssistantSlashSkillTrigger,
    isLeadingAssistantSlashTrigger,
    replaceAssistantSlashTriggerWithPrompt,
    stripAssistantSlashTrigger,
} from "./canvas-assistant-slash-skill";

export function useAssistantSlashSkill({
    value,
    selectionStart,
    selectionEnd,
    disabled,
    availableSkills,
    availablePrompts = [],
    skillsLoading,
    skillsError,
    onChange,
    onSelectSkill,
    onRequestSkills,
    onRequestPrompts,
    onCaretMove,
}: {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    disabled: boolean;
    availableSkills: Skill[];
    availablePrompts?: AssistantPromptTemplate[];
    skillsLoading: boolean;
    skillsError: string;
    onChange: (value: string) => void;
    onSelectSkill?: (skill: Skill) => void;
    onRequestSkills?: () => void;
    onRequestPrompts?: () => void;
    onCaretMove: (offset: number) => void;
}) {
    const [activeIndex, setActiveIndex] = useState(0);
    const [dismissedKey, setDismissedKey] = useState("");
    const requestedRef = useRef(false);
    const requestedPromptsRef = useRef(false);
    const onRequestSkillsRef = useRef(onRequestSkills);
    onRequestSkillsRef.current = onRequestSkills;
    const onRequestPromptsRef = useRef(onRequestPrompts);
    onRequestPromptsRef.current = onRequestPrompts;

    const collapsed = selectionStart === selectionEnd;
    const trigger = !disabled && collapsed && (onSelectSkill || availablePrompts.length > 0 || onRequestPrompts)
        ? findAssistantSlashSkillTrigger(value, selectionEnd)
        : null;
    const triggerKey = trigger ? `${trigger.start}:${trigger.query}` : "";
    const open = Boolean(trigger && triggerKey !== dismissedKey);
    const prompts = useMemo(
        () => (trigger && isLeadingAssistantSlashTrigger(value, trigger)
            ? filterAssistantSlashPrompts(availablePrompts, trigger.query)
            : []),
        [availablePrompts, trigger, value],
    );
    const skills = useMemo(
        () => (trigger && onSelectSkill ? filterAssistantSlashSkills(availableSkills, trigger.query) : []),
        [availableSkills, onSelectSkill, trigger],
    );
    const totalCount = prompts.length + skills.length;

    useEffect(() => {
        if (open) setActiveIndex(0);
    }, [open, trigger?.query]);

    useEffect(() => {
        if (!open) {
            requestedRef.current = false;
            requestedPromptsRef.current = false;
            return;
        }
        if (!availableSkills.length && !skillsLoading && !skillsError && onRequestSkillsRef.current && !requestedRef.current) {
            requestedRef.current = true;
            onRequestSkillsRef.current();
        }
        if (onRequestPromptsRef.current && !requestedPromptsRef.current) {
            requestedPromptsRef.current = true;
            onRequestPromptsRef.current();
        }
    }, [availableSkills.length, open, skillsError, skillsLoading]);

    useEffect(() => {
        if (dismissedKey && dismissedKey !== triggerKey) setDismissedKey("");
    }, [dismissedKey, triggerKey]);

    const dismiss = useCallback(() => {
        if (triggerKey) setDismissedKey(triggerKey);
    }, [triggerKey]);

    const selectSkill = (skill: Skill) => {
        if (!trigger || !onSelectSkill) return;
        onSelectSkill(skill);
        const stripped = stripAssistantSlashTrigger(value, trigger);
        onChange(stripped.nextValue);
        onCaretMove(stripped.cursor);
        setDismissedKey("");
    };

    const selectPrompt = (prompt: AssistantPromptTemplate) => {
        if (!trigger) return;
        const replaced = replaceAssistantSlashTriggerWithPrompt(value, trigger, prompt.name);
        onChange(replaced.nextValue);
        onCaretMove(replaced.cursor);
        setDismissedKey("");
    };

    const handleBeforeKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (!open) return false;
        if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
        if (event.key === "Escape") {
            event.preventDefault();
            dismiss();
            return true;
        }
        if (!totalCount) {
            if (event.key !== "Enter" || event.shiftKey) return false;
            event.preventDefault();
            return true;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            setActiveIndex((index) => (index + 1) % totalCount);
            return true;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIndex((index) => (index - 1 + totalCount) % totalCount);
            return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
            const clamped = Math.min(activeIndex, totalCount - 1);
            if (clamped < prompts.length) {
                const targetPrompt = prompts[clamped];
                if (!targetPrompt) return false;
                event.preventDefault();
                selectPrompt(targetPrompt);
                return true;
            }
            const targetSkill = skills[clamped - prompts.length];
            if (!targetSkill) return false;
            event.preventDefault();
            selectSkill(targetSkill);
            return true;
        }
        return false;
    };

    return {
        open,
        query: trigger?.query || "",
        prompts,
        skills,
        activeIndex,
        setActiveIndex,
        selectPrompt,
        selectSkill,
        dismiss,
        handleBeforeKeyDown,
    };
}

type Props = {
    open: boolean;
    anchor: HTMLElement | null;
    cursorOffset: number;
    query: string;
    prompts?: AssistantPromptTemplate[];
    skills: Skill[];
    selectedSkills: AssistantSkillSelection[];
    loading?: boolean;
    error?: string;
    activeIndex: number;
    onActiveIndexChange: (index: number) => void;
    onSelectPrompt?: (prompt: AssistantPromptTemplate) => void;
    onSelect: (skill: Skill) => void;
    onClose: () => void;
    onInstall?: () => void;
    onRetry?: () => void;
};

export function CanvasAssistantSlashMenu({
    open,
    anchor,
    cursorOffset,
    query,
    prompts = [],
    skills,
    selectedSkills,
    loading = false,
    error = "",
    activeIndex,
    onActiveIndexChange,
    onSelectPrompt,
    onSelect,
    onClose,
    onInstall,
    onRetry,
}: Props) {
    const menuRef = useRef<HTMLDivElement | null>(null);
    const activeItemRef = useRef<HTMLButtonElement | null>(null);
    const position = useMentionMenuPosition(open ? anchor : null, cursorOffset, 300);

    useLayoutEffect(() => {
        if (!open || !anchor) return;
        const closeOnOutsidePointer = (event: globalThis.PointerEvent) => {
            const target = event.target;
            const path = typeof event.composedPath === "function" ? event.composedPath() : [];
            const isInsideMenu = Boolean(
                (target instanceof Node && menuRef.current?.contains(target))
                || (menuRef.current && path.includes(menuRef.current))
                || (target instanceof Element && Boolean(target.closest("[data-assistant-slash-menu]"))),
            );
            const isInsideAnchor = Boolean(
                (target instanceof Node && anchor.contains(target))
                || path.includes(anchor),
            );
            if (isInsideMenu || isInsideAnchor) return;
            onClose();
        };
        window.addEventListener("pointerdown", closeOnOutsidePointer, true);
        return () => window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
    }, [anchor, onClose, open]);

    useEffect(() => {
        activeItemRef.current?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, open]);

    if (!open || !anchor || !position || typeof document === "undefined") return null;

    const popoverLayer = canvasPopoverLayer(anchor);
    const selectedIds = new Set(selectedSkills.map((item) => item.skillId));
    const hasPrompts = prompts.length > 0 && Boolean(onSelectPrompt);
    const hasAnyItems = hasPrompts || skills.length > 0;

    return createPortal(
        <div
            ref={menuRef}
            role="listbox"
            aria-label="快捷选择技能"
            data-assistant-slash-menu="true"
            data-canvas-no-zoom="true"
            data-canvas-keyboard-scope="true"
            className="workspace-popup-enter canvas-resource-mention-menu fixed z-[var(--z-dialog-popover)]"
            style={{
                position: "fixed",
                zIndex: popoverLayer,
                "--z-dialog-popover": typeof popoverLayer === "number" ? String(popoverLayer) : undefined,
                left: position.left,
                top: position.top,
                width: position.width,
                maxHeight: position.maxHeight,
                transform: position.showAbove ? "translateY(-100%)" : undefined,
            } as CSSProperties}
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={(event) => {
                event.stopPropagation();
                event.preventDefault();
            }}
        >
            <div className="canvas-resource-mention-section-title flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--muted-foreground)]">
                    <Sparkles size={12} aria-hidden="true" />
                    <span>{query ? `匹配 “/${query}”` : hasPrompts ? "快捷指令与技能" : "选择技能挂载到本轮对话"}</span>
                </span>
                {onInstall ? (
                    <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-[var(--r-sm)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--director-accent)] hover:bg-[var(--muted)]"
                        onClick={() => {
                            onClose();
                            onInstall();
                        }}
                    >
                        <Plus size={12} aria-hidden="true" />
                        <span>安装</span>
                    </button>
                ) : null}
            </div>

            <div className="canvas-resource-mention-scroll thin-scrollbar" style={{ maxHeight: Math.max(120, position.maxHeight - 40) }}>
                {hasPrompts ? (
                    <>
                        <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-[var(--muted-foreground)]">快捷指令</div>
                        {prompts.map((prompt, index) => {
                            const active = index === activeIndex;
                            return (
                                <button
                                    key={`prompt:${prompt.name}`}
                                    ref={active ? activeItemRef : null}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    data-slash-prompt-name={prompt.name}
                                    className={`canvas-resource-mention-item${active ? " is-active" : ""}`}
                                    onMouseEnter={() => onActiveIndexChange(index)}
                                    onClick={() => onSelectPrompt?.(prompt)}
                                >
                                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                                        <span className="flex items-center gap-1.5">
                                            <Terminal size={12} className="shrink-0 text-[var(--muted-foreground)]" aria-hidden="true" />
                                            <span className="truncate font-mono text-[13px] font-medium leading-5 text-[var(--foreground)]">/{prompt.name}</span>
                                            <span className="shrink-0 rounded-full bg-[var(--muted)] px-1.5 py-0.5 text-[11px] leading-4 text-[var(--muted-foreground)]">指令</span>
                                        </span>
                                        {prompt.description ? (
                                            <span className="line-clamp-1 text-[12px] leading-[18px] text-[var(--muted-foreground)]">{prompt.description}</span>
                                        ) : null}
                                    </span>
                                </button>
                            );
                        })}
                    </>
                ) : null}

                {hasPrompts && skills.length > 0 ? (
                    <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-[var(--muted-foreground)]">已安装技能</div>
                ) : null}

                {loading && !hasAnyItems ? (
                    <div className="px-3 py-4 text-center text-[12px] text-[var(--muted-foreground)]">正在读取已安装技能…</div>
                ) : error && !hasPrompts ? (
                    <div className="flex flex-col items-center gap-2 px-3 py-4 text-center text-[12px] text-[var(--muted-foreground)]">
                        <span>{error}</span>
                        {onRetry ? (
                            <button
                                type="button"
                                className="rounded-[var(--r-sm)] border border-[var(--border)] px-2 py-0.5 text-[12px] text-[var(--foreground)]"
                                onClick={onRetry}
                            >
                                重试
                            </button>
                        ) : null}
                    </div>
                ) : !hasAnyItems ? (
                    <div className="px-3 py-4 text-center text-[12px] text-[var(--muted-foreground)]">
                        {query ? `没有找到匹配“${query}”的快捷指令或技能` : "还没有快捷指令或已安装技能"}
                    </div>
                ) : (
                    <>
                        {skills.map((skill, rawIndex) => {
                            const index = prompts.length + rawIndex;
                            const active = index === activeIndex;
                            const selected = selectedIds.has(skill.skillId);
                            const label = skill.skillName?.trim() || skill.skillId;
                            return (
                                <button
                                    key={skill.skillId}
                                    ref={active ? activeItemRef : null}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    data-slash-skill-id={skill.skillId}
                                    className={`canvas-resource-mention-item${active ? " is-active" : ""}`}
                                    onMouseEnter={() => onActiveIndexChange(index)}
                                    onClick={() => onSelect(skill)}
                                >
                                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                                        <span className="flex items-center gap-1.5">
                                            <span className="truncate text-[13px] font-medium leading-5 text-[var(--foreground)]">{label}</span>
                                            {skill.sourceType === "builtin" ? (
                                                <span className="shrink-0 rounded-full bg-[var(--muted)] px-1.5 py-0.5 text-[12px] leading-4 text-[var(--muted-foreground)]">官方</span>
                                            ) : null}
                                        </span>
                                        {skill.description ? (
                                            <span className="line-clamp-1 text-[12px] leading-[18px] text-[var(--muted-foreground)]">{skill.description}</span>
                                        ) : null}
                                    </span>
                                    {selected ? <Check size={14} className="shrink-0 text-[var(--director-accent)]" aria-hidden="true" /> : null}
                                </button>
                            );
                        })}
                        {error && hasPrompts ? (
                            <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] px-2.5 py-1.5 text-[11px] text-[var(--muted-foreground)]">
                                <span className="truncate">{error}</span>
                                {onRetry ? (
                                    <button
                                        type="button"
                                        className="shrink-0 rounded-[var(--r-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[11px] text-[var(--foreground)]"
                                        onClick={onRetry}
                                    >
                                        重试
                                    </button>
                                ) : null}
                            </div>
                        ) : null}
                    </>
                )}
            </div>
        </div>,
        document.body,
    );
}
