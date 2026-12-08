import { forwardRef, useImperativeHandle, useRef } from "react";

import { cn } from "@/lib/utils";

export type PromptCodeEditorHandle = {
    insertText: (text: string) => void;
    focus: () => void;
};

type PromptCodeEditorProps = {
    value: string;
    onChange?: (value: string) => void;
    readOnly?: boolean;
    ariaLabel: string;
    className?: string;
};

export const PromptCodeEditor = forwardRef<PromptCodeEditorHandle, PromptCodeEditorProps>(function PromptCodeEditor({ value, onChange, readOnly = false, ariaLabel, className }, ref) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const valueRef = useRef(value);
    valueRef.current = value;

    useImperativeHandle(ref, () => ({
        insertText(text) {
            const textarea = textareaRef.current;
            if (!textarea || readOnly) return;
            const start = textarea.selectionStart ?? valueRef.current.length;
            const end = textarea.selectionEnd ?? start;
            const next = `${valueRef.current.slice(0, start)}${text}${valueRef.current.slice(end)}`;
            onChange?.(next);
            const cursor = start + text.length;
            requestAnimationFrame(() => {
                textarea.focus();
                textarea.setSelectionRange(cursor, cursor);
            });
        },
        focus() {
            textareaRef.current?.focus();
        },
    }), [onChange, readOnly]);

    return (
        <textarea
            ref={textareaRef}
            className={cn("prompt-code-editor ui-scrollbar h-full min-h-0 w-full resize-none", className)}
            value={value}
            readOnly={readOnly}
            spellCheck={false}
            aria-label={ariaLabel}
            onChange={(event) => onChange?.(event.target.value)}
        />
    );
});
