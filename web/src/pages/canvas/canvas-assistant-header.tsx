import { Dropdown, Tooltip } from "antd";
import { Blocks, BookOpen, GitBranch, History, SquarePen, Trash2, X } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";

import type { AssistantSessionSummary } from "@/services/api/agent-assistant";

type Props = {
    isPage: boolean;
    canvasId: string;
    canvasTitle: string;
    streaming: boolean;
    pageHeaderActions?: ReactNode;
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
    streaming,
    pageHeaderActions,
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
    const sessionItems = sessions.length
        ? sessions.map((item) => {
              const displayTitle = item.title || "还没有内容的对话";
              const deleteTitle = item.title || "新对话";
              return {
                  key: item.sessionId,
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

    return (
        <header className="canvas-assistant-header" data-streaming={streaming ? "true" : undefined}>
            <div className="canvas-assistant-heading">
                <h2>{isPage && canvasId ? canvasTitle : "BeefTV Agent"}</h2>
                {streaming ? (
                    <span className="canvas-assistant-live-badge" aria-hidden="true">
                        <span className="canvas-assistant-live-dot" />
                        工作中
                    </span>
                ) : null}
            </div>
            {isPage && pageHeaderActions ? (
                <div className="canvas-assistant-header-group canvas-assistant-page-actions">
                    {pageHeaderActions}
                </div>
            ) : null}
            <div className="canvas-assistant-header-group">
                {!isPage || canvasId ? (
                    <Tooltip title="项目创作设定集（角色、画风与禁忌，助手与外部工具共用）">
                        <button
                            type="button"
                            className="canvas-assistant-header-pill"
                            aria-label="创作设定集"
                            onClick={onOpenBible}
                        >
                            <BookOpen size={13.5} aria-hidden="true" />
                            <span className="canvas-assistant-header-pill-label">设定集</span>
                        </button>
                    </Tooltip>
                ) : null}
                {!isPage ? (
                    <Tooltip title="打开技能市场与已安装技能">
                        <Link to="/skills" className="canvas-assistant-header-pill" aria-label="打开技能市场和我的投稿">
                            <Blocks size={13.5} aria-hidden="true" />
                            <span className="canvas-assistant-header-pill-label">技能</span>
                        </Link>
                    </Tooltip>
                ) : null}
            </div>
            {!isPage || canvasId ? (
                <>
                    <span className="canvas-assistant-header-divider" aria-hidden="true" />
                    <div className="canvas-assistant-header-group">
                        {!isPage ? (
                            <Tooltip title="新对话">
                                <button
                                    type="button"
                                    className="canvas-assistant-icon-btn"
                                    aria-label="新对话"
                                    disabled={sessionsDisabled}
                                    onClick={onStartNewSession}
                                >
                                    <SquarePen size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        ) : null}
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
                                    <History size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        </Dropdown>
                        {!isPage ? (
                            <Tooltip title="关闭 Agent">
                                <button
                                    type="button"
                                    className="canvas-assistant-icon-btn"
                                    aria-label="关闭 Agent"
                                    onClick={onCloseSidebar}
                                >
                                    <X size={15} aria-hidden="true" />
                                </button>
                            </Tooltip>
                        ) : null}
                    </div>
                </>
            ) : null}
        </header>
    );
}
