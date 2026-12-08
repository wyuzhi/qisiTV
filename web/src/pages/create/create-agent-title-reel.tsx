import { useEffect, useRef } from "react";
import "../canvas/canvas-assistant-brand.css";

const ACTIONS = ["搞创作", "拍短剧", "做广告", "写脚本", "画分镜", "做动画", "剪视频"] as const;
const REEL_ROWS = [...ACTIONS, ACTIONS[0]];
const COLUMNS = [0, 1, 2] as const;
const PHRASE_INTERVAL_MS = 3450;
const ROLL_DURATION_MS = 370;
const COLUMN_DELAY_MS = 75;
const LOOP_DURATION_MS = PHRASE_INTERVAL_MS * ACTIONS.length;
const ROLL_START_MS = PHRASE_INTERVAL_MS - ROLL_DURATION_MS;
const LIGHT_SWEEP_MS = 1050;

const rowPosition = (index: number) => `translateY(${-index * 100 / REEL_ROWS.length}%)`;
const REEL_KEYFRAMES: Keyframe[] = ACTIONS.flatMap((_, index) => [
    { offset: index * PHRASE_INTERVAL_MS / LOOP_DURATION_MS, transform: rowPosition(index) },
    {
        offset: (index * PHRASE_INTERVAL_MS + ROLL_START_MS) / LOOP_DURATION_MS,
        transform: rowPosition(index),
        easing: "cubic-bezier(.4, 0, .25, 1)",
    },
]);
REEL_KEYFRAMES.push({ offset: 1, transform: rowPosition(ACTIONS.length) });

export function CreateAgentTitle({ brandName }: { brandName: string }) {
    const titleRef = useRef<HTMLSpanElement>(null);
    const beamRef = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        const title = titleRef.current;
        const beam = beamRef.current;
        if (!title || !beam) return;

        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
        const tracks = title.querySelectorAll<HTMLSpanElement>(".canvas-assistant-page-hero-reel-track");
        // Start both copies together so the highlight stays on the moving glyphs.
        const reels = Array.from(tracks, (track, index) => track.animate(REEL_KEYFRAMES, {
            duration: LOOP_DURATION_MS,
            delay: (index % COLUMNS.length) * COLUMN_DELAY_MS,
            iterations: Infinity,
            fill: "both",
        }));
        let sweep: Animation | undefined;

        const syncPlayback = () => {
            if (reducedMotion.matches || document.hidden) sweep?.cancel();
            for (const animation of reels) {
                if (reducedMotion.matches || document.hidden) {
                    animation.pause();
                    if (reducedMotion.matches) animation.currentTime = 0;
                } else if (animation.playState !== "running") {
                    animation.play();
                }
            }
        };
        const playSweep = (event: PointerEvent) => {
            if (event.pointerType === "touch" || reducedMotion.matches || document.hidden) return;
            sweep?.cancel();
            sweep = beam.animate([
                { maskPosition: "110% center", opacity: 0, offset: 0 },
                { maskPosition: "93.2% center", opacity: 1, offset: .14 },
                { maskPosition: "9.2% center", opacity: 1, offset: .84 },
                { maskPosition: "-10% center", opacity: 0, offset: 1 },
            ], { duration: LIGHT_SWEEP_MS, easing: "cubic-bezier(.28,.06,.45,1)" });
        };

        syncPlayback();
        title.addEventListener("pointerenter", playSweep);
        reducedMotion.addEventListener("change", syncPlayback);
        document.addEventListener("visibilitychange", syncPlayback);
        return () => {
            title.removeEventListener("pointerenter", playSweep);
            reducedMotion.removeEventListener("change", syncPlayback);
            document.removeEventListener("visibilitychange", syncPlayback);
            sweep?.cancel();
            reels.forEach(animation => animation.cancel());
        };
    }, []);

    return (
        <>
            <span className="sr-only">{`和 ${brandName} Agent 一起创作`}</span>
            <span className="canvas-assistant-page-hero-light" ref={titleRef} aria-hidden="true">
                <span className="canvas-assistant-page-hero-greeting"><TitleText brandName={brandName} /></span>
                <span className="canvas-assistant-page-hero-greeting canvas-assistant-page-hero-beam" ref={beamRef}>
                    <TitleText brandName={brandName} />
                </span>
            </span>
        </>
    );
}

function TitleText({ brandName }: { brandName: string }) {
    return (
        <>
            和 <span className="canvas-assistant-brand canvas-assistant-page-hero-brand">{brandName} Agent</span>{" "}
            <span className="canvas-assistant-page-hero-action">
                一起<span className="canvas-assistant-page-hero-reel">
                    <span className="canvas-assistant-page-hero-reel-placeholder">{ACTIONS[0]}</span>
                    <span className="canvas-assistant-page-hero-reel-window">
                        {COLUMNS.map(column => (
                            <span className="canvas-assistant-page-hero-reel-track" key={column}>
                                {REEL_ROWS.map((phrase, index) => <span key={index}>{phrase[column]}</span>)}
                            </span>
                        ))}
                    </span>
                </span>
            </span>
        </>
    );
}
