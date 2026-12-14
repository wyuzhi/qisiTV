import { Dropdown, Tooltip, type MenuProps } from "antd";
import { Blocks, BookOpen, Ellipsis, GitBranch, History, SquarePen, Trash2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import type { AssistantSessionSummary } from "@/services/api/agent-assistant";

type Props = {
    isPage: boolean;
    canvasId: string;
    canvasTitle: string;
    pageHeaderActions?: ReactNode;
    onRenameProject?: (title: string) => Promise<void>;
    sessions: readonly AssistantSessionSummary[];
    sessionId: string | null;
    sessionsDisabled: boolean;
    sessionsMenuOpen: boolean;
    onSessionsMenuOpenChange: (open: boolean) => void;
    onOpenBible: () => void;
    onStartNewSession: () => void;
    onActivateSession: (sessionId: string) => void;
    onDeleteSession: (sessionId: string) => void;
    onCloseSidebar: () => void;
};

export function CanvasAssistantHeader({
    isPage,
    canvasId,
    canvasTitle,
    pageHeaderActions,
    onRenameProject,
    sessions,
    sessionId,
    sessionsDisabled,
    sessionsMenuOpen,
    onSessionsMenuOpenChange,
    onOpenBible,
    onStartNewSession,
    onActivateSession,
    onDeleteSession,
    onCloseSidebar,
}: Props) {
    const navigate = useNavigate();
    const sessionItems: MenuProps["items"] = sessions.length
        ? sessions.map((item) => {
              const displayTitle = item.title || "还没有内容的对话";
              const deleteTitle = item.title || "新对话";
              return {
                  key: item.sessionId,
                  disabled: sessionsDisabled,
                  label: (
                      <div className="canvas-assistant-session-row">
                          <span className="canvas-assistant-session-title">
                              {item.forkedFrom ? (
                                  <span className="canvas-assistant-branch-badge">
                                      <GitBranch size={10} aria-hidden="true" />
                                      分支
                                  </span>
                              ) : null}
                              <span className="canvas-assistant-session-title-text">{displayTitle}</span>
                          </span>
                          <button
                              type="button"
                              className="canvas-assistant-session-delete"
                              aria-label={`删除会话 ${deleteTitle}`}
                              title="删除对话"
                              disabled={sessionsDisabled}
                              onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  onDeleteSession(item.sessionId);
                              }}
                          >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                          </button>
                      </div>
                  ),
                  onClick: () => onActivateSession(item.sessionId),
              };
          })
        : [{ key: "empty", label: "还没有别的对话", disabled: true }];

    if (!isPage) {
        const items: MenuProps["items"] = [
            { key: "new", icon: <SquarePen size={15} />, label: "新对话", disabled: sessionsDisabled, onClick: onStartNewSession },
            { key: "bible", icon: <BookOpen size={15} />, label: "创作设定集", onClick: onOpenBible },
            { key: "skills", icon: <Blocks size={15} />, label: "技能市场", onClick: () => void navigate("/skills") },
            { type: "divider" },
            { type: "group", label: "历史对话", children: sessionItems },
        ];
        return (
            <header className="canvas-assistant-header">
                <div className="canvas-assistant-heading">
                    <h2><span className="canvas-assistant-brand">qisiTV Agent</span></h2>
                </div>
                <div className="canvas-assistant-header-group">
                    <Dropdown
                        open={sessionsMenuOpen}
                        onOpenChange={onSessionsMenuOpenChange}
                        trigger={["click"]}
                        placement="bottomRight"
                        menu={{
                            items,
                            selectedKeys: sessionId ? [sessionId] : [],
                            onClick: () => onSessionsMenuOpenChange(false),
                            className: "canvas-assistant-sidebar-menu",
                        }}
                    >
                        <button type="button" className="canvas-assistant-icon-btn" aria-label="Agent 更多操作"
                            aria-haspopup="menu" aria-expanded={sessionsMenuOpen} data-active={sessionsMenuOpen ? "true" : undefined}>
                            <Ellipsis size={17} aria-hidden="true" />
                        </button>
                    </Dropdown>
                    <button type="button" className="canvas-assistant-icon-btn" aria-label="关闭 Agent" onClick={onCloseSidebar}>
                        <X size={15} aria-hidden="true" />
                    </button>
                </div>
            </header>
        );
    }

    return (
        <header className="canvas-assistant-header">
            <div className="canvas-assistant-heading">
                {canvasId && onRenameProject ? (
                    <AssistantProjectTitle key={canvasId} title={canvasTitle} onRename={onRenameProject} />
                ) : <h2>{canvasId ? canvasTitle : "qisiTV Agent"}</h2>}
                {pageHeaderActions}
            </div>
            {canvasId ? (
                <div className="canvas-assistant-header-group">
                    <Tooltip title="项目创作设定集（角色、画风与禁忌，助手与外部工具共用）">
                        <button
                            type="button"
                            className="canvas-assistant-header-pill"
                            aria-label="创作设定集"
                            onClick={onOpenBible}
                        >
                            <BookOpen aria-hidden="true" />
                            <span className="canvas-assistant-header-pill-label">设定集</span>
                        </button>
                    </Tooltip>
                    <Dropdown
                        disabled={sessionsDisabled}
                        open={sessionsMenuOpen && !sessionsDisabled}
                        onOpenChange={(next) => onSessionsMenuOpenChange(next && !sessionsDisabled)}
                        trigger={["click"]}
                        placement="bottomRight"
                        menu={{ items: sessionItems, selectedKeys: sessionId ? [sessionId] : [] }}
                    >
                        <Tooltip title={sessionsMenuOpen && !sessionsDisabled ? "" : "历史对话"}>
                            <button
                                type="button"
                                className="canvas-assistant-icon-btn"
                                aria-label="历史对话"
                                data-active={sessionsMenuOpen && !sessionsDisabled ? "true" : undefined}
                                disabled={sessionsDisabled}
                            >
                                    <History aria-hidden="true" />
                            </button>
                        </Tooltip>
                    </Dropdown>
                </div>
            ) : null}
        </header>
    );
}

