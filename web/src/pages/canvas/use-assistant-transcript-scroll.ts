import { useCallback, useLayoutEffect, useRef, useState } from "react";

const FOLLOW_DISTANCE = 16;

function distanceFromLatest(log: HTMLDivElement) {
    return log.scrollHeight - log.clientHeight - log.scrollTop;
}

export function useAssistantTranscriptScroll(identity: string, visible: boolean, latestTurnId?: string) {
    const logRef = useRef<HTMLDivElement>(null);
    const threadRef = useRef<HTMLDivElement>(null);
    const following = useRef(true);
    const lastScrollTop = useRef(0);
    const followRequested = useRef(false);
    const [scrolledBack, setScrolledBack] = useState(false);

    const followLatest = useCallback(() => {
        following.current = true;
        const log = logRef.current;
        if (log) {
            if (distanceFromLatest(log) > 1) log.scrollTop = log.scrollHeight;
            lastScrollTop.current = log.scrollTop;
        }
        setScrolledBack(false);
    }, []);

    const followAfterSend = useCallback(() => {
        followRequested.current = true;
    }, []);

    const onScroll = useCallback(() => {
        const log = logRef.current;
        if (!log) return;
        if (distanceFromLatest(log) <= FOLLOW_DISTANCE) following.current = true;
        // 内容在程序滚动与 scroll 事件之间增长时，只有向上移动才表示用户离开了底部。
        else if (log.scrollTop < lastScrollTop.current - 1) following.current = false;
        lastScrollTop.current = log.scrollTop;
        setScrolledBack(!following.current);
    }, []);

    useLayoutEffect(() => {
        // 完整回复落地时先展示结尾，即使这轮生成期间曾手动向上回看。
        followLatest();
    }, [identity, latestTurnId, followLatest]);

    useLayoutEffect(() => {
        if (!followRequested.current || !logRef.current) return;
        followRequested.current = false;
        followLatest();
    });

    useLayoutEffect(() => {
        const log = logRef.current;
        const thread = threadRef.current;
        if (!visible || !log || !thread) return;
        const observer = new ResizeObserver(() => {
            if (following.current) followLatest();
            else onScroll();
        });
        observer.observe(log);
        observer.observe(thread);
        return () => observer.disconnect();
    }, [followLatest, onScroll, visible]);

    return { logRef, threadRef, scrolledBack, followLatest, followAfterSend, onScroll };
}
