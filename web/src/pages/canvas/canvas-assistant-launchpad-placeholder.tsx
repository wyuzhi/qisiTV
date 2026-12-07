import { useEffect, useRef, useState } from "react";

const EXAMPLES = [
    ["用 Wan 3.0", " 做一支咖啡品牌广告"],
    ["用 MiniMax H3", " 拍一集悬疑短剧"],
    ["把这段剧本", "拆成 6 个分镜"],
    ["把这段口播", "剪成 30 秒竖屏视频"],
    ["给短剧预告", "写一版旁白和字幕"],
] as const;
const TYPING_RHYTHM_MS = [72, 54, 94, 59, 112, 65, 82];
const PHRASE_PAUSE_MS = 260;
const READING_PAUSE_MS = 2650;
const ERASE_INTERVAL_MS = 35;
const BETWEEN_EXAMPLES_MS = 530;

const FRAMES = EXAMPLES.flatMap(([lead, detail]) => {
    const characters = Array.from(lead + detail);
    const leadLength = Array.from(lead).length;
    const typing = characters.map((_, index) => ({
        text: characters.slice(0, index).join(""),
        duration: index === leadLength ? PHRASE_PAUSE_MS : TYPING_RHYTHM_MS[index % TYPING_RHYTHM_MS.length],
    }));
    const erasing = characters.slice(1).map((_, index) => ({
        text: characters.slice(0, characters.length - 1 - index).join(""),
        duration: ERASE_INTERVAL_MS,
    }));
    return [
        ...typing,
        { text: lead + detail, duration: READING_PAUSE_MS },
        ...erasing,
        { text: "", duration: BETWEEN_EXAMPLES_MS },
    ];
});

export function CanvasAssistantLaunchpadPlaceholder({ active, fallback }: { active: boolean; fallback: string }) {
    const [motionAllowed, setMotionAllowed] = useState(false);
    const [frame, setFrame] = useState(FRAMES[0]);
    const frameIndex = useRef(0);

    useEffect(() => {
        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
        let timer: number;

        function scheduleFrame() {
            timer = window.setTimeout(() => {
                frameIndex.current = (frameIndex.current + 1) % FRAMES.length;
                setFrame(FRAMES[frameIndex.current]);
                scheduleFrame();
            }, FRAMES[frameIndex.current].duration);
        }

        function sync() {
            window.clearTimeout(timer);
            setMotionAllowed(!reducedMotion.matches);
            if (active && !reducedMotion.matches && !document.hidden) scheduleFrame();
        }

        sync();
        reducedMotion.addEventListener("change", sync);
        document.addEventListener("visibilitychange", sync);
        return () => {
            window.clearTimeout(timer);
            reducedMotion.removeEventListener("change", sync);
            document.removeEventListener("visibilitychange", sync);
        };
    }, [active]);

    if (!active || !motionAllowed) return fallback;

    return <span className="canvas-assistant-launchpad-example" data-hold={frame.duration === READING_PAUSE_MS || undefined}>{frame.text}</span>;
}
