import { App } from "antd";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { canAdoptManagedMediaReview, mergeManagedBeefTVCatalog, shouldRefreshBeefTVCatalog } from "@/lib/managed-beeftv-catalog";
import { localWorkspaceConfig } from "@/lib/user-session";
import { cancelBeefTVConnection, disconnectBeefTVConnection, getBeefTVConnection, getBeefTVConnectionEpoch, openBeefTVWallet, setBeefTVActiveSpace, startBeefTVConnection, syncBeefTVConnection, type BeefTVConnectionSummary } from "@/services/api/beeftv-connection";
import { getLocalModelConfig } from "@/services/api/workspace";
import { acceptExternalModelConfig, getModelConfigPersistenceState, withoutModelConfigAutosave } from "@/services/model-config-repository";
import { normalizeConfigSnapshot, useConfigStore } from "@/stores/use-config-store";

const BeefTVConnectionContext = createContext<ReturnType<typeof useConnectionState> | null>(null);
const LIFECYCLE_SYNC_THROTTLE_MS = 5_000;

export function BeefTVConnectionProvider({ children }: { children: ReactNode }) {
    const connection = useConnectionState();
    return <BeefTVConnectionContext.Provider value={connection}>{children}</BeefTVConnectionContext.Provider>;
}

export function useBeefTVConnection() {
    const connection = useContext(BeefTVConnectionContext);
    if (!connection) throw new Error("BeefTVConnectionProvider is required");
    return connection;
}

export function useOptionalBeefTVConnection() {
    return useContext(BeefTVConnectionContext);
}

