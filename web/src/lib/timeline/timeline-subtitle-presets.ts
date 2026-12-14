import {
    createDefaultSubtitleStyle,
    type SubtitlePosition,
    type SubtitleStyle,
    type TimelineSubtitleOutputStyle,
    type TimelineSubtitlePresetId,
    type TimelineSubtitleScale,
} from "@/types/timeline";

export type ResolvedTimelineSubtitleStyle = {
    preset: TimelineSubtitlePresetId;
    position: SubtitlePosition;
    scale: TimelineSubtitleScale;
    fontScale: number;
    fillColor: string;
    strokeColor: string;
    strokeFactor: number;
    boxFill: string | null;
    shadowColor: string | null;
};

export type TimelineSubtitlePresetSpec = {
    id: TimelineSubtitlePresetId;
    label: string;
    description: string;
    fillColor: string;
    strokeColor: string;
    strokeFactor: number;
    boxFill: string | null;
    shadowColor: string | null;
};

export const TIMELINE_SUBTITLE_PRESETS: readonly TimelineSubtitlePresetSpec[] = [
    {
        id: "classic-white",
        label: "经典白字",
        description: "白字加粗黑边柔影，亮暗画面皆清晰",
        fillColor: "#ffffff",
        strokeColor: "#000000",
        strokeFactor: 1.45,
        boxFill: null,
        shadowColor: "rgba(0, 0, 0, 0.65)",
    },
    {
        id: "cinema-yellow",
        label: "电影黄字",
        description: "短剧影视常用暖黄字幕",
        fillColor: "#ffd84d",
        strokeColor: "#141414",
        strokeFactor: 1.15,
        boxFill: null,
        shadowColor: null,
    },
    {
        id: "dark-box",
        label: "黑底半透",
        description: "解说口播高对比黑底条",
        fillColor: "#ffffff",
        strokeColor: "transparent",
        strokeFactor: 0,
        boxFill: "rgba(0, 0, 0, 0.72)",
        shadowColor: null,
    },
    {
        id: "warm-orange",
        label: "活力橙边",
        description: "白字暖橙描边，短视频醒目",
        fillColor: "#ffffff",
        strokeColor: "#c2410c",
        strokeFactor: 1.35,
        boxFill: null,
        shadowColor: null,
    },
    {
        id: "minimal-shadow",
        label: "极简柔影",
        description: "细边轻影，适合纪实与 Vlog",
        fillColor: "#ffffff",
        strokeColor: "rgba(0, 0, 0, 0.45)",
        strokeFactor: 0.55,
        boxFill: null,
        shadowColor: "rgba(0, 0, 0, 0.75)",
    },
];

export const TIMELINE_SUBTITLE_POSITIONS: ReadonlyArray<{ value: SubtitlePosition; label: string }> = [
    { value: "bottom", label: "底部" },
    { value: "center", label: "居中" },
    { value: "top", label: "顶部" },
];

export const TIMELINE_SUBTITLE_SCALES: ReadonlyArray<{ value: TimelineSubtitleScale; label: string; factor: number }> = [
    { value: "sm", label: "小", factor: 0.84 },
    { value: "md", label: "标准", factor: 1.0 },
    { value: "lg", label: "大", factor: 1.2 },
];

const PRESET_MAP = new Map<TimelineSubtitlePresetId, TimelineSubtitlePresetSpec>(
    TIMELINE_SUBTITLE_PRESETS.map((item) => [item.id, item]),
);
const SCALE_MAP = new Map<TimelineSubtitleScale, number>(
    TIMELINE_SUBTITLE_SCALES.map((item) => [item.value, item.factor]),
);

export function resolveTimelineSubtitleStyle(style?: TimelineSubtitleOutputStyle | null): ResolvedTimelineSubtitleStyle {
    const presetSpec = (style?.preset && PRESET_MAP.get(style.preset)) || TIMELINE_SUBTITLE_PRESETS[0];
    const position: SubtitlePosition = style?.position === "top" || style?.position === "center" ? style.position : "bottom";
    const scale: TimelineSubtitleScale = style?.scale === "sm" || style?.scale === "lg" ? style.scale : "md";
    return {
        preset: presetSpec.id,
        position,
        scale,
        fontScale: SCALE_MAP.get(scale) ?? 1.0,
        fillColor: presetSpec.fillColor,
        strokeColor: presetSpec.strokeColor,
        strokeFactor: presetSpec.strokeFactor,
        boxFill: presetSpec.boxFill,
        shadowColor: presetSpec.shadowColor,
    };
}

/** 将时间线字幕输出样式同步到画布视频节点的字幕样式，保留节点的高亮与自动切分偏好。 */
export function applyTimelineSubtitleStyleToNodeStyle(
    base: SubtitleStyle | undefined,
    timelineStyle: TimelineSubtitleOutputStyle,
): SubtitleStyle {
    const defaults = createDefaultSubtitleStyle();
    const current = base ?? defaults;
    const resolved = resolveTimelineSubtitleStyle(timelineStyle);
    return {
        ...current,
        ...(timelineStyle.preset ? { color: resolved.fillColor } : {}),
        ...(timelineStyle.position ? { position: resolved.position } : {}),
        ...(timelineStyle.scale ? { fontSize: Math.round(defaults.fontSize * resolved.fontScale) } : {}),
    };
}
