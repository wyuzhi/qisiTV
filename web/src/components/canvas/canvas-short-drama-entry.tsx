import { useEffect, useState } from "react";
import { FolderKanban, Images, MousePointer2, Plus, PlusCircle, Type, UploadCloud, X } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import type { CanvasCreateCommand } from "@/components/canvas/canvas-create-menu";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";

export function CanvasLinkedProjectEmptyState({ projectName, hasChapter, onAddFirstChapter, onOpenAssets, onAddText }: { projectName: string; hasChapter: boolean; onAddFirstChapter: () => void; onOpenAssets: () => void; onAddText: () => void }) {
    const theme = canvasThemes[useActiveTheme()];
    return (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center px-4 pb-16 pt-20">
            <div className="pointer-events-auto w-full max-w-[440px] rounded-lg border p-3 shadow-sm backdrop-blur" data-canvas-no-zoom style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}>
                <div className="flex items-center gap-2.5"><span className="grid size-8 shrink-0 place-items-center rounded-md" style={{ background: theme.toolbar.itemHover, color: theme.node.muted }}><FolderKanban className="size-4" /></span><div className="min-w-0"><h2 className="truncate text-sm font-semibold">{projectName}</h2><p className="mt-0.5 text-[var(--fs-label)]" style={{ color: theme.node.muted }}>项目画布为空</p></div></div>
                <div className="mt-3 grid grid-cols-3 gap-1.5">
                    <button type="button" disabled={!hasChapter} onClick={onAddFirstChapter} className="flex h-9 min-w-0 items-center justify-center gap-1 rounded-md border px-2 text-[var(--fs-label)] font-medium disabled:opacity-35" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}><Plus className="size-3.5 shrink-0" /><span className="truncate">添加首章</span></button>
                    <button type="button" onClick={onOpenAssets} className="flex h-9 min-w-0 items-center justify-center gap-1 rounded-md border px-2 text-[var(--fs-label)] font-medium" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}><Images className="size-3.5 shrink-0" /><span className="truncate">项目资产</span></button>
                    <button type="button" onClick={onAddText} className="flex h-9 min-w-0 items-center justify-center gap-1 rounded-md border px-2 text-[var(--fs-label)] font-medium" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}><Type className="size-3.5 shrink-0" /><span className="truncate">新建文本</span></button>
                </div>
            </div>
        </div>
    );
}

export function CanvasFreeformEmptyState({ commands, onOpenAssistant, focusMode = false }: {
    commands: CanvasCreateCommand[];
    onOpenAssistant?: () => void;
    focusMode?: boolean;
}) {
    const theme = canvasThemes[useActiveTheme()];
    const [connectionsHintOpen, setConnectionsHintOpen] = useState(true);
    useEffect(() => {
        try {
            setConnectionsHintOpen(window.localStorage.getItem("canvas:connections-hint-dismissed") !== "1");
        } catch {
            // 本地存储不可用时保留首次提示，不影响画布操作。
        }
    }, []);
    const actions = [
        { id: "upload", label: "导入素材", Icon: UploadCloud },
        { id: "text", label: "添加文本", Icon: Type },
    ].flatMap(action => {
        const command = commands.find(item => item.id === action.id && !item.disabledReason);
        return command ? [{ ...action, onClick: command.onClick }] : [];
    });
    return (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center px-4 pb-20 pt-24">
            <div className="pointer-events-none select-none flex w-full max-w-[984px] flex-col items-center justify-center text-center" style={{ color: theme.node.text }}>
                <div className="relative -top-2 flex items-center justify-center gap-1.5 text-sm font-medium tracking-tight">
                    <span className="relative inline-grid size-5 place-items-center" aria-hidden="true">
                        <PlusCircle className="size-[18px] opacity-80" />
                        <MousePointer2 className="absolute -bottom-1 -right-1 size-3.5 fill-current stroke-[1.5]" />
                    </span>
                    <span>双击画布 <span className="mx-1 opacity-45">·</span> 自由生成节点</span>
                </div>
                {actions.length ? (
                    <div className="mt-3 flex flex-wrap justify-center gap-2">
                        {actions.map(({ id, Icon, label, onClick }) => (
                            <button
                                key={id}
                                type="button"
                                data-canvas-no-zoom
                                className="pointer-events-auto inline-flex h-10 items-center gap-2 rounded-lg border px-4 text-sm font-medium transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-4"
                                style={id === "upload"
                                    ? { background: theme.accent.primary, borderColor: theme.accent.primary, color: theme.accent.onPrimary }
                                    : { background: theme.spatial.elevated, borderColor: theme.toolbar.border, color: theme.node.text }}
                                onPointerDown={event => event.stopPropagation()}
                                onDoubleClick={event => event.stopPropagation()}
                                onClick={onClick}
                            >
                                <Icon className="size-4" aria-hidden="true" />
                                {label}
                            </button>
                        ))}
                    </div>
                ) : null}
                {onOpenAssistant && !focusMode ? (
                    <button
                        type="button"
                        data-canvas-no-zoom
                        className="pointer-events-auto mt-1.5 rounded-md px-2.5 py-1 text-xs opacity-70 transition-opacity hover:opacity-100"
                        style={{ color: theme.node.muted }}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onClick={onOpenAssistant}
                    >
                        或让助手搭个草案 <span className="ml-1 opacity-70 [@media(pointer:coarse)]:hidden">⌘J</span>
                    </button>
                ) : null}
            </div>
            {connectionsHintOpen && !focusMode ? (
                <div
                    className="canvas-connections-hint pointer-events-auto fixed bottom-[52px] left-[176px] z-[var(--z-toolbar)] flex min-w-[218px] items-center gap-2 rounded-lg px-3 py-2.5 text-xs font-medium shadow-lg max-lg:hidden"
                    style={{ background: "#6fe8e5", color: "#10292a" }}
                >
                    <span>点击可显示/隐藏画布上的连线</span>
                    <button
                        type="button"
                        aria-label="关闭连线提示"
                        className="grid size-4 shrink-0 place-items-center rounded-full transition hover:bg-black/10"
                        onClick={() => {
                            setConnectionsHintOpen(false);
                            try { window.localStorage.setItem("canvas:connections-hint-dismissed", "1"); } catch { /* ignore */ }
                        }}
                    >
                        <X className="size-3.5" />
                    </button>
                </div>
            ) : null}
        </div>
    );
}
