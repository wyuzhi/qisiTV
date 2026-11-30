import { useCallback, useEffect, useRef, useState } from "react";

import {
    getWebSearchConfig,
    testWebSearchConfig,
    updateWebSearchConfig,
    type TestWebSearchInput,
    type TestWebSearchResult,
    type UpdateWebSearchConfigInput,
    type WebSearchConfig,
} from "@/services/api/web-search";

export function useWebSearchSetting(enabled = true) {
    const [config, setConfig] = useState<WebSearchConfig | null>(null);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [error, setError] = useState("");
    const loadSeq = useRef(0);
    const saveSeq = useRef(0);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const refresh = useCallback(async (signal?: AbortSignal) => {
        const seq = ++loadSeq.current;
        const saveAtStart = saveSeq.current;
        setLoading(true);
        setError("");
        try {
            const next = await getWebSearchConfig(signal);
            if (!mounted.current || seq !== loadSeq.current || saveAtStart !== saveSeq.current) {
                return null;
            }
            setConfig(next);
            return next;
        } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") return null;
            if (!mounted.current || seq !== loadSeq.current || saveAtStart !== saveSeq.current) return null;
            setError(err instanceof Error && err.message ? err.message : "无法读取联网搜索设置");
            return null;
        } finally {
            if (mounted.current && seq === loadSeq.current) {
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        void refresh(controller.signal);
        return () => controller.abort();
    }, [enabled, refresh]);

    const save = useCallback(async (input: UpdateWebSearchConfigInput): Promise<WebSearchConfig | null> => {
        const seq = ++saveSeq.current;
        setSaving(true);
        setError("");
        try {
            const next = await updateWebSearchConfig(input);
            if (!mounted.current || seq !== saveSeq.current) return null;
            setConfig(next);
            return next;
        } catch (err) {
            if (!mounted.current || seq !== saveSeq.current) return null;
            setError(err instanceof Error && err.message ? err.message : "保存联网搜索设置失败");
            return null;
        } finally {
            if (mounted.current && seq === saveSeq.current) {
                setSaving(false);
            }
        }
    }, []);

    const test = useCallback(async (input: TestWebSearchInput = {}): Promise<TestWebSearchResult | null> => {
        setTesting(true);
        setError("");
        try {
            return await testWebSearchConfig(input);
        } catch (err) {
            if (mounted.current) {
                setError(err instanceof Error && err.message ? err.message : "联网搜索测试失败");
            }
            return null;
        } finally {
            if (mounted.current) {
                setTesting(false);
            }
        }
    }, []);

    return { config, loading, saving, testing, error, refresh, save, test };
}
