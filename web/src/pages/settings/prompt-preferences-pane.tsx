import { App, Button, Input, Skeleton, Tabs } from "antd";
import { RotateCcw, Save, ShieldCheck, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { PromptCodeEditor } from "@/components/prompt/prompt-code-editor";
import { StatusBadge } from "@/components/ui/base/badges";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Select } from "@/components/ui/base/select";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import {
    getDefaultReversePrompt,
    getEffectiveReversePrompt,
    hasCustomReversePrompt,
    onReversePromptPreferenceChange,
} from "@/lib/reverse-prompt-preference";
import {
    listUserPromptPreferences,
    resetUserPromptCustomization,
    updateUserPromptCustomization,
    type UserPromptCustomization,
    type UserPromptPreference,
} from "@/services/api/prompt-preferences";
import { DesktopUpdateSaveInProgressError, registerDesktopUpdatePreparation } from "@/services/desktop-update-preparation";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";

type CustomizationMode = UserPromptCustomization["mode"];

const modeOptions = [
    { label: "跟随平台", value: "inherit" },
    { label: "追加要求", value: "append" },
    { label: "高级改写", value: "rewrite" },
];

export function PromptPreferencesPane() {
    const { message, modal } = App.useApp();
    const [preferences, setPreferences] = useState<UserPromptPreference[]>([]);
    const [selectedOperation, setSelectedOperation] = useState("");
    const [mode, setMode] = useState<CustomizationMode>("inherit");
    const [appendContent, setAppendContent] = useState("");
    const [rewriteContent, setRewriteContent] = useState("");
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    const [savedImageReverse, setSavedImageReverse] = useState(() => getEffectiveReversePrompt("image"));
    const [savedVideoReverse, setSavedVideoReverse] = useState(() => getEffectiveReversePrompt("video"));
    const [imageReverseDraft, setImageReverseDraft] = useState(() => getEffectiveReversePrompt("image"));
    const [videoReverseDraft, setVideoReverseDraft] = useState(() => getEffectiveReversePrompt("video"));
    const [hasCustomImageReverse, setHasCustomImageReverse] = useState(() => hasCustomReversePrompt("image"));
    const [hasCustomVideoReverse, setHasCustomVideoReverse] = useState(() => hasCustomReversePrompt("video"));

    const pendingWrites = useRef(0);
    const dirtyRef = useRef(false);
    const [loadError, setLoadError] = useState("");
    const requestIdRef = useRef(0);

    useEffect(
        () =>
            onReversePromptPreferenceChange(() => {
                const nextImage = getEffectiveReversePrompt("image");
                const nextVideo = getEffectiveReversePrompt("video");
                setSavedImageReverse(nextImage);
                setSavedVideoReverse(nextVideo);
                setImageReverseDraft(nextImage);
                setVideoReverseDraft(nextVideo);
                setHasCustomImageReverse(hasCustomReversePrompt("image"));
                setHasCustomVideoReverse(hasCustomReversePrompt("video"));
            }),
        [],
    );

    const reload = async (preferredOperation?: string) => {
        const reqId = ++requestIdRef.current;
        setLoading(true);
        setLoadError("");
        try {
            const result = await listUserPromptPreferences();
            if (reqId !== requestIdRef.current) return;
            setPreferences(result.preferences);
            setSelectedOperation((current) => preferredOperation || current || result.preferences[0]?.definition.operation || "");
        } catch (error) {
            if (reqId !== requestIdRef.current) return;
            const msg = error instanceof Error ? error.message : "读取提示词偏好失败";
            setLoadError(msg);
            message.error(msg);
        } finally {
            if (reqId === requestIdRef.current) {
                setLoading(false);
            }
        }
    };

    useEffect(() => {
        void reload();
    }, []);

    const selected = useMemo(() => preferences.find((item) => item.definition.operation === selectedOperation), [preferences, selectedOperation]);
    const savedMode = selected?.customization?.mode || "inherit";
    const savedAppendContent = savedMode === "append" ? selected?.customization?.content || "" : "";
    const savedRewriteContent = savedMode === "rewrite" ? selected?.customization?.content || "" : selected?.template?.content || "";
    const activeContent = mode === "append" ? appendContent : mode === "rewrite" ? rewriteContent : "";
    const savedActiveContent = savedMode === "append" ? savedAppendContent : savedMode === "rewrite" ? savedRewriteContent : "";
    const templateDirty = Boolean(selected) && (mode !== savedMode || activeContent !== savedActiveContent);
    const reverseDirty = imageReverseDraft.trim() !== savedImageReverse.trim() || videoReverseDraft.trim() !== savedVideoReverse.trim();
    const anyDirty = templateDirty || reverseDirty;
    dirtyRef.current = anyDirty;

    useEffect(
        () =>
            registerDesktopUpdatePreparation(
                () => {
                    if (pendingWrites.current > 0) throw new DesktopUpdateSaveInProgressError();
                    if (dirtyRef.current) throw new Error("请先保存或放弃提示词设置中的改动。");
                },
                () => pendingWrites.current > 0,
            ),
        [],
    );

    const restoreDraft = (preference = selected) => {
        const customization = preference?.customization;
        setMode(customization?.mode || "inherit");
        setAppendContent(customization?.mode === "append" ? customization.content : "");
        setRewriteContent(customization?.mode === "rewrite" ? customization.content : preference?.template?.content || "");
    };

    useEffect(() => {
        restoreDraft(selected);
    }, [selected]);

    useEffect(() => {
        if (!anyDirty) return undefined;
        const preventUnload = (event: BeforeUnloadEvent) => event.preventDefault();
        window.addEventListener("beforeunload", preventUnload);
        return () => {
            window.removeEventListener("beforeunload", preventUnload);
        };
    }, [anyDirty]);

    const saveReversePrompts = async () => {
        if (!imageReverseDraft.trim() || !videoReverseDraft.trim()) {
            message.warning("请填写图片反推指令与视频反推指令内容");
            return;
        }
        const trimmedImage = imageReverseDraft.trim();
        const trimmedVideo = videoReverseDraft.trim();
        const saved = await useWorkspaceSettingsStore.getState().updateSettings({
            imageReversePrompt: trimmedImage,
            videoReversePrompt: trimmedVideo,
        });
        if (!saved) {
            message.error("保存默认反推指令失败，请重试");
            return;
        }
        const nextImage = getEffectiveReversePrompt("image");
        const nextVideo = getEffectiveReversePrompt("video");
        setSavedImageReverse(nextImage);
        setSavedVideoReverse(nextVideo);
        setImageReverseDraft(nextImage);
        setVideoReverseDraft(nextVideo);
        setHasCustomImageReverse(hasCustomReversePrompt("image"));
        setHasCustomVideoReverse(hasCustomReversePrompt("video"));
        message.success("默认反推指令已保存");
    };

    const resetReversePrompts = async () => {
        const saved = await useWorkspaceSettingsStore.getState().updateSettings({
            imageReversePrompt: "",
            videoReversePrompt: "",
        });
        if (!saved) {
            message.error("恢复默认反推指令失败，请重试");
            return;
        }
        const defaultImage = getDefaultReversePrompt("image");
        const defaultVideo = getDefaultReversePrompt("video");
        setSavedImageReverse(defaultImage);
        setSavedVideoReverse(defaultVideo);
        setImageReverseDraft(defaultImage);
        setVideoReverseDraft(defaultVideo);
        setHasCustomImageReverse(false);
        setHasCustomVideoReverse(false);
        message.success("已恢复默认反推指令");
    };

    const selectOperation = (operation: string) => {
        if (operation === selectedOperation) return;
        if (!templateDirty) {
            setSelectedOperation(operation);
            return;
        }
        modal.confirm({
            title: "切换模板并放弃修改？",
            content: "当前模板还有未保存内容。切换后这些修改将丢失。",
            okText: "放弃并切换",
            cancelText: "继续编辑",
            okButtonProps: { danger: true },
            onOk: () => setSelectedOperation(operation),
        });
    };

    const save = async () => {
        if (!selected) return;
        const content = mode === "append" ? appendContent : mode === "rewrite" ? rewriteContent : "";
        if (mode !== "inherit" && !content.trim()) {
            message.warning("请填写个人提示词内容");
            return;
        }
        pendingWrites.current += 1;
        setSaving(true);
        try {
            await updateUserPromptCustomization(selected.definition.operation, { mode, content });
            await reload(selected.definition.operation);
            message.success("提示词偏好已保存");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存提示词偏好失败");
        } finally {
            pendingWrites.current -= 1;
            setSaving(pendingWrites.current > 0);
        }
    };

    const reset = () => {
        if (!selected) return;
        modal.confirm({
            title: "恢复平台模板？",
            content: `将删除“${selected.definition.label}”的个人定制，后续自动跟随平台版本。`,
            okText: "恢复平台模板",
            cancelText: "取消",
            onOk: async () => {
                pendingWrites.current += 1;
                setSaving(true);
                try {
                    await resetUserPromptCustomization(selected.definition.operation);
                    await reload(selected.definition.operation);
                    message.success("已恢复平台模板");
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "恢复平台模板失败");
                } finally {
                    pendingWrites.current -= 1;
                    setSaving(pendingWrites.current > 0);
                }
            },
        });
    };

    const hasAnyCustomReverse = hasCustomImageReverse || hasCustomVideoReverse;

    return (
        <div className="flex min-h-full flex-col gap-6">
            <section className="settings-section space-y-4" aria-label="默认反推指令">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-base font-medium">默认反推指令</h2>
                            {reverseDirty ? <StatusBadge variant="filled" tone="warning" label="未保存" /> : null}
                        </div>
                        <p className="mt-1 text-xs leading-5 text-foreground/60">
                            在画布对图片或视频执行反推提示词时，自动填入下方的默认任务说明。
                        </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-2">
                        <Button
                            icon={<RotateCcw className="size-4" />}
                            disabled={!hasAnyCustomReverse && !reverseDirty}
                            onClick={() => void resetReversePrompts()}
                        >
                            恢复默认指令
                        </Button>
                        <Button
                            type="primary"
                            icon={<Save className="size-4" />}
                            disabled={!reverseDirty}
                            onClick={() => void saveReversePrompts()}
                        >
                            保存反推指令
                        </Button>
                    </div>
                </div>
                <div className="grid gap-4 lg:grid-cols-2">
                    <div className="min-w-0 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                            <label htmlFor="reverse-prompt-image-input" className="text-xs font-medium text-foreground/80">
                                图片反推指令
                            </label>
                            {hasCustomImageReverse ? <StatusBadge variant="filled" tone="neutral" label="已自定义" /> : null}
                        </div>
                        <Input.TextArea
                            id="reverse-prompt-image-input"
                            aria-label="图片反推指令"
                            rows={6}
                            maxLength={4000}
                            value={imageReverseDraft}
                            placeholder={getDefaultReversePrompt("image")}
                            onChange={(event) => setImageReverseDraft(event.target.value)}
                        />
                    </div>
                    <div className="min-w-0 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                            <label htmlFor="reverse-prompt-video-input" className="text-xs font-medium text-foreground/80">
                                视频反推指令
                            </label>
                            {hasCustomVideoReverse ? <StatusBadge variant="filled" tone="neutral" label="已自定义" /> : null}
                        </div>
                        <Input.TextArea
                            id="reverse-prompt-video-input"
                            aria-label="视频反推指令"
                            rows={6}
                            maxLength={4000}
                            value={videoReverseDraft}
                            placeholder={getDefaultReversePrompt("video")}
                            onChange={(event) => setVideoReverseDraft(event.target.value)}
                        />
                    </div>
                </div>
            </section>

            {loading && preferences.length === 0 ? (
                <Skeleton active paragraph={{ rows: 8 }} />
            ) : loadError && preferences.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 py-12">
                    <Callout tone="error" title="加载提示词偏好失败">{loadError}</Callout>
                    <Button icon={<RotateCcw className="size-4" />} onClick={() => void reload()}>重试</Button>
                </div>
            ) : !selected ? (
                <EmptyState title="暂无可配置的提示词模板" />
            ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                    <header className="shrink-0 pb-4">
                        <div className="flex flex-wrap items-end justify-between gap-4">
                            <div className="min-w-0 flex-1">
                                <label className="mb-2 block text-xs font-medium text-foreground/55">提示词模板</label>
                                <Select
                                    ariaLabel="提示词模板"
                                    className="w-full max-w-md"
                                    value={selectedOperation}
                                    onChange={selectOperation}
                                    options={preferences.map((item) => ({
                                        value: item.definition.operation,
                                        label: `${item.definition.category} · ${item.definition.label}${item.customization && item.customization.mode !== "inherit" ? " · 已定制" : ""}`,
                                    }))}
                                />
                            </div>
                            <div className="flex shrink-0 flex-wrap gap-2">
                                <Button icon={<Undo2 className="size-4" />} disabled={!templateDirty || saving} onClick={() => restoreDraft()}>撤销修改</Button>
                                <Button icon={<RotateCcw className="size-4" />} disabled={!selected.customization || saving} onClick={reset}>恢复平台</Button>
                                <Button type="primary" icon={<Save className="size-4" />} loading={saving} disabled={!templateDirty} onClick={() => void save()}>保存更改</Button>
                            </div>
                        </div>

                        <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                    <h2 className="text-base font-semibold">{selected.definition.label}</h2>
                                    <StatusBadge variant="filled" tone="neutral" label={`平台 v${selected.template?.version || "--"}`} />
                                    <StatusBadge variant="filled" tone="neutral" label={selected.definition.outputType === "json" ? selected.definition.schemaKey || "JSON" : "文本"} />
                                    {templateDirty ? <StatusBadge variant="filled" tone="warning" label="未保存" /> : null}
                                </div>
                                <p className="mt-1 text-xs leading-5 text-foreground/55">{selected.definition.description}</p>
                            </div>
                            <SegmentedControl value={mode} options={modeOptions} onChange={(value) => setMode(value as CustomizationMode)} />
                        </div>
                    </header>

                    {selected.outdated ? <Callout className="mt-4" tone="warning" title="平台模板已更新">当前高级改写基于旧版本。可以保留现有改写，或恢复平台后再基于新版本调整。</Callout> : null}

                    <div className="grid min-h-0 flex-1 gap-4 pt-4 lg:grid-cols-3">
                        <section className="flex min-h-0 flex-col lg:col-span-2">
                            <div className="mb-3 shrink-0">
                                <h3 className="text-sm font-semibold">{mode === "inherit" ? "当前平台模板" : mode === "append" ? "追加个人要求" : "改写创作策略"}</h3>
                                <p className="mt-1 text-xs leading-5 text-foreground/50">
                                    {mode === "inherit" ? "平台升级后自动使用新版本。" : mode === "append" ? "内容追加在平台策略之后，仍会自动继承平台升级。" : "只替换创作策略；动态项目数据和输出契约仍由服务端强制注入。"}
                                </p>
                            </div>
                            {mode === "append" ? (
                                <Input.TextArea
                                    className="min-h-96 resize-none"
                                    value={appendContent}
                                    maxLength={12000}
                                    showCount
                                    placeholder="例如：仙侠项目采用明亮、宏大、高清的休闲剧质感；避免阴森恐怖色调，人物表演自然、轻松。"
                                    onChange={(event) => setAppendContent(event.target.value)}
                                />
                            ) : (
                                <div className="min-h-96 flex-1 overflow-hidden rounded-md bg-surface-active">
                                    <PromptCodeEditor
                                        value={mode === "inherit" ? (selected.template?.content || "当前没有启用的平台模板") : rewriteContent}
                                        readOnly={mode === "inherit"}
                                        ariaLabel={mode === "inherit" ? "平台提示词模板" : "个人提示词改写"}
                                        onChange={mode === "rewrite" ? setRewriteContent : undefined}
                                    />
                                </div>
                            )}
                        </section>

                        <aside className="min-h-0 pt-4 lg:pl-6 lg:pt-0">
                            <Tabs
                                size="small"
                                items={[
                                    {
                                        key: "baseline",
                                        label: "平台基线",
                                        children: <pre className="thin-scrollbar max-h-96 overflow-auto whitespace-pre-wrap text-xs leading-6 text-foreground/65">{selected.template?.content || "当前没有启用的平台模板"}</pre>,
                                    },
                                    {
                                        key: "contract",
                                        label: "输出契约",
                                        children: <div><div className="mb-3 flex items-center gap-2 text-xs font-medium"><ShieldCheck className="size-4" />服务端只读</div><pre className="thin-scrollbar max-h-96 overflow-auto whitespace-pre-wrap text-xs leading-6 text-foreground/65">{selected.definition.outputContract}</pre></div>,
                                    },
                                    {
                                        key: "preview",
                                        label: "最终结构",
                                        children: (
                                            <div className="space-y-5 text-xs leading-6">
                                                <section>
                                                    <div className="mb-2 font-medium text-foreground/80">创作策略</div>
                                                    <pre className="thin-scrollbar max-h-64 overflow-auto whitespace-pre-wrap text-foreground/65">
                                                        {(mode === "inherit"
                                                            ? selected.template?.content || "当前没有启用的平台模板"
                                                            : mode === "append"
                                                              ? `${selected.template?.content || "当前没有启用的平台模板"}\n\n【用户个性化创作要求】\n${appendContent}`
                                                              : rewriteContent) || "尚未填写"}
                                                    </pre>
                                                </section>
                                                <section>
                                                    <div className="mb-2 font-medium text-foreground/80">运行时强制追加</div>
                                                    <p className="text-foreground/55">当前剧情、项目画风、当前角色版本、画布资产与受保护输出契约。</p>
                                                </section>
                                            </div>
                                        ),
                                    },
                                ]}
                            />
                        </aside>
                    </div>
                </div>
            )}
        </div>
    );
}
