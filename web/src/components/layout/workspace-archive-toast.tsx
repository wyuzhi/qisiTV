import { AlertCircle, Archive, ArchiveRestore, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { setWorkspaceCanvasProjectArchived } from "@/services/workspace-project-repository";

export type WorkspaceArchiveToastState = {
    id: number;
    kind: "archived" | "restored" | "warning" | "error";
    title: string;
    onUndo?: () => Promise<void> | void;
    durationMs: number;
};

let currentToast: WorkspaceArchiveToastState | null = null;
let toastSeq = 0;
const listeners = new Set<() => void>();
const archivingProjectIds = new Set<string>();

function emit() {
    for (const listener of listeners) {
        listener();
    }
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot() {
    return currentToast;
}

export function showWorkspaceArchiveToast(input: {
    kind: WorkspaceArchiveToastState["kind"];
    title: string;
    onUndo?: () => Promise<void> | void;
    durationMs?: number;
}) {
    toastSeq += 1;
    currentToast = {
        id: toastSeq,
        kind: input.kind,
        title: input.title,
        onUndo: input.onUndo,
        durationMs: input.durationMs ?? (input.kind === "archived" ? 5500 : 2800),
    };
    emit();
}

export function dismissWorkspaceArchiveToast(id?: number) {
    if (!currentToast) return;
    if (id !== undefined && currentToast.id !== id) return;
    currentToast = null;
    emit();
}

export async function archiveWorkspaceProjectWithToast(input: {
    id: string;
    title?: string;
    archived: boolean;
    isLive?: boolean;
}): Promise<boolean> {
    const label = input.title?.trim() || "未命名项目";
    if (input.archived && input.isLive) {
        showWorkspaceArchiveToast({ kind: "warning", title: `「${label}」正在运行中，完成后可归档` });
        return false;
    }
    if (archivingProjectIds.has(input.id)) return false;
    archivingProjectIds.add(input.id);
    try {
        await setWorkspaceCanvasProjectArchived(input.id, input.archived);
        if (input.archived) {
            showWorkspaceArchiveToast({
                kind: "archived",
                title: label,
                onUndo: async () => {
                    await setWorkspaceCanvasProjectArchived(input.id, false);
                    showWorkspaceArchiveToast({ kind: "restored", title: label });
                },
            });
        } else {
            showWorkspaceArchiveToast({ kind: "restored", title: label });
        }
        return true;
    } catch (error) {
        showWorkspaceArchiveToast({
            kind: "error",
            title: error instanceof Error ? error.message : (input.archived ? "归档项目失败" : "撤销归档失败"),
        });
        return false;
    } finally {
        archivingProjectIds.delete(input.id);
    }
}

export function WorkspaceArchiveToastHost() {
    const toast = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const [hovered, setHovered] = useState(false);
    const [undoing, setUndoing] = useState(false);
    const remainingRef = useRef(0);
    const startedAtRef = useRef(0);
    const lastToastIdRef = useRef(0);

    useEffect(() => {
        if (!toast) {
            setHovered(false);
            setUndoing(false);
            return;
        }
        if (lastToastIdRef.current !== toast.id) {
            lastToastIdRef.current = toast.id;
            remainingRef.current = toast.durationMs;
            setHovered(false);
            setUndoing(false);
        }
        if (hovered || undoing) return;
        const delay = Math.max(200, remainingRef.current);
        startedAtRef.current = Date.now();
        const timer = setTimeout(() => {
            dismissWorkspaceArchiveToast(toast.id);
        }, delay);
        return () => {
            clearTimeout(timer);
            const elapsed = Date.now() - startedAtRef.current;
            remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        };
    }, [hovered, toast, undoing]);

    if (!toast || typeof document === "undefined") {
        return null;
    }

    const handleUndo = async () => {
        if (!toast.onUndo || undoing) return;
        setUndoing(true);
        try {
            await toast.onUndo();
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "撤销归档失败",
            });
        } finally {
            setUndoing(false);
        }
    };

    const messageText = toast.kind === "archived"
        ? `已归档「${toast.title}」`
        : toast.kind === "restored"
            ? `已撤销归档「${toast.title}」`
            : toast.title;

    return createPortal(
        <div
            key={toast.id}
            className="workspace-archive-floating-toast"
            role="status"
            aria-live="polite"
            data-kind={toast.kind}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
        >
            <span className="workspace-archive-floating-icon" aria-hidden="true">
                {toast.kind === "archived" ? (
                    <Archive size={15} strokeWidth={1.85} />
                ) : toast.kind === "restored" ? (
                    <ArchiveRestore size={15} strokeWidth={1.85} />
                ) : (
                    <AlertCircle size={15} strokeWidth={1.85} />
                )}
            </span>
            <span className="workspace-archive-floating-text" title={messageText}>
                {messageText}
            </span>
            {toast.kind === "archived" && toast.onUndo ? (
                <button
                    type="button"
                    className="workspace-archive-floating-undo"
                    disabled={undoing}
                    onClick={() => { void handleUndo(); }}
                >
                    {undoing ? "撤销中..." : "撤销归档"}
                </button>
            ) : null}
            <button
                type="button"
                className="workspace-archive-floating-close"
                aria-label="关闭提示"
                onClick={() => dismissWorkspaceArchiveToast(toast.id)}
            >
                <X size={13.5} strokeWidth={2} aria-hidden="true" />
            </button>
        </div>,
        document.body,
    );
}
