export type RecoveryChannel = { id: string; name: string; baseUrl: string };
type Picker = (channels: RecoveryChannel[], providerId: string, signal?: AbortSignal) => Promise<RecoveryChannel>;
let picker: Picker | undefined;

export function registerTaskRecoveryChannelPicker(value: Picker) {
    picker = value;
    return () => { if (picker === value) picker = undefined; };
}

export function chooseTaskRecoveryChannel(channels: RecoveryChannel[], providerId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!channels.length) throw new Error("请在模型配置中连接原任务使用的 qisi API 或 LikeAI 渠道，然后点击取回原结果。");
    if (!picker) throw new Error("请返回任务详情，选择原渠道后取回结果。");
    return picker(channels, providerId, signal);
}
