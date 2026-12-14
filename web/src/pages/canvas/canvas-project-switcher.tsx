import { Popover, Tooltip } from "antd";
import { ArrowUpDown, Check, ChevronDown, ChevronLeft, ChevronRight, Folder, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { GLASS_POPOVER_CLASS_NAMES, GLASS_POPOVER_STYLES } from "@/components/layout/workspace-approval-triage";
import { projectCanvasSortModeLabel, type ProjectCanvasSortMode } from "@/lib/canvas/canvas-project-groups";
import type { WorkspaceProjectActivity } from "@/stores/use-workspace-multi-project-store";
import "./canvas-project-switcher.css";

export type CanvasTopBarProjectGroup = {
    folderId: string;
    folderName: string;
    currentCanvasId: string;
    canvases: Array<{
        id: string;
        title: string;
        phase?: WorkspaceProjectActivity["phase"];
        subtitle?: string;
    }>;
    sortMode: ProjectCanvasSortMode;
    creatingCanvas?: boolean;
    onSelectCanvas: (canvasId: string) => void;
    onCreateCanvas: () => void;
    onChangeSortMode: (mode: ProjectCanvasSortMode) => void;
};

const SORT_CYCLE: readonly ProjectCanvasSortMode[] = ["name", "updated", "created"];
const SHOW_SEARCH_THRESHOLD = 5;

export function CanvasProjectSwitcher({
    group,
    textColor,
}: {
    group: CanvasTopBarProjectGroup;
    textColor: string;
}) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [highlightIndex, setHighlightIndex] = useState(0);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const latestGroupRef = useRef(group);
    latestGroupRef.current = group;

    const currentIndex = useMemo(
        () => group.canvases.findIndex((item) => item.id === group.currentCanvasId),
        [group.canvases, group.currentCanvasId],
    );
    const prevCanvas = currentIndex > 0 ? group.canvases[currentIndex - 1] : undefined;
    const nextCanvas = currentIndex >= 0 && currentIndex < group.canvases.length - 1 ? group.canvases[currentIndex + 1] : undefined;

    const trimmedQuery = query.trim().toLowerCase();
    const filteredCanvases = useMemo(() => {
        if (!trimmedQuery) return group.canvases;
        return group.canvases.filter((item) => item.title.toLowerCase().includes(trimmedQuery));
    }, [group.canvases, trimmedQuery]);

    // 仅在弹窗打开瞬间或切到另一张画布时初始化焦点与滚入视野，避免 3 秒后台任务轮询强行拉回滚动条或重置筛选高亮。
    useEffect(() => {
        if (!open) {
            setQuery("");
            return;
        }
        const snapshot = latestGroupRef.current;
        const activeIdx = Math.max(0, snapshot.canvases.findIndex((item) => item.id === snapshot.currentCanvasId));
        setHighlightIndex(activeIdx);
        const frame = window.requestAnimationFrame(() => {
            const activeItem = listRef.current?.querySelector<HTMLElement>('[data-current="true"]');
            activeItem?.scrollIntoView({ block: "nearest" });
            if (snapshot.canvases.length >= SHOW_SEARCH_THRESHOLD) {
                searchInputRef.current?.focus();
            } else {
                (activeItem ?? listRef.current)?.focus();
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [group.currentCanvasId, open]);

    useEffect(() => {
        setHighlightIndex(0);
    }, [trimmedQuery]);

    useEffect(() => {
        setHighlightIndex((current) => {
            if (filteredCanvases.length === 0) return 0;
            return Math.min(current, filteredCanvases.length - 1);
        });
    }, [filteredCanvases.length]);

    const handleSelect = (canvasId: string) => {
        setOpen(false);
        if (canvasId !== group.currentCanvasId) {
            group.onSelectCanvas(canvasId);
        }
    };

    const cycleSortMode = () => {
        const idx = SORT_CYCLE.indexOf(group.sortMode);
        const nextMode = SORT_CYCLE[(idx + 1) % SORT_CYCLE.length] ?? "name";
        group.onChangeSortMode(nextMode);
    };

    const panelContent = (
        <div
            className="canvas-project-switcher-panel"
            data-canvas-keyboard-scope="true"
            data-canvas-no-zoom="true"
            data-canvas-wheel-scroll="true"
            onKeyDown={(event) => {
                if (event.key === "Escape") {
                    event.stopPropagation();
                    setOpen(false);
                    return;
                }
                if (filteredCanvases.length === 0) return;
                if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setHighlightIndex((current) => (current + 1) % filteredCanvases.length);
                } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setHighlightIndex((current) => (current - 1 + filteredCanvases.length) % filteredCanvases.length);
                } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    const targetEl = event.target instanceof HTMLElement ? event.target : null;
                    // 仅当焦点在头部/底部操作按钮时放行原生回车；焦点在搜索框或列表选项上时统一跳转当前高亮项。
                    const isActionButtonFocused = Boolean(targetEl?.closest("button:not([role='option'])"));
                    if (isActionButtonFocused) return;
                    const target = filteredCanvases[highlightIndex];
                    if (target) {
                        event.preventDefault();
                        handleSelect(target.id);
                    }
                }
            }}
        >
            <div className="canvas-project-switcher-header">
                <div className="canvas-project-switcher-heading">
                    <span className="canvas-project-switcher-title" title={group.folderName}>{group.folderName}</span>
                    <span className="canvas-project-switcher-count">{group.canvases.length} 张</span>
                </div>
                <div className="canvas-project-switcher-header-actions">
                    <Tooltip title={`排序：${projectCanvasSortModeLabel(group.sortMode)}（点击切换）`} placement="top">
                        <button
                            type="button"
                            className="canvas-project-switcher-icon-btn"
                            aria-label={`切换排序方式，当前${projectCanvasSortModeLabel(group.sortMode)}`}
                            onClick={cycleSortMode}
                        >
                            <ArrowUpDown size={13} strokeWidth={1.85} aria-hidden="true" />
                        </button>
                    </Tooltip>
                    <Tooltip title={prevCanvas ? `上一张：${prevCanvas.title}` : "已是第一张"} placement="top">
                        <button
                            type="button"
                            className="canvas-project-switcher-icon-btn"
                            aria-label="切到上一张画布"
                            disabled={!prevCanvas}
                            onClick={() => prevCanvas && handleSelect(prevCanvas.id)}
                        >
                            <ChevronLeft size={14} strokeWidth={1.9} aria-hidden="true" />
                        </button>
                    </Tooltip>
                    <Tooltip title={nextCanvas ? `下一张：${nextCanvas.title}` : "已是最后一张"} placement="top">
                        <button
                            type="button"
                            className="canvas-project-switcher-icon-btn"
                            aria-label="切到下一张画布"
                            disabled={!nextCanvas}
                            onClick={() => nextCanvas && handleSelect(nextCanvas.id)}
                        >
                            <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
                        </button>
                    </Tooltip>
                </div>
            </div>

            {group.canvases.length >= SHOW_SEARCH_THRESHOLD ? (
                <div className="canvas-project-switcher-search">
                    <Search size={13} strokeWidth={1.85} className="canvas-project-switcher-search-icon" aria-hidden="true" />
                    <input
                        ref={searchInputRef}
                        type="text"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={`搜索本项目 ${group.canvases.length} 张画布…`}
                        aria-label="搜索本项目画布"
                        className="canvas-project-switcher-search-input"
                    />
                    {query ? (
                        <button
                            type="button"
                            className="canvas-project-switcher-search-clear"
                            aria-label="清空搜索"
                            onClick={() => setQuery("")}
                        >
                            <X size={12} strokeWidth={2} />
                        </button>
                    ) : null}
                </div>
            ) : null}

            <div
                ref={listRef}
                tabIndex={-1}
                className="canvas-project-switcher-list"
                role="listbox"
                aria-label={`${group.folderName} 画布列表`}
            >
                {filteredCanvases.length === 0 ? (
                    <div className="canvas-project-switcher-empty">没有找到匹配的画布</div>
                ) : (
                    filteredCanvases.map((item, idx) => {
                        const isCurrent = item.id === group.currentCanvasId;
                        const originalIndex = group.canvases.findIndex((candidate) => candidate.id === item.id);
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="option"
                                aria-selected={isCurrent}
                                className="canvas-project-switcher-item"
                                data-current={isCurrent ? "true" : "false"}
                                data-highlighted={idx === highlightIndex ? "true" : "false"}
                                title={item.subtitle ? `${item.title} · ${item.subtitle}` : item.title}
                                onMouseEnter={() => setHighlightIndex(idx)}
                                onClick={() => handleSelect(item.id)}
                            >
                                <span className="canvas-project-switcher-item-main">
                                    <span className="canvas-project-switcher-item-index">
                                        {String(originalIndex + 1).padStart(2, "0")}
                                    </span>
                                    <span className="canvas-project-switcher-item-title">{item.title}</span>
                                </span>
                                <span className="canvas-project-switcher-item-trail">
                                    {item.phase && item.phase !== "idle" ? (
                                        <span className="workspace-project-status-dot" data-phase={item.phase} aria-hidden="true" />
                                    ) : null}
                                    {isCurrent ? <Check size={13.5} strokeWidth={2} aria-hidden="true" /> : null}
                                </span>
                            </button>
                        );
                    })
                )}
            </div>

            <div className="canvas-project-switcher-footer">
                <button
                    type="button"
                    className="canvas-project-switcher-create-btn"
                    disabled={group.creatingCanvas}
                    onClick={() => {
                        setOpen(false);
                        group.onCreateCanvas();
                    }}
                >
                    <Plus size={14} strokeWidth={2} aria-hidden="true" />
                    <span>在「{group.folderName}」新建画布</span>
                </button>
            </div>
        </div>
    );

    return (
        <div className="canvas-topbar-project-breadcrumb">
            <Popover
                open={open}
                onOpenChange={setOpen}
                trigger="click"
                placement="bottomLeft"
                arrow={false}
                destroyOnHidden
                classNames={{
                    ...GLASS_POPOVER_CLASS_NAMES,
                    root: "canvas-project-switcher-popover",
                }}
                styles={GLASS_POPOVER_STYLES}
                content={panelContent}
            >
                <button
                    type="button"
                    className="canvas-topbar-project-switcher-trigger canvas-topbar-action"
                    style={{ color: textColor }}
                    aria-label={`项目「${group.folderName}」内快速切换画布`}
                    aria-haspopup="listbox"
                    aria-expanded={open}
                    title={`${group.folderName}（点击快速切换同项目画布）`}
                >
                    <Folder size={13.5} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span className="canvas-topbar-project-switcher-name">{group.folderName}</span>
                    <ChevronDown size={12.5} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden="true" />
                </button>
            </Popover>
            <span className="canvas-topbar-project-switcher-sep" style={{ color: textColor }} aria-hidden="true">
                /
            </span>
        </div>
    );
}
