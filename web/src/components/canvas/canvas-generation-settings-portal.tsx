import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "antd";
import { Settings2 } from "lucide-react";

import { canvasPopoverLayer, notifyCanvasPopoverOpen, subscribeCanvasPopoverOpen } from "@/lib/canvas/canvas-popover-layer";
import type { CanvasTheme } from "@/lib/canvas-theme";

export type CanvasSettingsPlacement = "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";

type CanvasGenerationSettingsPopoverProps = {
    summary: string;
    theme: CanvasTheme;
    placement?: CanvasSettingsPlacement;
    buttonClassName?: string;
    triggerMaxWidth?: number;
    panelClassName?: string;
    nestedPopupSelector?: string;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
};

export function CanvasGenerationSettingsPopover({
    summary, theme, placement = "topLeft", buttonClassName, triggerMaxWidth = 180, panelClassName = "",
    nestedPopupSelector, onOpenChange, children,
}: CanvasGenerationSettingsPopoverProps) {
    const id = useId();
    const anchorRef = useRef<HTMLSpanElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [editingWidth, setEditingWidth] = useState<number>();
    const [anchorRect, setAnchorRect] = useState<DOMRect>();
    const open = editingWidth !== undefined;

    const closeFromEffect = useEffectEvent((restoreFocus = false) => {
        if (restoreFocus) anchorRef.current?.querySelector("button")?.focus({ preventScroll: true });
        else if (document.activeElement instanceof HTMLElement && panelRef.current?.contains(document.activeElement)) document.activeElement.blur();
        setEditingWidth(undefined);
        onOpenChange?.(false);
    });

    useEffect(() => {
        const anchor = anchorRef.current;
        if (!open || !anchor) return;
        const syncPosition = () => setAnchorRect(anchor.getBoundingClientRect());
        const isNestedPopup = (target: EventTarget | null) => Boolean(nestedPopupSelector && target instanceof Element && target.closest(nestedPopupSelector));
        const onOutsidePointer = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node) || anchor.contains(target) || panelRef.current?.contains(target) || isNestedPopup(target)) return;
            closeFromEffect();
        };
        const onEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || isNestedPopup(event.target)) return;
            if (event.target instanceof Element && event.target.closest('[role="combobox"][aria-expanded="true"]')) return;
            event.preventDefault();
            event.stopPropagation();
            closeFromEffect(true);
        };

        const observer = new ResizeObserver(syncPosition);
        observer.observe(anchor);
        window.addEventListener("resize", syncPosition);
        window.addEventListener("scroll", syncPosition, true);
        window.addEventListener("pointerdown", onOutsidePointer, true);
        document.addEventListener("keydown", onEscape, true);
        const unsubscribe = subscribeCanvasPopoverOpen(id, () => closeFromEffect());
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", syncPosition);
            window.removeEventListener("scroll", syncPosition, true);
            window.removeEventListener("pointerdown", onOutsidePointer, true);
            document.removeEventListener("keydown", onEscape, true);
            unsubscribe();
        };
    }, [id, open, nestedPopupSelector]);

    const toggleOpen = () => {
        if (open) {
            setEditingWidth(undefined);
            onOpenChange?.(false);
        } else if (anchorRef.current) {
            const rect = anchorRef.current.getBoundingClientRect();
            notifyCanvasPopoverOpen(id);
            setAnchorRect(rect);
            setEditingWidth(rect.width);
            onOpenChange?.(true);
        }
    };

    return (
        <>
            <span ref={anchorRef} className="inline-flex min-w-0" style={{ maxWidth: `min(${triggerMaxWidth}px, 100%)`, width: editingWidth }}>
                <Button
                    size="small"
                    type="text"
                    className={`canvas-generation-settings-trigger ${buttonClassName || "!h-8 !justify-start !rounded-full !px-2.5"}`}
                    style={{ background: theme.node.fill, color: theme.node.text, width: open ? "100%" : undefined }}
                    icon={<Settings2 className="size-3.5" />}
                    aria-expanded={open}
                    aria-controls={open ? id : undefined}
                    aria-label={`高级设置：${summary}`}
                    title={`高级设置 · ${summary}`}
                    onClick={toggleOpen}
                >
                    <span className="truncate">{summary}</span>
                </Button>
            </span>
            {open && anchorRect ? createPortal(
                <div
                    id={id}
                    ref={panelRef}
                    data-canvas-settings-popover
                    className={`canvas-image-settings-popover aceternity-floating-panel backdrop-blur-2xl ${panelClassName}`}
                    style={{
                        ...settingsPanelPosition(anchorRect, placement),
                        position: "fixed",
                        zIndex: canvasPopoverLayer(anchorRef.current),
                        background: theme.canvas.background,
                        border: `1px solid ${theme.toolbar.border}`,
                        borderRadius: 10,
                        boxShadow: `0 24px 72px ${theme.spatial.shadow}`,
                        padding: 12,
                        overflowY: "auto",
                        overscrollBehavior: "contain",
                        color: theme.node.text,
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                >
                    {children}
                </div>,
                document.body,
            ) : null}
        </>
    );
}

function settingsPanelPosition(anchor: DOMRect, placement: CanvasSettingsPlacement) {
    const gap = 8;
    const margin = 12;
    const width = Math.min(356, Math.max(0, window.innerWidth - margin * 2));
    const alignCenter = placement === "top" || placement === "bottom";
    const left = alignCenter ? anchor.left + (anchor.width - width) / 2 : placement.endsWith("Right") ? anchor.right - width : anchor.left;
    const clampY = (y: number) => Math.max(margin, Math.min(window.innerHeight - margin, y));
    const aboveEdge = clampY(anchor.top - gap);
    const belowEdge = clampY(anchor.bottom + gap);
    const above = aboveEdge - margin;
    const below = window.innerHeight - margin - belowEdge;
    const placeAbove = placement.startsWith("top") ? above >= 370 || above >= below : below < 370 && above > below;
    return {
        width,
        left: Math.max(margin, Math.min(window.innerWidth - width - margin, left)),
        ...(placeAbove ? { bottom: window.innerHeight - aboveEdge, maxHeight: above } : { top: belowEdge, maxHeight: below }),
    };
}
