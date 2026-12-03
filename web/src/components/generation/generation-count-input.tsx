import type { CanvasTheme } from "@/lib/canvas-theme";

type GenerationCountInputProps = {
    label: string;
    value: number;
    quickCount: number;
    max: number;
    theme: CanvasTheme;
    onChange: (value: number) => void;
};

export function GenerationCountInput({ label, value, quickCount, max, theme, onChange }: GenerationCountInputProps) {
    const custom = value > quickCount;
    const commit = (input: HTMLInputElement) => {
        if (!input.value && !custom) return;
        const next = Math.max(1, Math.min(max, Math.floor(Number(input.value) || 1)));
        input.value = next > quickCount ? String(next) : "";
        if (next !== value) onChange(next);
    };

    return (
        <label className="flex h-8 overflow-hidden rounded-md text-xs" style={{ background: theme.toolbar.itemHover, color: theme.node.text }}>
            <input
                key={custom ? `custom-${value}` : "quick"}
                type="number"
                min={1}
                max={max}
                aria-label={label}
                placeholder="输入"
                className="min-w-0 flex-1 bg-transparent px-2 text-center outline-none placeholder:text-current placeholder:opacity-55 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                style={{ color: theme.node.text, WebkitTextFillColor: theme.node.text }}
                defaultValue={custom ? value : ""}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    event.stopPropagation();
                    event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}
