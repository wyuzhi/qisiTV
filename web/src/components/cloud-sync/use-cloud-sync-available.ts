import { useEffect, useState } from "react";

import { useOptionalBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { isBeefTVAuthenticated } from "@/services/api/beeftv-connection";
import { getCloudSyncStatus, type CloudSyncStatus } from "@/services/api/cloud-sync";

const CLOUD_SYNC_AVAILABILITY_TTL_MS = 60_000;

type AvailabilityCache = {
    key: string;
    enabled: boolean;
    checkedAt: number;
};

let cachedAvailability: AvailabilityCache | null = null;
let inflightKey = "";
let inflightCheck: Promise<boolean> | null = null;

export function resetCloudSyncAvailabilityCache(): void {
    cachedAvailability = null;
    inflightKey = "";
    inflightCheck = null;
}

export function getCachedCloudSyncAvailability(accountKey: string, now: () => number = Date.now): boolean | null {
    if (!accountKey || !cachedAvailability || cachedAvailability.key !== accountKey) {
        return null;
    }
    if (now() - cachedAvailability.checkedAt >= CLOUD_SYNC_AVAILABILITY_TTL_MS) {
        return null;
    }
    return cachedAvailability.enabled;
}

export async function resolveCloudSyncAvailability(
    accountKey: string,
    fetcher: (signal?: AbortSignal) => Promise<CloudSyncStatus> = getCloudSyncStatus,
    now: () => number = Date.now,
): Promise<boolean> {
    if (!accountKey) {
        return false;
    }
    const cached = getCachedCloudSyncAvailability(accountKey, now);
    if (cached !== null) {
        return cached;
    }
    if (inflightCheck && inflightKey === accountKey) {
        return inflightCheck;
    }
    const promise = fetcher()
        .then((status) => {
            const enabled = Boolean(status?.connected && status?.enabled);
            cachedAvailability = { key: accountKey, enabled, checkedAt: now() };
            return enabled;
        })
        .catch(() => false)
        .finally(() => {
            if (inflightCheck === promise) {
                inflightCheck = null;
                inflightKey = "";
            }
        });
    inflightKey = accountKey;
    inflightCheck = promise;
    return promise;
}

export function useCloudSyncAccountKey(): string {
    const beeftvConn = useOptionalBeefTVConnection();
    const summary = beeftvConn?.connection;
    const authenticated = isBeefTVAuthenticated(summary);
    return authenticated
        ? [summary?.account?.id ?? "", summary?.credentialRef ?? "", summary?.connectedAt ?? ""].join(":")
        : "";
}

/**
 * Queries whether cloud sync is enabled for the currently authenticated BeefTV account.
 * Makes zero network calls when disconnected; hides beta/disabled UI for non-allowlisted users.
 */
export function useCloudSyncAvailable(): boolean {
    const accountKey = useCloudSyncAccountKey();

    const [available, setAvailable] = useState<boolean>(
        () => (accountKey ? getCachedCloudSyncAvailability(accountKey) === true : false),
    );

    useEffect(() => {
        if (!accountKey) {
            setAvailable(false);
            return;
        }
        const cached = getCachedCloudSyncAvailability(accountKey);
        if (cached !== null) {
            setAvailable(cached);
            return;
        }
        let cancelled = false;
        void resolveCloudSyncAvailability(accountKey).then((enabled) => {
            if (!cancelled) {
                setAvailable(enabled);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [accountKey]);

    return available;
}
