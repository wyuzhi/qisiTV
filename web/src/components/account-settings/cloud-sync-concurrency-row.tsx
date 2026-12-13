import { useEffect, useState } from "react";
import { App, Slider } from "antd";

import {
    clampCloudSyncConcurrency,
    MAX_CLOUD_SYNC_CONCURRENCY,
    MIN_CLOUD_SYNC_CONCURRENCY,
    normalizeCloudSyncConcurrency,
} from "@/services/api/workspace-settings";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";

/** 云同步同时传输的文件数：默认 6，千兆宽带可调高，网络不稳时调低。 */
export function CloudSyncConcurrencyRow() {
    const { message } = App.useApp();
    const saved = useWorkspaceSettingsStore((state) => normalizeCloudSyncConcurrency(state.preferences.cloudSyncConcurrency));
    const update = useWorkspaceSettingsStore((state) => state.updateSettings);
    const [draft, setDraft] = useState(saved);

    useEffect(() => setDraft(saved), [saved]);

    const commit = async (value: number) => {
        const next = clampCloudSyncConcurrency(value);
        setDraft(next);
        if (next === normalizeCloudSyncConcurrency(useWorkspaceSettingsStore.getState().preferences.cloudSyncConcurrency)) return;
        const ok = await update({ cloudSyncConcurrency: next });
        if (!ok) {
            setDraft(normalizeCloudSyncConcurrency(useWorkspaceSettingsStore.getState().preferences.cloudSyncConcurrency));
            message.error("云同步并发数保存失败，请重试");
        }
    };

    return (
        <div className="account-setting-row">
            <div>
                <h3>云同步并发数</h3>
                <p>上传和拉取素材时同时传输的文件数，修改后立即生效。默认 6；宽带够快可调到 8–12，网络不稳建议 2–4</p>
            </div>
            <div className="account-concurrency-controls">
                <Slider
                    className="account-concurrency-slider"
                    min={MIN_CLOUD_SYNC_CONCURRENCY}
                    max={MAX_CLOUD_SYNC_CONCURRENCY}
                    step={1}
                    value={draft}
                    ariaLabelForHandle="云同步并发数滑块"
                    ariaValueTextFormatterForHandle={(value) => `${value ?? draft} 个`}
                    tooltip={{ formatter: (value) => `${value ?? draft} 个` }}
                    onChange={(value) => setDraft(clampCloudSyncConcurrency(value))}
                    onChangeComplete={(value) => void commit(value)}
                />
                <span className="account-concurrency-unit min-w-[2.5rem] text-right tabular-nums" aria-live="polite">{draft} 个</span>
            </div>
        </div>
    );
}
