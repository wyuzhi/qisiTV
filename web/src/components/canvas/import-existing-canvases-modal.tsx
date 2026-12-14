import { Button, Checkbox, Input } from "antd";
import { FolderInput, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import { formatLibraryDate } from "@/components/canvas/library-card-shell";
import type { CanvasLibrarySummary } from "@/services/api/workspace-data";

type ImportExistingCanvasesModalProps = {
    open: boolean;
    folderName: string;
    canvases: readonly CanvasLibrarySummary[];
    moving: boolean;
    onCancel: () => void;
    onConfirm: (canvasIds: string[]) => Promise<void>;
};

export function ImportExistingCanvasesModal({
    open,
    folderName,
    canvases,
    moving,
    onCancel,
    onConfirm,
}: ImportExistingCanvasesModalProps) {
    const [keyword, setKeyword] = useState("");
    const [selectedIds, setSelectedIds] = useState<string[]>([]);

    useEffect(() => {
        if (!open) return;
        setKeyword("");
        setSelectedIds([]);
    }, [open]);

    const availableIdSet = useMemo(() => new Set(canvases.map((item) => item.id)), [canvases]);
    const effectiveSelectedIds = useMemo(
        () => selectedIds.filter((id) => availableIdSet.has(id)),
        [availableIdSet, selectedIds],
    );

    const filtered = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        const sorted = [...canvases].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        if (!q) return sorted;
        return sorted.filter((item) => item.title.toLowerCase().includes(q));
    }, [canvases, keyword]);

    const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);
    const allFilteredSelected = filtered.length > 0 && filtered.every((item) => selectedSet.has(item.id));

    const toggleOne = (id: string) => {
        if (moving) return;
        setSelectedIds((prev) => {
            const valid = prev.filter((item) => availableIdSet.has(item));
            return valid.includes(id) ? valid.filter((item) => item !== id) : [...valid, id];
        });
    };

    const toggleAllFiltered = () => {
        if (moving) return;
        if (allFilteredSelected) {
            const visibleIds = new Set(filtered.map((item) => item.id));
            setSelectedIds((prev) => prev.filter((id) => availableIdSet.has(id) && !visibleIds.has(id)));
            return;
        }
        const merged = new Set(effectiveSelectedIds);
        for (const item of filtered) merged.add(item.id);
        setSelectedIds([...merged]);
    };

    return (
        <AppModal
            open={open}
            width={540}
            onCancel={() => { if (!moving) onCancel(); }}
            title={(
                <span className="inline-flex items-center gap-2 text-base font-semibold" style={{ color: "var(--user-ink)" }}>
                    <FolderInput className="size-4" aria-hidden="true" />
                    <span>移入已有画布到「{folderName}」</span>
                </span>
            )}
            footer={(
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                        {effectiveSelectedIds.length > 0 ? `已选 ${effectiveSelectedIds.length} 张画布` : `共 ${canvases.length} 张未分组画布可选`}
                    </span>
                    <div className="flex items-center gap-2">
                        <Button disabled={moving} onClick={onCancel}>取消</Button>
                        <Button
                            type="primary"
                            loading={moving}
                            disabled={effectiveSelectedIds.length === 0}
                            onClick={() => void onConfirm(effectiveSelectedIds)}
                        >
                            {effectiveSelectedIds.length > 0 ? `移入 ${effectiveSelectedIds.length} 张画布` : "移入此项目"}
                        </Button>
                    </div>
                </div>
            )}
        >
            <div className="flex flex-col gap-3 py-1" data-canvas-keyboard-scope>
                <div className="flex items-center gap-2">
                    <Input
                        allowClear
                        autoFocus
                        disabled={moving}
                        prefix={<Search className="size-3.5" style={{ color: "var(--user-ink-muted)" }} aria-hidden="true" />}
                        placeholder="搜索要移入的画布名称…"
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                    />
                    {filtered.length > 0 ? (
                        <Button size="small" disabled={moving} onClick={toggleAllFiltered}>
                            {allFilteredSelected ? "取消全选" : "全选当前"}
                        </Button>
                    ) : null}
                </div>

                {filtered.length === 0 ? (
                    <p
                        className="rounded-lg border p-6 text-center text-xs"
                        style={{ borderColor: "var(--user-border)", color: "var(--user-ink-muted)" }}
                    >
                        {keyword.trim() ? "没有找到匹配的未分组画布。" : "目前没有未分组的旧画布可移入。"}
                    </p>
                ) : (
                    <div
                        className="flex max-h-[360px] flex-col divide-y overflow-y-auto rounded-lg border"
                        style={{ borderColor: "var(--user-border)", background: "var(--user-surface)" }}
                    >
                        {filtered.map((item) => {
                            const checked = selectedSet.has(item.id);
                            return (
                                <label
                                    key={item.id}
                                    className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors"
                                    style={{
                                        background: checked ? "var(--user-surface-muted)" : "transparent",
                                        opacity: moving ? 0.65 : 1,
                                    }}
                                >
                                    <span className="flex min-w-0 flex-1 items-center gap-2.5">
                                        <Checkbox
                                            checked={checked}
                                            disabled={moving}
                                            onChange={() => toggleOne(item.id)}
                                        />
                                        <span className="truncate text-sm font-medium" style={{ color: "var(--user-ink)" }} title={item.title}>
                                            {item.title}
                                        </span>
                                    </span>
                                    <span className="shrink-0 text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                        {item.nodeCount > 0 ? `${item.nodeCount} 节点 · ` : ""}{formatLibraryDate(item.updatedAt)}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                )}
            </div>
        </AppModal>
    );
}
