import { Select } from "antd";

import type { canvasThemes } from "@/lib/canvas-theme";
import type { SeedAudioToolMatch } from "@/lib/seed-audio-tools";

type CanvasMediaToolModelFieldProps = {
    tools: SeedAudioToolMatch[];
    selectedModelOption: string;
    onSelectModelOption: (modelOption: string) => void;
    toolLabel: string;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
};

function toolSourceTag(tool: SeedAudioToolMatch): string {
    if (tool.isManagedBeefTV) return "官方算力";
    return "自定义渠道";
}

function toolDisplayLabel(tool: SeedAudioToolMatch): string {
    return `${tool.channelName} · ${tool.modelLabel}`;
}

export function CanvasMediaToolModelField({
    tools,
    selectedModelOption,
    onSelectModelOption,
    toolLabel,
    theme,
}: CanvasMediaToolModelFieldProps) {
    if (tools.length === 0) {
        return (
            <div
                className="rounded-[var(--r-md)] border px-3 py-2.5 text-xs leading-relaxed"
                style={{ borderColor: theme.node.edge, color: theme.node.muted }}
            >
                当前还没有可用的{toolLabel}模型：请在「设置 → 模型服务」中同步官方算力模型目录，或配置支持该功能的自定义渠道 / 协议插件。
            </div>
        );
    }

    const active = tools.find((item) => item.modelOption === selectedModelOption) || tools[0];

    if (tools.length === 1) {
        return (
            <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">处理模型</span>
                    <span style={{ color: theme.node.muted }}>{toolSourceTag(active)}</span>
                </div>
                <div
                    className="flex items-center justify-between gap-2 rounded-[var(--r-md)] border px-3 py-2 text-xs"
                    style={{ borderColor: theme.node.edge, background: theme.node.panel, color: theme.node.text }}
                >
                    <span className="truncate font-medium" title={toolDisplayLabel(active)}>
                        {toolDisplayLabel(active)}
                    </span>
                    <span className="shrink-0 font-mono text-[11px]" style={{ color: theme.node.muted }}>
                        {active.modelId}
                    </span>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
                <span className="font-medium">处理模型</span>
                <span style={{ color: theme.node.muted }}>{toolSourceTag(active)}</span>
            </div>
            <Select
                className="w-full"
                aria-label="处理模型"
                value={active.modelOption}
                onChange={(val) => onSelectModelOption(String(val))}
                options={tools.map((item) => ({
                    value: item.modelOption,
                    label: `${toolDisplayLabel(item)} (${toolSourceTag(item)})`,
                }))}
            />
        </div>
    );
}
