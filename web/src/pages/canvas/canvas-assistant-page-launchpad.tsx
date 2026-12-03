import { Popover, Tooltip } from "antd";
import { ArrowUpRight, ChevronDown, Clapperboard, Film, Palette, Scissors, ShieldCheck, Sparkles } from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";

import type { AssistantSkillSelection } from "@/services/api/agent-assistant";
import { ASSISTANT_STARTER_PROMPTS } from "./canvas-assistant-copy";
import { DIRECTOR_STYLE_STARTERS, type DirectorStyleStarter } from "./canvas-assistant-director-actions";

export type AssistantPageStarter = {
    id: string;
    skillId: string;
    title: string;
    shortTitle?: string;
    description: string;
    prompt: string;
};

type Props = {
    heroEyebrow?: ReactNode;
    heroTitle?: string;
    heroSubtitle?: string;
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

function starterIconFor(id: string): ComponentType<{ size?: number; strokeWidth?: number }> {
    switch (id) {
        case "viral-video-clone":
            return Film;
        case "product-multilingual-ugc":
            return Clapperboard;
        case "talking-head-auto-edit":
            return Scissors;
        case "beeftv-drama-precheck":
            return ShieldCheck;
        default:
            return Sparkles;
    }
}

export function CanvasAssistantPageLaunchpad({
    heroEyebrow,
    heroTitle,
    heroSubtitle,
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
    const [styleMenuOpen, setStyleMenuOpen] = useState(false);

    const activeStarter = starters?.find(
        (starter) => activeStarterId === starter.id || selectedSkills.some((item) => item.skillId === starter.skillId),
    );

    return (
        <div className="canvas-assistant-page-launchpad">
            <div className="canvas-assistant-page-launchpad-inner">
                <div className="canvas-assistant-page-hero">
                    {heroEyebrow ? <div className="canvas-assistant-page-eyebrow">{heroEyebrow}</div> : null}
                    <h1 className="canvas-assistant-page-hero-title">{heroTitle || "开始下一部作品"}</h1>
                    {heroSubtitle ? <p className="canvas-assistant-page-hero-sub">{heroSubtitle}</p> : null}
                </div>

                <div className="canvas-assistant-page-composer-stage">{composer}</div>

                {error}

                {starters?.length || (styleStarters?.length && onSelectStyleStarter) ? (
                    <section className="canvas-assistant-page-starters" aria-label="快捷工作流">
                        <div className="canvas-assistant-page-starter-row">
                            {starters?.map((starter) => {
                                const selected = activeStarterId === starter.id || selectedSkills.some((item) => item.skillId === starter.skillId);
                                const Icon = starterIconFor(starter.id);
                                return (
                                    <Tooltip key={starter.id} title={starter.description} placement="bottom" mouseEnterDelay={0.2}>
                                        <button
                                            type="button"
                                            className="canvas-assistant-page-starter-pill"
                                            aria-label={starter.title}
                                            aria-pressed={selected}
                                            disabled={startersDisabled}
                                            onClick={() => onSelectStarter(starter)}
                                        >
                                            <Icon size={14} strokeWidth={1.75} />
                                            <span>{starter.shortTitle || starter.title}</span>
                                        </button>
                                    </Tooltip>
                                );
                            })}

                            {styleStarters?.length && onSelectStyleStarter ? (
                                <Popover
                                    open={styleMenuOpen && !startersDisabled}
                                    onOpenChange={(next) => setStyleMenuOpen(next && !startersDisabled)}
                                    trigger="click"
                                    placement="bottom"
                                    styles={{
                                        container: {
                                            padding: 6,
                                            background: "var(--popover, var(--card))",
                                            border: "1px solid var(--border)",
                                            borderRadius: 12,
                                        },
                                    }}
                                    content={
                                        <div className="studio-style-popover" role="menu" aria-label="导演风格模板">
                                            {styleStarters.map((starter) => (
                                                <button
                                                    key={starter.id}
                                                    type="button"
                                                    role="menuitem"
                                                    className="studio-style-popover-item"
                                                    disabled={startersDisabled}
                                                    onClick={() => {
                                                        setStyleMenuOpen(false);
                                                        onSelectStyleStarter(starter);
                                                    }}
                                                >
                                                    <span className="studio-style-popover-title">{starter.label}</span>
                                                    <span className="studio-style-popover-hint">{starter.hint}</span>
                                                </button>
                                            ))}
                                        </div>
                                    }
                                >
                                    <button
                                        type="button"
                                        className="canvas-assistant-page-starter-pill"
                                        aria-expanded={styleMenuOpen && !startersDisabled}
                                        disabled={startersDisabled}
                                    >
                                        <Palette size={14} strokeWidth={1.75} />
                                        <span>导演风格</span>
                                        <ChevronDown size={13} strokeWidth={1.8} className="studio-starter-chevron" aria-hidden="true" />
                                    </button>
                                </Popover>
                            ) : null}
                        </div>
                        {activeStarter ? (
                            <p className="canvas-assistant-page-starter-hint" role="status">
                                {activeStarter.description}
                            </p>
                        ) : null}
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
