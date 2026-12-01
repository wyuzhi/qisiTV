import { App, Select } from "antd";
import { useEffect } from "react";
import { registerTaskRecoveryChannelPicker, type RecoveryChannel } from "@/lib/task-recovery-channel";

/** Mounted under the existing App context, so legacy folder recovery follows the active theme and focus handling. */
export function TaskRecoveryChannelPicker() {
    const { modal } = App.useApp();
    useEffect(() => registerTaskRecoveryChannelPicker((channels, providerId, signal) => new Promise<RecoveryChannel>((resolve, reject) => {
        let selected = channels[0];
        const cancel = () => reject(new DOMException("已取消选择原任务渠道", "AbortError"));
        const dialog = modal.confirm({
            title: "这个任务是在哪个模型渠道生成的？",
            content: <div className="flex flex-col gap-2"><p>请选择生成时使用的账号和渠道，以查询原任务 {providerId} 的结果。</p>
                <Select aria-label="原任务使用的模型渠道" defaultValue={selected.id} options={channels.map(channel => ({ value: channel.id, label: channel.name + " · " + channel.baseUrl }))}
                    onChange={id => { selected = channels.find(channel => channel.id === id)!; }} /></div>,
            okText: "查询原任务", cancelText: "取消",
            onOk: () => { resolve(selected); }, onCancel: cancel,
            afterClose: () => { signal?.removeEventListener("abort", abort); cancel(); },
        });
        const abort = () => { dialog.destroy(); cancel(); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
    })), [modal]);
    return null;
}
