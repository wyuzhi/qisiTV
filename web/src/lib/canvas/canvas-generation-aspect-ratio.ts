export const DEFAULT_CANVAS_GENERATION_RATIO = "16:9";

const primaryRatios = [DEFAULT_CANVAS_GENERATION_RATIO, "9:16", "4:3", "3:4", "1:1"];

export function orderCanvasGenerationRatios<T>(items: readonly T[], ratioOf: (item: T) => string): T[] {
    const rank = (item: T) => {
        const index = primaryRatios.indexOf(ratioOf(item));
        return index < 0 ? primaryRatios.length : index;
    };
    return [...items].sort((left, right) => rank(left) - rank(right));
}
