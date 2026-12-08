import { Crosshair, Eye, EyeOff } from "lucide-react";

import "./canvas-agent-follow-hud.css";

type CanvasAgentFollowHudProps = {
    visible: boolean;
    working: boolean;
    followEnabled: boolean;
    pausedByUser: boolean;
    statusText: string;
    hasTargetNodes: boolean;
    onJumpToActive: () => void;
    onToggleFollow: () => void;
};

export function CanvasAgentFollowHud({
    visible,
    working,
    followEnabled,
    pausedByUser,
    statusText,
    hasTargetNodes,
    onJumpToActive,
    onToggleFollow,
}: CanvasAgentFollowHudProps) {
    if (!visible || !statusText) return null;

    const isFollowing = followEnabled && !pausedByUser;
    const toggleState = isFollowing ? "following" : pausedByUser && followEnabled ? "resume" : "paused";
    const toggleLabel = isFollowing ? "跟随中" : pausedByUser && followEnabled ? "回到视角" : "暂停跟随";
    const toggleTitle = isFollowing
        ? "正在自动跟随助手视角，拖动画布或点击可暂停"
        : pausedByUser && followEnabled
          ? "你已接管画布视角，点击回到助手正在操作的节点"
          : "点击开启自动跟随助手视角";

    return (
        <div className="canvas-agent-follow-hud-anchor" data-canvas-no-zoom>
            <div className="canvas-agent-follow-hud" role="status" aria-live="polite">
                <span className="canvas-agent-follow-dot" data-state={working ? "working" : "idle"} aria-hidden="true" />
                <button
                    type="button"
                    className="canvas-agent-follow-summary"
                    data-clickable={hasTargetNodes ? "true" : "false"}
                    title={hasTargetNodes ? `${statusText}（点击定位到节点）` : statusText}
                    disabled={!hasTargetNodes}
                    onClick={onJumpToActive}
                >
                    <span className="canvas-agent-follow-summary-text">{statusText}</span>
                </button>
                <button
                    type="button"
                    className="canvas-agent-follow-toggle"
                    data-state={toggleState}
                    aria-pressed={isFollowing}
                    title={toggleTitle}
                    onClick={onToggleFollow}
                >
                    {toggleState === "following" ? (
                        <Eye className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : toggleState === "resume" ? (
                        <Crosshair className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                        <EyeOff className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span>{toggleLabel}</span>
                </button>
            </div>
        </div>
    );
}
