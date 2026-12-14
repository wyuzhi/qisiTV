import type { DragEvent, KeyboardEvent, ReactNode } from "react";

import { cn } from "@/lib/utils";

type LibraryCardShellProps = {
    ariaLabel: string;
    className?: string;
    cover: ReactNode;
    title: ReactNode;
    updatedAt: string;
    meta?: string;
    actions?: ReactNode;
    onOpen: () => void;
    onPointerEnter?: () => void;
    onPointerDown?: () => void;
    onFocusCapture?: () => void;
    openDisabled?: boolean;
    draggable?: boolean;
    dropTarget?: boolean;
    onDragStart?: (event: DragEvent<HTMLElement>) => void;
    onDragOver?: (event: DragEvent<HTMLElement>) => void;
    onDragLeave?: (event: DragEvent<HTMLElement>) => void;
    onDrop?: (event: DragEvent<HTMLElement>) => void;
};

/** Shared visual shell for folder and project cards. Only cover and actions vary. */
export function LibraryCardShell({
    ariaLabel,
    className,
    cover,
    title,
    updatedAt,
    meta,
    actions,
    onOpen,
    onPointerEnter,
    onPointerDown,
    onFocusCapture,
    openDisabled = false,
    draggable,
    dropTarget = false,
    onDragStart,
    onDragOver,
    onDragLeave,
    onDrop,
}: LibraryCardShellProps) {
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || openDisabled) return;
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpen();
        }
    };

    return (
        <article
            className={cn("libtv-library-card", className)}
            draggable={draggable}
            data-drop-target={dropTarget ? "true" : undefined}
            onDragStart={onDragStart}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            onPointerEnter={onPointerEnter}
            onPointerDown={onPointerDown}
            onFocusCapture={onFocusCapture}
        >
            <div className="libtv-library-card-open" role="button" tabIndex={0} aria-label={ariaLabel} aria-disabled={openDisabled || undefined} onClick={() => !openDisabled && onOpen()} onKeyDown={handleKeyDown}>
                <div className="libtv-library-card-cover" aria-hidden="true">{cover}</div>
                <div className="libtv-library-card-body">
                    <div className="libtv-library-card-title">{title}</div>
                    <div className="libtv-library-card-date">
                        {meta ? `${meta} · ` : null}
                        <time dateTime={updatedAt}>{formatLibraryDate(updatedAt)}</time>
                    </div>
                </div>
            </div>
            {actions}
        </article>
    );
}

export function formatLibraryDate(value: string) {
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) return "时间不可用";
    const date = new Date(timestamp);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
