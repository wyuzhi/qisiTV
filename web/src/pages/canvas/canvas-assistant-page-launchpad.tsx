import { ArrowUpRight, Sparkles } from "lucide-react";
import type { ReactNode } from "react";

import type { AssistantSkillSelection } from "@/services/api/agent-assistant";
import { ASSISTANT_STARTER_PROMPTS } from "./canvas-assistant-copy";
import { DIRECTOR_STYLE_STARTERS, type DirectorStyleStarter } from "./canvas-assistant-director-actions";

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
    styleStarters?: readonly DirectorStyleStarter[];
    activeStarterId: string | null;
    selectedSkills: readonly AssistantSkillSelection[];
    startersDisabled?: boolean;
    onSelectStarter: (starter: AssistantPageStarter) => void;
    onSelectStyleStarter?: (starter: DirectorStyleStarter) => void;
};

export function CanvasAssistantPageLaunchpad({
    heroTitle,
    heroSubtitle,
    notice,
    composer,
    error,
    starters,
    styleStarters,
    activeStarterId,
    selectedSkills,
    startersDisabled = false,
    onSelectStarter,
    onSelectStyleStarter,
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
                {styleStarters?.length && onSelectStyleStarter ? (
                    <section className="canvas-assistant-page-style-row" aria-label="导演风格模板">
                        <span className="canvas-assistant-page-style-label">导演风格起手</span>
                        <div className="canvas-assistant-page-style-chips">
                            {styleStarters.map((starter) => (
                                <button
                                    key={starter.id}
                                    type="button"
                                    className="canvas-assistant-page-style-chip"
                                    title={starter.hint}
                                    disabled={startersDisabled}
                                    onClick={() => onSelectStyleStarter(starter)}
                                >
                                    {starter.label}
                                </button>
                            ))}
                        </div>
                    </section>
                ) : null}
            </div>
        </div>
    );
}

const SIDEBAR_EMPTY_STARTER_META = [
    { title: "拆分分镜", desc: "按剧本生成结构化分镜板与首帧规划" },
    { title: "完善选中镜头", desc: "补全选中节点的画面构图与运镜描述" },
    { title: "整理画布", desc: "理清节点分组、连线与待生成任务" },
] as const;

export function CanvasAssistantSidebarEmptyState({ onPickDraft }: { onPickDraft: (draft: string) => void }) {
    return (
        <div className="canvas-assistant-empty">
            <div className="canvas-assistant-empty-head">
                <span className="canvas-assistant-empty-mark" aria-hidden="true">
                    <Sparkles size={16} />
                </span>
                <h3>想在这张画布上做什么？</h3>
                <p className="canvas-assistant-empty-sub">拆解分镜、润色镜头提示词，或拖入参考图与文档。</p>
            </div>
            {ASSISTANT_STARTER_PROMPTS.slice(0, 3).map((prompt, index) => (
                <button key={prompt} type="button" className="canvas-assistant-starter" onClick={() => onPickDraft(prompt)}>
                    <span className="canvas-assistant-starter-copy">
                        <span className="canvas-assistant-starter-title">{SIDEBAR_EMPTY_STARTER_META[index].title}</span>
                        <span className="canvas-assistant-starter-desc">{SIDEBAR_EMPTY_STARTER_META[index].desc}</span>
                    </span>
                    <ArrowUpRight className="canvas-assistant-starter-arrow" size={15} aria-hidden="true" />
                </button>
            ))}
            <div className="canvas-assistant-style-pack-block" aria-label="导演风格起手模板">
                <span className="canvas-assistant-style-pack-label">导演风格模板</span>
                <div className="canvas-assistant-style-pack-grid">
                    {DIRECTOR_STYLE_STARTERS.map((starter) => (
                        <button
                            key={starter.id}
                            type="button"
                            className="canvas-assistant-style-pack-chip"
                            title={starter.hint}
                            onClick={() => onPickDraft(starter.draft)}
                        >
                            {starter.label}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}
