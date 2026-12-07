import { useLayoutEffect, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";

export const launchpadMenuAlign = { overflow: { adjustX: true, adjustY: false, shiftY: false } };

export function getLaunchpadMenuContainer(trigger: HTMLElement) {
    return trigger.closest<HTMLElement>(".canvas-assistant-page-launchpad") ?? trigger.ownerDocument.body;
}

export const launchpadMenuFade = "canvas-assistant-launchpad-menu-fade";

// Inline insets take precedence over the position computed by the popup library.
export const launchpadMenuStart = { top: "calc(100% + 4px)", left: 0, right: "auto", bottom: "auto" };
export const launchpadMenuEnd = { ...launchpadMenuStart, left: "auto", right: 0 };
export const launchpadMenuAnchorProps = {
    autoAdjustOverflow: false,
    getPopupContainer: (trigger: HTMLElement) =>
        trigger.closest<HTMLElement>(".canvas-assistant-launchpad-menu-anchor") ?? trigger.ownerDocument.body,
};

export function anchorLaunchpadMenu(enabled: boolean, menu: ReactNode) {
    return enabled ? <div className="canvas-assistant-launchpad-menu-anchor">{menu}</div> : menu;
}

export function dismissLaunchpadMenuOnEscape(event: KeyboardEvent, close: () => void, trigger: HTMLButtonElement | null) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger?.focus({ preventScroll: true });
}

export function useAssistantMenuPanel(open: boolean, trigger: RefObject<HTMLButtonElement | null>, constrainHeight: boolean, view?: string) {
    const [panel, setPanel] = useState<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
        if (open) panel?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }, [open, panel, view]);

    useLayoutEffect(() => {
        const button = trigger.current;
        const launchpad = button?.closest<HTMLElement>(".canvas-assistant-page-launchpad");
        if (!open || !panel || !button || !launchpad || !constrainHeight) return;
        const availableHeight = () => Math.min(window.innerHeight, launchpad.getBoundingClientRect().bottom)
            - button.getBoundingClientRect().bottom - 24;
        const measure = () => panel.style.setProperty("--launchpad-menu-height", `${Math.max(0, Math.floor(availableHeight()))}px`);

        // On short windows bring very low triggers into reach before the first visible frame.
        if (availableHeight() < 120) {
            button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(launchpad);
        observer.observe(button);
        launchpad.addEventListener("scroll", measure, { passive: true });
        window.addEventListener("resize", measure);
        return () => {
            observer.disconnect();
            launchpad.removeEventListener("scroll", measure);
            window.removeEventListener("resize", measure);
            panel.style.removeProperty("--launchpad-menu-height");
        };
    }, [open, panel, trigger, constrainHeight]);

    return setPanel;
}