function AssistantProjectTitle({ title, onRename }: { title: string; onRename: (title: string) => Promise<void> }) {
    const [draft, setDraft] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const editingRef = useRef(false);
    const restoreFocusRef = useRef(false);
    const buttonRef = useRef<HTMLButtonElement>(null);

    useLayoutEffect(() => {
        if (draft !== null || !restoreFocusRef.current) return;
        restoreFocusRef.current = false;
        buttonRef.current?.focus({ preventScroll: true });
    }, [draft]);

    const start = () => {
        if (saving) return;
        editingRef.current = true;
        setDraft(title);
    };

    const finish = (save: boolean, restoreFocus = false) => {
        if (!editingRef.current) return;
        editingRef.current = false;
        restoreFocusRef.current = restoreFocus;
        const nextTitle = draft?.trim();
        setDraft(null);
        if (!save || !nextTitle || nextTitle === title) return;
        setSaving(true);
        void onRename(nextTitle).finally(() => setSaving(false));
    };

    return (
        <h2 className="canvas-assistant-project-title" data-editing={draft !== null || undefined}>
            {draft !== null ? (
                <input
                    className="canvas-assistant-project-title-input"
                    type="text"
                    aria-label="重命名项目"
                    value={draft}
                    autoFocus
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setDraft(event.currentTarget.value)}
                    onBlur={() => finish(true)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key !== "Enter" && event.key !== "Escape") return;
                        event.preventDefault();
                        event.stopPropagation();
                        finish(event.key === "Enter", true);
                    }}
                />
            ) : (
                <button
                    ref={buttonRef}
                    type="button"
                    className="canvas-assistant-project-title-button"
                    title={title}
                    aria-description="双击或按 Enter 重命名项目"
                    aria-keyshortcuts="F2"
                    aria-disabled={saving || undefined}
                    onDoubleClick={start}
                    onClick={(event) => { if (event.detail === 0) start(); }}
                    onKeyDown={(event) => {
                        if (event.key !== "F2") return;
                        event.preventDefault();
                        start();
                    }}
                >
                    {title}
                </button>
            )}
        </h2>
    );
}
