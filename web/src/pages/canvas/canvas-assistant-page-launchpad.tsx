import { Dropdown, Popover } from "antd";
import { ChevronDown, Clapperboard, Film, Palette, Scissors, ShieldCheck, Sparkles } from "lucide-react";
import { useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from "react";

import { ASSISTANT_STARTER_PROMPTS } from "./canvas-assistant-copy";
import { DIRECTOR_STYLE_STARTERS, type DirectorStyleStarter } from "./canvas-assistant-director-actions";
import { dismissLaunchpadMenuOnEscape, getLaunchpadMenuContainer, launchpadMenuAlign, useAssistantMenuPanel } from "./canvas-assistant-launchpad-menu";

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
    heroTitle?: ReactNode;
    heroSubtitle?: string;
    composer: ReactNode;
    error: ReactNode;
    starters?: readonly AssistantPageStarter[];
    styleStarters?: readonly DirectorStyleStarter[];
    activeStarterId: string | null;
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
    startersDisabled = false,
    onSelectStarter,
    onSelectStyleStarter,
}: Props) {
    const [styleMenuOpen, setStyleMenuOpen] = useState(false);
    const styleTrigger = useRef<HTMLButtonElement>(null);
    const stylePanel = useAssistantMenuPanel(styleMenuOpen && !startersDisabled, styleTrigger, true);
    const dismissStyleOnEscape = (event: KeyboardEvent) =>
        dismissLaunchpadMenuOnEscape(event, () => setStyleMenuOpen(false), styleTrigger.current);

    const activeStarter = starters?.find(
        (starter) => activeStarterId === starter.id,
    );

    return (
        <div className="canvas-assistant-page-launchpad">
            <div className="canvas-assistant-launchpad-drag-strip" aria-hidden="true" />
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
                                const selected = activeStarterId === starter.id;
                                const Icon = starterIconFor(starter.id);
                                return (
                                    <button
                                        key={starter.id}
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
                                );
                            })}

                            {styleStarters?.length && onSelectStyleStarter ? (
                                <Popover
                                    open={styleMenuOpen && !startersDisabled}
                                    onOpenChange={(next) => setStyleMenuOpen(next && !startersDisabled)}
                                    trigger="click"
                                    placement="bottom"
                                    align={launchpadMenuAlign}
                                    getPopupContainer={getLaunchpadMenuContainer}
                                    styles={{
                                        container: {
                                            padding: 6,
                                            background: "var(--popover, var(--card))",
                                            border: "1px solid var(--border)",
                                            borderRadius: 12,
                                        },
                                    }}
                                    content={
                                        <div ref={stylePanel} className="studio-style-popover" role="menu" aria-label="导演风格模板" onKeyDownCapture={dismissStyleOnEscape}>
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
                                                    {starter.label}
                                                </button>
                                            ))}
                                        </div>
                                    }
                                >
                                    <button
                                        ref={styleTrigger}
                                        type="button"
                                        className="canvas-assistant-page-starter-pill"
                                        aria-expanded={styleMenuOpen && !startersDisabled}
                                        onKeyDownCapture={styleMenuOpen ? dismissStyleOnEscape : undefined}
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

const SIDEBAR_STARTER_LABELS = ["拆分分镜", "完善选中镜头", "整理画布"] as const;

export function CanvasAssistantSidebarEmptyState({ onPickDraft, disabled }: { onPickDraft: (draft: string) => void; disabled: boolean }) {
    return (
        <div className="canvas-assistant-empty">
            <h3>想和 <span className="canvas-assistant-brand whitespace-nowrap">BeefTV Agent</span> 一起做点什么？</h3>
            <div className="canvas-assistant-empty-actions" role="group" aria-label="创作快捷操作">
                {SIDEBAR_STARTER_LABELS.map((label, index) => (
                    <button key={label} type="button" className="canvas-assistant-empty-action" disabled={disabled}
                        onClick={() => onPickDraft(ASSISTANT_STARTER_PROMPTS[index]!)}>
                        {label}
                    </button>
                ))}
                <Dropdown trigger={["click"]} placement="bottom" disabled={disabled} menu={{
                    items: DIRECTOR_STYLE_STARTERS.map(starter => ({
                        key: starter.id, label: starter.label, onClick: () => onPickDraft(starter.draft),
                    })),
                }}>
                    <button type="button" className="canvas-assistant-empty-action" aria-haspopup="menu" disabled={disabled}>
                        导演风格 <ChevronDown size={12} aria-hidden="true" />
                    </button>
                </Dropdown>
            </div>
        </div>
    );
}
