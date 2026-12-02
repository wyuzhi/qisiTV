import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

import type { AssistantSkillSelection } from "@/services/api/agent-assistant";

export type AssistantPageStarter = {
    id: string;
    skillId: string;
    title: string;
    description: string;
    prompt: string;
};

type Props = {
    heroTitle?: string;
    heroSubtitle?: string;
    notice: ReactNode;
    composer: ReactNode;
    error: ReactNode;
    starters?: readonly AssistantPageStarter[];
    activeStarterId: string | null;
    selectedSkills: readonly AssistantSkillSelection[];
    startersDisabled?: boolean;
    onSelectStarter: (starter: AssistantPageStarter) => void;
};

export function CanvasAssistantPageLaunchpad({
    heroTitle,
    heroSubtitle,
    notice,
    composer,
    error,
    starters,
    activeStarterId,
    selectedSkills,
    startersDisabled = false,
    onSelectStarter,
}: Props) {
    return (
        <div className="canvas-assistant-page-launchpad">
            <div className="canvas-assistant-page-launchpad-inner">
                <div className="canvas-assistant-page-hero">
                    <h1 className="canvas-assistant-page-hero-title">{heroTitle || "和 BeefTV 一起创作"}</h1>
                    <p className="canvas-assistant-page-hero-sub">
                        {heroSubtitle || "直接描述你的视频想法、拖入参考素材，或选一个工作流交给 BeefTV Agent 完成"}
                    </p>
                </div>
                {notice}
                <div className="canvas-assistant-page-composer-stage">{composer}</div>
                {error}
                {starters?.length ? (
                    <section className="canvas-assistant-page-starters" aria-label="快捷工作流">
                        <div className="canvas-assistant-page-starter-grid">
                            {starters.map((starter) => {
                                const selected = activeStarterId === starter.id || selectedSkills.some((item) => item.skillId === starter.skillId);
                                return (
                                    <button
                                        key={starter.id}
                                        type="button"
                                        className="canvas-assistant-page-starter-card"
                                        aria-pressed={selected}
                                        disabled={startersDisabled}
                                        onClick={() => onSelectStarter(starter)}
                                    >
                                        <span className="canvas-assistant-page-starter-head">
                                            <span className="canvas-assistant-page-starter-title">{starter.title}</span>
                                            <ArrowUpRight className="canvas-assistant-starter-arrow" size={15} aria-hidden="true" />
                                        </span>
                                        <span className="canvas-assistant-page-starter-desc">{starter.description}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </section>
                ) : null}
            </div>
        </div>
    );
}