function validCatalogRevision(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function shouldSyncManagedBeefTVRevision(
    previousState: string | undefined,
    summary: Pick<BeefTVConnectionSummary, "state" | "catalogConfigRevision">,
    appliedCatalogRevision: number | null,
    initialHydratedRevision: number,
) {
    const nextRevision = validCatalogRevision(summary.catalogConfigRevision);
    if (summary.state === "connected") {
        if (appliedCatalogRevision === null) {
            if (previousState && previousState !== "connected") return true;
            return nextRevision > initialHydratedRevision;
        }
        if (nextRevision > appliedCatalogRevision) {
            return true;
        }
    }
    return shouldRefreshBeefTVCatalog(previousState, summary.state);
}

function pollIntervalForSummary(summary: BeefTVConnectionSummary | null | undefined) {
    const state = summary?.state;
    if (state === "pending" || state === "connecting") return 2000;
    if (summary?.catalogSyncing) return 1000;
    return 30000;
}

function useConnectionState() {
    const { message } = App.useApp();
    const [connection, setConnection] = useState<BeefTVConnectionSummary | null>(null);
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(true);
    const [syncing, setSyncing] = useState(false);
    const [catalogSyncFailed, setCatalogSyncFailed] = useState(false);
    const [balanceRefreshFailed, setBalanceRefreshFailed] = useState(false);
    const [catalogConfigRevision, setCatalogConfigRevision] = useState<number>(0);
    const currentConnection = useRef<BeefTVConnectionSummary | null>(null);
    const initialHydratedRevision = useRef<number>(getModelConfigPersistenceState().revision);
    const appliedCatalogRevision = useRef<number | null>(null);
    const desiredCatalogRevision = useRef<number>(0);
    const catalogSync = useRef<{ state: string; targetRevision: number; selection: string; mediaReviewSelection: string; hadUnsavedLocalEdit: boolean; adopt: boolean; pending: boolean } | null>(null);
    const actionPending = useRef(false);
    const lifecycleSyncInFlight = useRef(false);
    const lastLifecycleSyncAt = useRef(0);
    const mutationSeq = useRef(0);
    const scheduleNextPoll = useRef<((summary?: BeefTVConnectionSummary | null) => void) | null>(null);

    const recordCatalogConfigRevision = (revision: number) => {
        if (!Number.isSafeInteger(revision) || revision < 0) return;
        const next = appliedCatalogRevision.current === null ? revision : Math.max(appliedCatalogRevision.current, revision);
        appliedCatalogRevision.current = next;
        desiredCatalogRevision.current = Math.max(desiredCatalogRevision.current, next);
        setCatalogConfigRevision(next);
    };

    const runCatalogReload = async (intent: { state: string; targetRevision: number; selection: string; mediaReviewSelection: string; hadUnsavedLocalEdit: boolean; adopt: boolean; pending: boolean }) => {
        catalogSync.current = intent;
        intent.pending = true;
        setSyncing(true);
        try {
            const result = await getLocalModelConfig();
            if (catalogSync.current !== intent) return;
            const current = useConfigStore.getState().config;
            const persistence = getModelConfigPersistenceState();
            const nextConfig = localWorkspaceConfig(normalizeConfigSnapshot({
                config: mergeManagedBeefTVCatalog(
                    current,
                    result.config,
                    intent.adopt && current.assistantModel === intent.selection,
                    canAdoptManagedMediaReview({
                        beforeMediaReview: intent.mediaReviewSelection,
                        currentMediaReview: current.mediaReviewModel,
                        hadUnsavedLocalEdit: intent.hadUnsavedLocalEdit,
                        isDirty: persistence.dirty,
                        serverRevision: result.revision,
                        localRevision: persistence.revision,
                    }),
                ),
            }).config);
            withoutModelConfigAutosave(() => {
                useConfigStore.getState().replaceConfig(nextConfig);
            });
            acceptExternalModelConfig(nextConfig, result.revision);
            recordCatalogConfigRevision(intent.targetRevision);
            catalogSync.current = null;
            setCatalogSyncFailed(false);
        } catch {
            if (catalogSync.current === intent) setCatalogSyncFailed(true);
        } finally {
            intent.pending = false;
            const latest = currentConnection.current;
            const applied = appliedCatalogRevision.current ?? 0;
            const needsFollowUp = catalogSync.current === null && latest?.state === "connected" && desiredCatalogRevision.current > applied;
            if (needsFollowUp) {
                const followUp = {
                    state: latest.state,
                    targetRevision: desiredCatalogRevision.current,
                    selection: useConfigStore.getState().config.assistantModel,
                    mediaReviewSelection: useConfigStore.getState().config.mediaReviewModel,
                    hadUnsavedLocalEdit: getModelConfigPersistenceState().dirty,
                    adopt: false,
                    pending: false,
                };
                void runCatalogReload(followUp);
            } else if (!catalogSync.current || catalogSync.current === intent) {
                setSyncing(false);
            }
        }
    };

    const applyConnection = async (summary: BeefTVConnectionSummary, options?: { allowRetry?: boolean }) => {
        const previousState = currentConnection.current?.state;
        currentConnection.current = summary;
        setConnection(summary);
        scheduleNextPoll.current?.(summary);
        const nextRevision = validCatalogRevision(summary.catalogConfigRevision);
        if (nextRevision > desiredCatalogRevision.current) {
            desiredCatalogRevision.current = nextRevision;
        }
        const retry = catalogSync.current?.state === summary.state ? catalogSync.current : null;
        if (retry?.pending) return;
        const needsSync = shouldSyncManagedBeefTVRevision(previousState, summary, appliedCatalogRevision.current, initialHydratedRevision.current);
        if (!needsSync && !(retry && options?.allowRetry)) {
            if (summary.state === "connected") {
                const baseline = appliedCatalogRevision.current === null
                    ? Math.max(nextRevision, initialHydratedRevision.current)
                    : nextRevision;
                recordCatalogConfigRevision(baseline);
            }
            if (!retry) {
                catalogSync.current = null;
                setCatalogSyncFailed(false);
            }
            return;
        }
        const intent = retry || {
            state: summary.state,
            targetRevision: nextRevision,
            selection: useConfigStore.getState().config.assistantModel,
            mediaReviewSelection: useConfigStore.getState().config.mediaReviewModel,
            hadUnsavedLocalEdit: getModelConfigPersistenceState().dirty,
            adopt: summary.state === "connected" && Boolean(previousState && previousState !== "connected"),
            pending: false,
        };
        intent.targetRevision = Math.max(intent.targetRevision, nextRevision);
        await runCatalogReload(intent);
    };

    const refresh = async (options?: { allowRetry?: boolean }) => applyConnection(await getBeefTVConnection(), options);

    useEffect(() => {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (summary = currentConnection.current) => {
            clearTimeout(timer);
            if (stopped) return;
            timer = setTimeout(poll, pollIntervalForSummary(summary));
        };
        scheduleNextPoll.current = arm;
        const poll = async () => {
            if (!actionPending.current) {
                const epoch = getBeefTVConnectionEpoch();
                const seq = mutationSeq.current;
                try {
                    const summary = await getBeefTVConnection();
                    if (!stopped && !actionPending.current && epoch === getBeefTVConnectionEpoch() && seq === mutationSeq.current) {
                        await applyConnection(summary);
                    }
                } catch { /* 后台状态读取失败时保留已确认的连接，手动操作显示错误。 */ }
            }
            if (!stopped) {
                setLoading(false);
                arm();
            }
        };
        const syncOnWake = async () => {
            if (stopped || actionPending.current || lifecycleSyncInFlight.current) return;
            const currentState = currentConnection.current?.state;
            if (currentState !== "connected" && currentState !== "catalog_failed") return;
            const now = Date.now();
            if (now - lastLifecycleSyncAt.current < LIFECYCLE_SYNC_THROTTLE_MS) return;
            lastLifecycleSyncAt.current = now;
            lifecycleSyncInFlight.current = true;
            const epoch = getBeefTVConnectionEpoch();
            const seq = mutationSeq.current;
            try {
                const summary = await syncBeefTVConnection();
                if (!stopped && !actionPending.current && epoch === getBeefTVConnectionEpoch() && seq === mutationSeq.current) {
                    await applyConnection(summary);
                }
            } catch { /* 切回前台静默检查失败时不打扰用户。 */ }
            finally {
                lifecycleSyncInFlight.current = false;
            }
        };
        const onVisible = () => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            void syncOnWake();
        };
        const onOnline = () => {
            void syncOnWake();
        };
        const onExternalConnectionRefresh = () => {
            if (stopped || actionPending.current) return;
            const epoch = getBeefTVConnectionEpoch();
            const seq = mutationSeq.current;
            void getBeefTVConnection()
                .then((summary) => {
                    if (!stopped && !actionPending.current && epoch === getBeefTVConnectionEpoch() && seq === mutationSeq.current) {
                        return applyConnection(summary);
                    }
                    return undefined;
                })
                .catch(() => {});
        };
        if (typeof window !== "undefined") {
            window.addEventListener("focus", onVisible);
            window.addEventListener("online", onOnline);
            window.addEventListener("beeftv:connection-refresh", onExternalConnectionRefresh);
        }
        if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", onVisible);
        }
        void poll();
        return () => {
            stopped = true;
            scheduleNextPoll.current = null;
            clearTimeout(timer);
            if (typeof window !== "undefined") {
                window.removeEventListener("focus", onVisible);
                window.removeEventListener("online", onOnline);
                window.removeEventListener("beeftv:connection-refresh", onExternalConnectionRefresh);
            }
            if (typeof document !== "undefined") {
                document.removeEventListener("visibilitychange", onVisible);
            }
        };
    }, []);

    const runAction = async (action: () => Promise<BeefTVConnectionSummary>, options?: { allowRetry?: boolean }) => {
        if (actionPending.current) return;
        actionPending.current = true;
        mutationSeq.current += 1;
        setBusy(true);
        const previous = currentConnection.current;
        try {
            await applyConnection(await action(), options);
        } catch (error) {
            try { await refresh(); } catch { setConnection(previous); }
            message.error(error instanceof Error ? error.message : "无法更新 BeefTV 连接，请重试");
        } finally {
            actionPending.current = false;
            setLoading(false);
            setBusy(false);
        }
    };

    const connect = () => runAction(async () => {
        const state = currentConnection.current?.state;
        if (state === "expired" || state === "revoked" || state === "rejected") await disconnectBeefTVConnection();
        setConnection({ state: "connecting", hasCredential: currentConnection.current?.hasCredential || false });
        return startBeefTVConnection();
    });

    const retryCatalog = () => {
        const current = currentConnection.current;
        if (current?.catalogFailed || current?.state === "catalog_failed") return connect();
        return runAction(getBeefTVConnection, { allowRetry: true });
    };

    const refreshBalance = async () => {
        if (actionPending.current) return;
        const epoch = getBeefTVConnectionEpoch();
        const seq = mutationSeq.current;
        try {
            const summary = await getBeefTVConnection(undefined, { refresh: true });
            if (!actionPending.current && epoch === getBeefTVConnectionEpoch() && seq === mutationSeq.current) {
                mutationSeq.current += 1;
                setBalanceRefreshFailed(false);
                await applyConnection(summary);
            }
        } catch {
            if (epoch === getBeefTVConnectionEpoch() && seq === mutationSeq.current) {
                setBalanceRefreshFailed(true);
            }
        }
    };

    const applySummary = (summary: BeefTVConnectionSummary) => {
        mutationSeq.current += 1;
        setBalanceRefreshFailed(false);
        void applyConnection(summary);
    };

    const getMutationSeq = () => mutationSeq.current;

    const applyBalanceCnyIfCurrent = (expectedSeq: number, balanceCny: string) => {
        if (actionPending.current || expectedSeq !== mutationSeq.current) return false;
        const current = currentConnection.current;
        if (!current || !/^\d+(?:\.\d{2})?$/.test(balanceCny)) return false;
        const nextBalance = balanceCny === "0.00" ? "zero" : "available";
        mutationSeq.current += 1;
        setBalanceRefreshFailed(false);
        if (current.balanceCny === balanceCny && current.balance === nextBalance) return true;
        void applyConnection({ ...current, balance: nextBalance, balanceCny });
        return true;
    };

    const switchActiveSpace = async (teamId: string): Promise<boolean> => {
        if (actionPending.current) return false;
        actionPending.current = true;
        mutationSeq.current += 1;
        setBusy(true);
        const previous = currentConnection.current;
        try {
            const next = await setBeefTVActiveSpace(teamId);
            await applyConnection(next);
            if (next.activeTeamId) {
                const label = next.activeTeamName || next.activeTeamId;
                message.success(`已切换到「${label}」，官方算力将从团队共享池扣费`);
            } else {
                message.success("已切回个人空间，官方算力将消耗个人余额");
            }
            return true;
        } catch (error) {
            if (previous) setConnection(previous);
            message.error(error instanceof Error ? error.message : "切换工作空间失败，请重试");
            return false;
        } finally {
            actionPending.current = false;
            setBusy(false);
        }
    };

    return {
        connection,
        busy,
        loading,
        syncing,
        catalogConfigRevision,
        balanceRefreshFailed,
        catalogSyncFailed: catalogSyncFailed || Boolean(connection?.catalogFailed || connection?.state === "catalog_failed"),
        connect,
        cancel: () => runAction(cancelBeefTVConnection),
        disconnect: () => runAction(disconnectBeefTVConnection),
        refresh: () => runAction(getBeefTVConnection, { allowRetry: true }),
        refreshBalance,
        switchActiveSpace,
        noteCatalogConfigRevision: recordCatalogConfigRevision,
        getMutationSeq,
        applySummary,
        applyBalanceCnyIfCurrent,
        retryCatalog,
        openAccount: () => openBeefTVWallet().catch((error) => message.error(error instanceof Error ? error.message : "无法打开 BeefTV 账户")),
    };
}
