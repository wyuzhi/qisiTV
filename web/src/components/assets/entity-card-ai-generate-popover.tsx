import { App, Button, Checkbox, Input, Popover, Segmented, Select } from "antd";
import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { buildEntityCardGeneratePrompt, type EntityCardGeneratePreset } from "@/lib/entity-card";
import { runBackendGenerationTask } from "@/services/api/generation-task";
import { cancelGenerationTask } from "@/services/api/task-center";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { EntityCategory, EntityRepresentation } from "@/stores/asset-types";
import { resolveCompatibleModel } from "@/lib/model-selection";
import { modelOptionLabel, selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";

type Props = {
    category: EntityCategory;
    title: string;
    definition: Record<string, string>;
    primaryRep: EntityRepresentation | null;
    disabled: boolean;
    projectId?: string;
    onGenerated: (rep: {
        storageKey?: string;
        url?: string;
        resourceId?: string;
        width?: number;
        height?: number;
        role: string;
        label: string;
    }) => void;
};

export function entityCardAiGenerateRoleAndLabel(
    category: EntityCategory,
    preset: EntityCardGeneratePreset,
): { role: string; label: string } {
    if (preset === "turnaround") {
        if (category === "character") return { role: "turnaround_sheet", label: "AI 三视图" };
        if (category === "environment") return { role: "angle", label: "AI 多机位设定" };
        return { role: "angle", label: "AI 多角度设定" };
    }
    return { role: "primary", label: category === "character" ? "AI 定妆主图" : "AI 主体参考图" };
}

export function EntityCardAiGeneratePopover({
    category,
    title,
    definition,
    primaryRep,
    disabled,
    projectId,
    onGenerated,
}: Props) {
    const { message } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const [open, setOpen] = useState(false);
    const [preset, setPreset] = useState<EntityCardGeneratePreset>("portrait");
    const [promptDraft, setPromptDraft] = useState("");
    const [promptTouched, setPromptTouched] = useState(false);
    const [usePrimaryRef, setUsePrimaryRef] = useState(true);
    const [generating, setGenerating] = useState(false);
    const [stageText, setStageText] = useState("");
    const [selectedModel, setSelectedModel] = useState<string>("");
    const controllerRef = useRef<AbortController | null>(null);
    const activeTaskIdRef = useRef<string | null>(null);

    const suggestedPrompt = useMemo(
        () => buildEntityCardGeneratePrompt(category, title, definition, preset),
        [category, definition, preset, title],
    );

    useEffect(() => {
        if (!promptTouched) setPromptDraft(suggestedPrompt);
    }, [promptTouched, suggestedPrompt]);

    useEffect(() => {
        return () => {
            const taskId = activeTaskIdRef.current;
            activeTaskIdRef.current = null;
            if (taskId) void cancelGenerationTask(taskId).catch(() => undefined);
            controllerRef.current?.abort();
        };
    }, []);

    const imageModelCandidates = useMemo(
        () => selectableModelsByCapability(effectiveConfig, "image"),
        [effectiveConfig],
    );

    const defaultImageModel = useMemo(() => {
        const preferred = effectiveConfig.imageModel || effectiveConfig.model || "";
        const resolved = resolveCompatibleModel(effectiveConfig, preferred, { capability: "image" });
        if (resolved && imageModelCandidates.includes(resolved)) {
            return resolved;
        }
        return imageModelCandidates[0] || "";
    }, [effectiveConfig, imageModelCandidates]);

    const activeImageModel = useMemo(() => {
        if (selectedModel && imageModelCandidates.includes(selectedModel)) {
            return selectedModel;
        }
        return defaultImageModel;
    }, [defaultImageModel, imageModelCandidates, selectedModel]);

    const imageModelOptions = useMemo(
        () => imageModelCandidates.map((value) => ({
            value,
            label: modelOptionLabel(effectiveConfig, value),
        })),
        [effectiveConfig, imageModelCandidates],
    );

    const handleOpenChange = (nextOpen: boolean) => {
        if (generating && !nextOpen) return;
        setOpen(nextOpen);
        if (nextOpen) {
            setPromptTouched(false);
            setPromptDraft(suggestedPrompt);
            setUsePrimaryRef(Boolean(primaryRep));
            setStageText("");
        }
    };

    const handleCancel = () => {
        const taskId = activeTaskIdRef.current;
        activeTaskIdRef.current = null;
        if (taskId) {
            void cancelGenerationTask(taskId).catch(() => undefined);
        }
        controllerRef.current?.abort();
        controllerRef.current = null;
        setGenerating(false);
        setStageText("");
    };

    const handleGenerate = async () => {
        const finalPrompt = (promptDraft || suggestedPrompt).trim();
        if (!finalPrompt) {
            message.warning("请先填写主体外观或描述，或输入生成提示词");
            return;
        }
        if (!activeImageModel) {
            message.warning("当前未配置可用生图模型，请先在设置中连接 BeefTV 或配置渠道");
            return;
        }
        const controller = new AbortController();
        controllerRef.current = controller;
        activeTaskIdRef.current = null;
        setGenerating(true);
        setStageText("正在提交生图任务…");
        try {
            const aspectRatio = preset === "turnaround"
                ? "16:9"
                : category === "character"
                    ? "9:16"
                    : category === "environment"
                        ? "16:9"
                        : "1:1";
            const referenceImages: ReferenceImage[] = [];
            if (usePrimaryRef && primaryRep && (primaryRep.storageKey || primaryRep.url)) {
                referenceImages.push({
                    id: primaryRep.id,
                    name: primaryRep.label || title || "主参考图",
                    dataUrl: primaryRep.url || "",
                    storageKey: primaryRep.storageKey,
                    type: "image/png",
                });
            }
            const result = await runBackendGenerationTask({
                projectId: projectId || undefined,
                mode: "image",
                prompt: finalPrompt,
                config: {
                    ...effectiveConfig,
                    model: activeImageModel,
                    imageModel: activeImageModel,
                    size: aspectRatio,
                    count: "1",
                },
                referenceImages,
                signal: controller.signal,
                // Keep distinct from legacy operation="character_turnaround" so
                // unified EntityAssets are not routed into legacy project_characters.
                metadata: { source: "entity-card-generate" },
                onTaskUpdate: (task) => {
                    if (task.id) activeTaskIdRef.current = task.id;
                    if (task.stage) setStageText(task.stage);
                },
            });
            activeTaskIdRef.current = null;
            const generated = result.images?.[0];
            if (!generated || (!generated.storageKey && !generated.url && !generated.dataUrl)) {
                throw new Error("模型未返回图片结果");
            }
            const resourceId = resourceIdFromStorageKey(generated.storageKey);
            const { role, label } = entityCardAiGenerateRoleAndLabel(category, preset);
            onGenerated({
                resourceId,
                storageKey: generated.storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined),
                url: resourceId ? resourceFileUrl(resourceId) : (generated.url || generated.dataUrl),
                width: generated.width,
                height: generated.height,
                role,
                label,
            });
            message.success(`${label}已生成并加入参考图`);
            setOpen(false);
        } catch (error) {
            if (!controller.signal.aborted) {
                message.error(error instanceof Error ? error.message : "AI 生成参考图失败");
            }
        } finally {
            controllerRef.current = null;
            setGenerating(false);
            setStageText("");
        }
    };

    const portraitLabel = category === "character" ? "定妆主图" : "主体定妆图";
    const turnaroundLabel = category === "environment" ? "多机位设定" : "三视图";

    return (
        <Popover
            open={open}
            onOpenChange={handleOpenChange}
            trigger="click"
            placement="bottomRight"
            content={
                <div className="w-80 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                        <span className="shrink-0 font-medium text-foreground">AI 一键生成参考图</span>
                    </div>
                    {imageModelOptions.length > 0 ? (
                        <Select
                            size="small"
                            showSearch
                            optionFilterProp="label"
                            disabled={generating}
                            value={activeImageModel || undefined}
                            options={imageModelOptions}
                            onChange={(next) => setSelectedModel(next)}
                            aria-label="选择生图模型"
                            placeholder="选择生图模型"
                            className="w-full"
                            popupMatchSelectWidth={false}
                        />
                    ) : null}
                    <Segmented
                        size="small"
                        block
                        disabled={generating}
                        value={preset}
                        onChange={(next) => {
                            setPreset(next as EntityCardGeneratePreset);
                            setPromptTouched(false);
                        }}
                        options={[
                            { label: portraitLabel, value: "portrait" },
                            { label: turnaroundLabel, value: "turnaround" },
                        ]}
                    />
                    <Input.TextArea
                        rows={4}
                        size="small"
                        disabled={generating}
                        value={promptDraft}
                        onChange={(event) => {
                            setPromptTouched(true);
                            setPromptDraft(event.target.value);
                        }}
                        placeholder="自动根据当前主体设定生成提示词，可直接微调"
                    />
                    {primaryRep ? (
                        <Checkbox
                            checked={usePrimaryRef}
                            disabled={generating}
                            onChange={(event) => setUsePrimaryRef(event.target.checked)}
                        >
                            <span className="text-xs">参考当前主图（保持同一外观/服装）</span>
                        </Checkbox>
                    ) : null}
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="truncate text-[11px] text-[var(--user-ink-muted)]">
                            {stageText || "生成后自动加入左侧参考图列表"}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                            {generating ? (
                                <Button size="small" onClick={handleCancel}>取消</Button>
                            ) : null}
                            <Button
                                size="small"
                                type="primary"
                                icon={<Sparkles className="size-3.5" />}
                                loading={generating}
                                disabled={!activeImageModel}
                                onClick={() => void handleGenerate()}
                            >
                                {generating ? "生成中" : "开始生成"}
                            </Button>
                        </div>
                    </div>
                </div>
            }
        >
            <Button
                size="small"
                type="primary"
                ghost
                disabled={disabled}
                icon={<Sparkles className="size-3.5" />}
            >
                AI 出图
            </Button>
        </Popover>
    );
}
