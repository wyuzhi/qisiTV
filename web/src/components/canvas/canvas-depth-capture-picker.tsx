import { useState } from "react";
import { Select, type App } from "antd";

import type { SeedAudioToolMatch } from "@/lib/seed-audio-tools";

type ModalAPI = ReturnType<typeof App.useApp>["modal"];

export type DepthCaptureChoice =
    | { kind: "cloud"; tool: SeedAudioToolMatch }
    | { kind: "local" };

const LOCAL_DEPTH_OPTION = "__local_depth__";

function DepthCaptureToolPickerContent({
    tools,
    initialValue,
    onChange,
}: {
    tools: SeedAudioToolMatch[];
    initialValue: string;
    onChange: (value: string) => void;
}) {
    const [selected, setSelected] = useState(initialValue);
    return (
        <div className="space-y-2.5 pt-2 text-xs">
            <p className="leading-relaxed text-foreground/70">
                当前工作区配置了多个深度动作捕捉处理模型，请选择本次使用的渠道或切换为本机处理。
            </p>
            <Select
                className="w-full"
                aria-label="深度动作捕捉处理模型"
                value={selected}
                onChange={(val) => {
                    const next = String(val);
                    setSelected(next);
                    onChange(next);
                }}
                options={[
                    ...tools.map((tool) => ({
                        value: tool.modelOption,
                        label: `${tool.channelName} · ${tool.modelLabel} (${tool.isManagedBeefTV ? "官方算力" : "自定义渠道"})`,
                    })),
                    {
                        value: LOCAL_DEPTH_OPTION,
                        label: "本机免费处理（单段最多 15 秒，需本地组件）",
                    },
                ]}
            />
        </div>
    );
}

export async function confirmCloudDepthCaptureTool(
    modal: ModalAPI,
    tools: SeedAudioToolMatch[],
): Promise<DepthCaptureChoice | null> {
    if (!tools.length) return null;
    let selectedValue = tools[0].modelOption;
    return new Promise<DepthCaptureChoice | null>((resolve) => {
        modal.confirm({
            title: "选择深度动作捕捉模型",
            icon: null,
            okText: "开始捕捉",
            cancelText: "取消",
            content: (
                <DepthCaptureToolPickerContent
                    tools={tools}
                    initialValue={selectedValue}
                    onChange={(val) => {
                        selectedValue = val;
                    }}
                />
            ),
            onOk: () => {
                if (selectedValue === LOCAL_DEPTH_OPTION) {
                    resolve({ kind: "local" });
                    return;
                }
                const matched = tools.find((tool) => tool.modelOption === selectedValue) || tools[0];
                resolve({ kind: "cloud", tool: matched });
            },
            onCancel: () => resolve(null),
        });
    });
}
