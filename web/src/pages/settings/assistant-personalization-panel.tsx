import { App, Button, Input, Skeleton } from "antd";
import { FolderOpen, Pencil, Plus, RefreshCw, Save, Terminal, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { StatusBadge } from "@/components/ui/base/badges";
import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import {
    deleteAssistantPromptTemplate,
    getAssistantPersonalization,
    saveAssistantInstructions,
    saveAssistantPromptTemplate,
    type AssistantPersonalizationSnapshot,
    type AssistantPromptTemplate,
} from "@/services/api/assistant-personalization";
import { isAssistantSettingsUnavailableError } from "@/services/api/assistant-settings";
import { ApiError } from "@/services/api/request";
import { getDesktopAppBinding } from "@/services/desktop-runtime";
import { DesktopUpdateSaveInProgressError, registerDesktopUpdatePreparation } from "@/services/desktop-update-preparation";

const PROMPT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function AssistantPersonalizationPanel() {
    const { message, modal } = App.useApp();
    const [snapshot, setSnapshot] = useState<AssistantPersonalizationSnapshot | null>(null);
    const [instructionsDraft, setInstructionsDraft] = useState("");
    const [loading, setLoading] = useState(true);
    const [unavailable, setUnavailable] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [savingInstructions, setSavingInstructions] = useState(false);

    const [editorOpen, setEditorOpen] = useState(false);
    const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
    const [promptNameDraft, setPromptNameDraft] = useState("");
    const [promptDescDraft, setPromptDescDraft] = useState("");
    const [promptContentDraft, setPromptContentDraft] = useState("");
    const [savingPrompt, setSavingPrompt] = useState(false);

    const requestIdRef = useRef(0);
    const mountedRef = useRef(true);
    const pendingWritesRef = useRef(0);
    const dirtyRef = useRef(false);
    const desktopBinding = getDesktopAppBinding();
    const canOpenFolder = Boolean(desktopBinding?.OpenAssistantPersonalizationDirectory);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const applySnapshot = useCallback((next: AssistantPersonalizationSnapshot) => {
        setSnapshot(next);
        setInstructionsDraft(next.instructions || "");
    }, []);

    const reload = useCallback(async () => {
        const reqId = ++requestIdRef.current;
        setLoading(true);
        setLoadError("");
        try {
            const data = await getAssistantPersonalization();
            if (!mountedRef.current || reqId !== requestIdRef.current) return;
            setUnavailable(false);
            applySnapshot(data);
        } catch (error) {
            if (!mountedRef.current || reqId !== requestIdRef.current) return;
            if (isAssistantSettingsUnavailableError(error) || (error instanceof ApiError && error.status === 404)) {
                setUnavailable(true);
                return;
            }
            const msg = error instanceof Error ? error.message : "读取创作助手个性化设置失败";
            setLoadError(msg);
        } finally {
            if (mountedRef.current && reqId === requestIdRef.current) {
                setLoading(false);
            }
        }
    }, [applySnapshot]);

    useEffect(() => {
        void reload();
    }, [reload]);

    const savedInstructions = snapshot?.instructions || "";
    const instructionsLocked = Boolean(snapshot?.instructionsTruncated || snapshot?.instructionsError);
    const instructionsDirty = !instructionsLocked && instructionsDraft !== savedInstructions;
    const instructionsBytes = useMemo(() => new TextEncoder().encode(instructionsDraft).length, [instructionsDraft]);
    const maxInstructionsBytes = snapshot?.instructionsMaxBytes || 16 * 1024;
    const instructionsOverLimit = instructionsBytes > maxInstructionsBytes;
    const editingPrompt = editingOriginalName
        ? (snapshot?.prompts || []).find((item) => item.name === editingOriginalName) || null
        : null;
    const hasUnsavedPromptDraft = editorOpen && (
        editingPrompt
            ? promptDescDraft !== (editingPrompt.description || "") || promptContentDraft !== (editingPrompt.content || "")
            : Boolean(promptNameDraft.trim() || promptDescDraft.trim() || promptContentDraft.trim())
    );
    dirtyRef.current = !unavailable && !loadError && (instructionsDirty || hasUnsavedPromptDraft);

    useEffect(
        () =>
            registerDesktopUpdatePreparation(
                () => {
                    if (pendingWritesRef.current > 0) throw new DesktopUpdateSaveInProgressError();
                    if (dirtyRef.current) throw new Error("请先保存或放弃提示词偏好中的改动。");
                },
                () => pendingWritesRef.current > 0,
            ),
        [],
    );

    useEffect(() => {
        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            if (!dirtyRef.current && pendingWritesRef.current === 0) return;
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, []);

    const handleSaveInstructions = async () => {
        if (instructionsLocked || instructionsOverLimit || savingInstructions) return;
        pendingWritesRef.current += 1;
        setSavingInstructions(true);
        try {
            const next = await saveAssistantInstructions(instructionsDraft);
            if (!mountedRef.current) return;
            applySnapshot(next);
            message.success(instructionsDraft.trim() ? "助手个性化说明已保存" : "已清空助手个性化说明");
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "保存个性化说明失败");
            }
        } finally {
            pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
            if (mountedRef.current) setSavingInstructions(false);
        }
    };

    const handleClearInstructions = () => {
        if (instructionsLocked || (!savedInstructions && !instructionsDraft)) return;
        modal.confirm({
            title: "清空助手个性化说明？",
            content: "将清空本地 assistant/AGENTS.md，后续创作助手仅按默认方式回复。",
            okText: "清空",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                pendingWritesRef.current += 1;
                setSavingInstructions(true);
                try {
                    const next = await saveAssistantInstructions("");
                    if (!mountedRef.current) return;
                    applySnapshot(next);
                    message.success("已清空助手个性化说明");
                } catch (error) {
                    if (mountedRef.current) {
                        message.error(error instanceof Error ? error.message : "清空失败");
                    }
                } finally {
                    pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
                    if (mountedRef.current) setSavingInstructions(false);
                }
            },
        });
    };

    const handleOpenFolder = async () => {
        if (!desktopBinding?.OpenAssistantPersonalizationDirectory) return;
        try {
            await desktopBinding.OpenAssistantPersonalizationDirectory();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "无法打开个性化配置文件夹");
        }
    };

    const openCreatePrompt = () => {
        setEditingOriginalName(null);
        setPromptNameDraft("");
        setPromptDescDraft("");
        setPromptContentDraft("");
        setEditorOpen(true);
    };

    const openEditPrompt = (item: AssistantPromptTemplate) => {
        if (item.truncated) {
            message.warning(`本地 ${item.name}.md 超过 32 KB 上限，请先打开配置文件夹精简后再刷新编辑。`);
            return;
        }
        setEditingOriginalName(item.name);
        setPromptNameDraft(item.name);
        setPromptDescDraft(item.description || "");
        setPromptContentDraft(item.content || "");
        setEditorOpen(true);
    };

    const prompts = snapshot?.prompts || [];
    const normalizedPromptSlug = promptNameDraft.trim().toLowerCase().replace(/^\/+/, "");
    const promptSlugValid = PROMPT_SLUG_RE.test(normalizedPromptSlug) && normalizedPromptSlug !== "skill";
    const duplicateCreateConflict = !editingOriginalName && Boolean(normalizedPromptSlug) && prompts.some(
        (item) => item.name.toLowerCase() === normalizedPromptSlug,
    );

    const handleSavePrompt = async () => {
        if (!promptSlugValid) {
            message.warning("指令名称仅支持小写字母、数字、- 和 _，且需以字母或数字开头");
            return;
        }
        if (duplicateCreateConflict) {
            message.warning(`快捷指令 /${normalizedPromptSlug} 已存在，请换一个名称或直接编辑已有指令`);
            return;
        }
        if (!promptContentDraft.trim()) {
            message.warning("请填写快捷指令的提示词内容");
            return;
        }
        pendingWritesRef.current += 1;
        setSavingPrompt(true);
        try {
            const next = await saveAssistantPromptTemplate(normalizedPromptSlug, {
                description: promptDescDraft.trim(),
                content: promptContentDraft,
                overwrite: Boolean(editingOriginalName),
            });
            if (!mountedRef.current) return;
            setSnapshot(next);
            setEditorOpen(false);
            message.success(`快捷指令 /${normalizedPromptSlug} 已保存`);
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "保存快捷指令失败");
            }
        } finally {
            pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
            if (mountedRef.current) setSavingPrompt(false);
        }
    };

    const handleDeletePrompt = (item: AssistantPromptTemplate) => {
        modal.confirm({
            title: `删除快捷指令 /${item.name}？`,
            content: `将删除本地 assistant/prompts/${item.name}.md，删除后无法恢复。`,
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                pendingWritesRef.current += 1;
                try {
                    const next = await deleteAssistantPromptTemplate(item.name);
                    if (!mountedRef.current) return;
                    setSnapshot(next);
                    message.success(`已删除 /${item.name}`);
                } catch (error) {
                    if (mountedRef.current) {
                        message.error(error instanceof Error ? error.message : "删除快捷指令失败");
                    }
                } finally {
                    pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
                }
            },
        });
    };

    if (unavailable) {
        return (
            <section className="settings-section" aria-label="创作助手个性化">
                <EmptyState
                    title="当前运行环境暂不支持助手个性化配置"
                    description="请使用本地桌面端或已启用内置创作助手的工作区环境管理 AGENTS.md 与快捷指令。"
                />
            </section>
        );
    }

    if (loading) {
        return (
            <section className="settings-section space-y-3" aria-label="创作助手个性化">
                <Skeleton active paragraph={{ rows: 4 }} />
            </section>
        );
    }

    if (loadError) {
        return (
            <section className="settings-section space-y-3" aria-label="创作助手个性化">
                <Callout tone="warning" title="暂时无法读取创作助手个性化设置">{loadError}</Callout>
                <div className="flex flex-wrap gap-2">
                    <Button size="small" icon={<RefreshCw className="size-3.5" />} onClick={() => void reload()}>重新加载</Button>
                    {canOpenFolder ? (
                        <Button size="small" icon={<FolderOpen className="size-3.5" />} onClick={() => void handleOpenFolder()}>
                            打开配置文件夹
                        </Button>
                    ) : null}
                </div>
            </section>
        );
    }

    return (
        <section className="settings-section space-y-6" aria-label="创作助手个性化">
            <div className="space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-base font-medium">创作助手个性化说明（AGENTS.md）</h2>
                            {instructionsDirty ? <StatusBadge variant="filled" tone="warning" label="未保存" /> : null}
                            {!instructionsDirty && !instructionsLocked && savedInstructions ? <StatusBadge variant="filled" tone="neutral" label="已启用" /> : null}
                        </div>
                        <p className="mt-1 text-xs leading-5 text-foreground/65">
                            写下你的常用画幅、视觉风格、回复语言或分镜习惯，内置创作助手在每次对话中都会自动参考；进阶用户也可以直接编辑本地 <code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">assistant/AGENTS.md</code>。
                        </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-2">
                        <Button icon={<RefreshCw className="size-4" />} disabled={savingInstructions} onClick={() => void reload()}>
                            刷新
                        </Button>
                        {canOpenFolder ? (
                            <Button icon={<FolderOpen className="size-4" />} onClick={() => void handleOpenFolder()}>
                                打开配置文件夹
                            </Button>
                        ) : null}
                        <Button
                            disabled={instructionsLocked || (!savedInstructions && !instructionsDraft) || savingInstructions}
                            onClick={handleClearInstructions}
                        >
                            清空
                        </Button>
                        <Button
                            type="primary"
                            icon={<Save className="size-4" />}
                            loading={savingInstructions}
                            disabled={instructionsLocked || !instructionsDirty || instructionsOverLimit}
                            onClick={() => void handleSaveInstructions()}
                        >
                            保存说明
                        </Button>
                    </div>
                </div>
                {snapshot?.instructionsError ? (
                    <Callout tone="warning" title="当前 AGENTS.md 无法直接读取">
                        {snapshot.instructionsError}。请点击「打开配置文件夹」替换为普通文本文件后再刷新。
                    </Callout>
                ) : snapshot?.instructionsTruncated ? (
                    <Callout tone="warning" title="本地 AGENTS.md 超过 16 KB 上限，已切换为只读预览">
                        为避免误覆盖文件尾部内容，当前禁止在界面直接保存。请点击「打开配置文件夹」将文件精简至 16 KB 以内后点击「刷新」。
                    </Callout>
                ) : null}
                <div className="space-y-1.5">
                    <Input.TextArea
                        id="assistant-agents-md-input"
                        aria-label="创作助手个性化说明"
                        rows={6}
                        disabled={savingInstructions || instructionsLocked}
                        value={instructionsDraft}
                        onChange={(event) => setInstructionsDraft(event.target.value)}
                        placeholder={"例如：\n- 默认优先使用 16:9 电影感宽银幕构图，避免画面过度锐化。\n- 输出分镜表时按「景别 / 画面描述 / 运镜 / 台词」四列整理。\n- 未特别说明时，保持与我提问一致的语言简洁回复。"}
                    />
                    <div className="flex items-center justify-between text-[11px] text-foreground/65">
                        <span>仅对当前 qisiTV 工作区生效，不会影响计费确认与安全保护规则。</span>
                        <span className={instructionsOverLimit ? "text-red-500" : undefined}>
                            {(instructionsBytes / 1024).toFixed(1)} / {Math.round(maxInstructionsBytes / 1024)} KB
                        </span>
                    </div>
                </div>
            </div>

            <div className="space-y-3 border-t border-foreground/10 pt-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-medium">快捷指令模板（/指令）</h3>
                            <StatusBadge variant="filled" tone="neutral" label={`${prompts.length} / ${snapshot?.maxPrompts || 64}`} />
                        </div>
                        <p className="mt-1 text-xs leading-5 text-foreground/65">
                            把常用提示词保存为快捷指令，在创作助手输入框键入 <code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">/</code> 即可快速调用。支持用 <code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">$1</code>、<code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">$ARGUMENTS</code> 接收参数，也可在 <code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">assistant/prompts/</code> 直接放置 <code className="rounded bg-foreground/5 px-1 py-0.5 text-[11px]">.md</code> 文件。
                        </p>
                    </div>
                    <Button
                        icon={<Plus className="size-4" />}
                        disabled={prompts.length >= (snapshot?.maxPrompts || 64)}
                        onClick={openCreatePrompt}
                    >
                        新建指令
                    </Button>
                </div>

                {prompts.length === 0 ? (
                    <div className="rounded-[var(--r-md)] border border-dashed border-foreground/15 px-4 py-4 text-xs text-foreground/65">
                        还没有快捷指令。点击右上角「新建指令」创建一个常用模板（如 <code className="rounded bg-foreground/5 px-1 py-0.5">/storyboard</code>），之后在画布助手里输入 <code className="rounded bg-foreground/5 px-1 py-0.5">/</code> 就能一键调用。
                    </div>
                ) : (
                    <div className="divide-y divide-foreground/10 rounded-[var(--r-md)] border border-foreground/10">
                        {prompts.map((item) => (
                            <div key={item.name} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                                <div className="min-w-0 flex-1 space-y-0.5">
                                    <div className="flex items-center gap-2">
                                        <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-foreground">
                                            <Terminal className="size-3.5 text-foreground/65" aria-hidden="true" />
                                            /{item.name}
                                        </span>
                                        {item.truncated ? (
                                            <StatusBadge variant="filled" tone="warning" label="文件超限" />
                                        ) : null}
                                        {item.description ? (
                                            <span className="truncate text-xs text-foreground/70">{item.description}</span>
                                        ) : null}
                                    </div>
                                    <p className="line-clamp-1 text-xs text-foreground/65">{item.content}</p>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    <Button
                                        size="small"
                                        type="text"
                                        disabled={Boolean(item.truncated)}
                                        aria-label={`编辑 /${item.name}`}
                                        icon={<Pencil className="size-3.5" />}
                                        onClick={() => openEditPrompt(item)}
                                    />
                                    <Button
                                        size="small"
                                        type="text"
                                        danger
                                        aria-label={`删除 /${item.name}`}
                                        icon={<Trash2 className="size-3.5" />}
                                        onClick={() => handleDeletePrompt(item)}
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            <AppModal
                open={editorOpen}
                onCancel={() => {
                    if (!savingPrompt) setEditorOpen(false);
                }}
                title={editingOriginalName ? `编辑快捷指令 /${editingOriginalName}` : "新建快捷指令"}
                width={560}
                footer={
                    <div className="flex items-center justify-end gap-2">
                        <Button onClick={() => setEditorOpen(false)} disabled={savingPrompt}>取消</Button>
                        <Button
                            type="primary"
                            loading={savingPrompt}
                            disabled={!promptSlugValid || duplicateCreateConflict || !promptContentDraft.trim()}
                            onClick={() => void handleSavePrompt()}
                        >
                            保存指令
                        </Button>
                    </div>
                }
            >
                <div className="space-y-4">
                    <div className="space-y-1.5">
                        <label htmlFor="assistant-prompt-name" className="text-xs font-medium">
                            指令名称（调用时输入 /{normalizedPromptSlug || "name"}）
                        </label>
                        <Input
                            id="assistant-prompt-name"
                            prefix="/"
                            disabled={Boolean(editingOriginalName) || savingPrompt}
                            value={promptNameDraft}
                            onChange={(event) => setPromptNameDraft(event.target.value)}
                            placeholder="例如 storyboard、shot-polish"
                            maxLength={64}
                        />
                        {promptNameDraft && !promptSlugValid ? (
                            <p className="text-xs text-red-500">仅支持小写字母、数字、- 和 _，不能使用保留词 skill。</p>
                        ) : duplicateCreateConflict ? (
                            <p className="text-xs text-red-500">已存在同名快捷指令 /{normalizedPromptSlug}，请换一个名称或关闭弹窗编辑已有指令。</p>
                        ) : null}
                    </div>
                    <div className="space-y-1.5">
                        <label htmlFor="assistant-prompt-desc" className="text-xs font-medium">
                            简短说明（可选，会显示在 / 菜单中）
                        </label>
                        <Input
                            id="assistant-prompt-desc"
                            disabled={savingPrompt}
                            value={promptDescDraft}
                            onChange={(event) => setPromptDescDraft(event.target.value)}
                            placeholder="例如：根据主题生成 6 镜头分镜脚本"
                            maxLength={160}
                        />
                    </div>
                    <div className="space-y-1.5">
                        <label htmlFor="assistant-prompt-content" className="text-xs font-medium">
                            提示词模板正文
                        </label>
                        <Input.TextArea
                            id="assistant-prompt-content"
                            rows={7}
                            disabled={savingPrompt}
                            value={promptContentDraft}
                            onChange={(event) => setPromptContentDraft(event.target.value)}
                            placeholder={"例如：请围绕「$1」设计 ${2:-6} 个分镜镜头，每条包含景别、画面主体、运镜和情绪光影。\n补充要求：$ARGUMENTS"}
                        />
                        <p className="text-[11px] text-foreground/65">
                            可用占位符：<code className="rounded bg-foreground/5 px-1">$1</code>（第 1 个参数）、<code className="rounded bg-foreground/5 px-1">{"${2:-默认值}"}</code>、<code className="rounded bg-foreground/5 px-1">$ARGUMENTS</code>（全部参数）。未写占位符时，调用时附加的内容会自动拼在模板末尾。
                        </p>
                    </div>
                </div>
            </AppModal>
        </section>
    );
}
