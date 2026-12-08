import { useEffect, useState, type ReactNode } from "react";
import { orderCanvasGenerationRatios } from "@/lib/canvas/canvas-generation-aspect-ratio";

type RatioChoice = { size: string; ratio: string; width: number; height: number };

export function ImageRatioGrid<T extends RatioChoice>({
    choices,
    selectedSize,
    onSelect,
    automatic,
    compactExpandable = false,
}: {
    choices: T[];
    selectedSize?: string;
    onSelect: (choice: T) => void;
    automatic?: ReactNode;
    compactExpandable?: boolean;
}) {
    const [expanded, setExpanded] = useState(false);
    const choicesKey = choices.map((item) => `${item.ratio}:${item.size}`).join("|");
    useEffect(() => {
        setExpanded(false);
    }, [choicesKey]);
    const maxCollapsed = automatic ? 10 : 11;
    const canCollapse = compactExpandable && choices.length > maxCollapsed + 1;
    const ordered = orderCanvasGenerationRatios(choices, (choice) => choice.ratio);
    const selectedIndex = selectedSize ? ordered.findIndex((preset) => preset.size === selectedSize) : -1;
    const forcedBySelection = canCollapse && selectedIndex >= maxCollapsed;
    const isExpanded = expanded || !canCollapse || forcedBySelection;
    const visibleChoices = isExpanded ? ordered : ordered.slice(0, maxCollapsed);

    return (
        <div className="image-size-ratios">
            {visibleChoices.map((preset) => (
                <button
                    type="button"
                    key={`${preset.ratio}:${preset.size}`}
                    title={`${preset.ratio} · ${preset.width} × ${preset.height}`}
                    aria-pressed={selectedSize === preset.size}
                    onClick={() => onSelect(preset)}
                >
                    <span
                        aria-hidden
                        className="image-size-ratio-icon"
                        style={{
                            width: `calc(var(--ratio-icon-size, 24px) * ${Math.min(1, preset.width / preset.height)})`,
                            height: `calc(var(--ratio-icon-size, 24px) * ${Math.min(1, preset.height / preset.width)})`,
                        }}
                    />
                    <span>{preset.ratio}</span>
                </button>
            ))}
            {automatic}
            {canCollapse && !forcedBySelection ? (
                <button
                    type="button"
                    className="image-size-more-btn"
                    aria-expanded={isExpanded}
                    onClick={() => setExpanded((current) => !current)}
                >
                    <span>{isExpanded ? "收起" : `更多 (${choices.length - maxCollapsed})`}</span>
                </button>
            ) : null}
        </div>
    );
}
