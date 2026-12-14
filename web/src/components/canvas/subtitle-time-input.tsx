import { useEffect, useRef, useState } from "react";
import { Input } from "antd";

export type SubtitleTimeInputProps = {
    /** 当前编辑目标唯一键（切换目标前自动提交已修改的合法草稿）。 */
    targetKey: string;
    value: number;
    precision: number;
    step: number;
    suffix?: string;
    ariaLabel: string;
    disabled?: boolean;
    className?: string;
    onCommit: (nextValue: number) => void;
};

function formatTimeValue(value: number, precision: number): string {
    if (!Number.isFinite(value)) return precision > 0 ? (0).toFixed(precision) : "0";
    return precision > 0 ? value.toFixed(precision) : String(Math.round(value));
}

function parseTimeDraft(raw: string): number | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 字幕起止时间输入框：允许键入期间自由删除、暂时留空或输入中间态数值，
 * 仅在离焦、点击输入框外部（兼容 macOS WKWebView 按钮不触发 blur 与轨道 pointerdown.preventDefault）、
 * 按 Enter、上下方向键步进或切换编辑目标时校验并提交，避免边删边回填。
 */
export function SubtitleTimeInput({
    targetKey,
    value,
    precision,
    step,
    suffix,
    ariaLabel,
    disabled = false,
    className,
    onCommit,
}: SubtitleTimeInputProps) {
    const [draft, setDraft] = useState<string | null>(null);
    const wrapperRef = useRef<HTMLSpanElement>(null);
    const stateRef = useRef({ targetKey, draft: null as string | null, onCommit });

    const targetChanged = stateRef.current.targetKey !== targetKey;
    if (!targetChanged) {
        stateRef.current.onCommit = onCommit;
    }

    const updateDraft = (next: string | null) => {
        stateRef.current.draft = next;
        setDraft(next);
    };

    const commitCurrentDraft = () => {
        const current = stateRef.current.draft;
        updateDraft(null);
        if (current === null) return;
        const parsed = parseTimeDraft(current);
        if (parsed !== null) stateRef.current.onCommit(parsed);
    };

    useEffect(() => {
        if (stateRef.current.targetKey === targetKey) return;
        const pendingDraft = stateRef.current.draft;
        const commitPrevious = stateRef.current.onCommit;
        stateRef.current = { targetKey, draft: null, onCommit };
        setDraft(null);
        if (pendingDraft !== null) {
            const parsed = parseTimeDraft(pendingDraft);
            if (parsed !== null) commitPrevious(parsed);
        }
    }, [targetKey, onCommit]);

    const isDirty = draft !== null;
    useEffect(() => {
        if (!isDirty) return;
        const handlePointerDownOutside = (event: PointerEvent) => {
            const wrapper = wrapperRef.current;
            if (wrapper && event.target instanceof Node && wrapper.contains(event.target)) return;
            const current = stateRef.current.draft;
            stateRef.current.draft = null;
            setDraft(null);
            if (current === null) return;
            const parsed = parseTimeDraft(current);
            if (parsed !== null) stateRef.current.onCommit(parsed);
        };
        window.addEventListener("pointerdown", handlePointerDownOutside, true);
        return () => window.removeEventListener("pointerdown", handlePointerDownOutside, true);
    }, [isDirty]);

    useEffect(() => () => {
        const pendingDraft = stateRef.current.draft;
        stateRef.current.draft = null;
        if (pendingDraft !== null) {
            const parsed = parseTimeDraft(pendingDraft);
            if (parsed !== null) stateRef.current.onCommit(parsed);
        }
    }, []);

    const formatted = formatTimeValue(value, precision);
    const displayValue = !targetChanged && draft !== null ? draft : formatted;

    return (
        <span ref={wrapperRef} className={className ? `inline-flex min-w-0 ${className}` : "inline-flex min-w-0 w-full"}>
            <Input
                size="small"
                disabled={disabled}
                inputMode={precision > 0 ? "decimal" : "numeric"}
                suffix={suffix}
                aria-label={ariaLabel}
                className="w-full"
                value={displayValue}
                onChange={(event) => updateDraft(event.target.value)}
                onBlur={commitCurrentDraft}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        event.stopPropagation();
                        commitCurrentDraft();
                        return;
                    }
                    if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        updateDraft(null);
                        return;
                    }
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                        event.preventDefault();
                        event.stopPropagation();
                        const base = stateRef.current.draft !== null
                            ? (parseTimeDraft(stateRef.current.draft) ?? value)
                            : value;
                        const delta = event.key === "ArrowUp" ? step : -step;
                        const next = Math.max(0, Number((base + delta).toFixed(precision)));
                        updateDraft(null);
                        stateRef.current.onCommit(next);
                    }
                }}
            />
        </span>
    );
}
