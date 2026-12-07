// 合并密集的文本与思考分片。流状态仍立即更新，终态照常直接提交。
export function createAssistantStreamRender(render: () => void) {
    let timer: number | undefined;
    return {
        schedule() {
            if (timer !== undefined) return;
            timer = window.setTimeout(() => {
                timer = undefined;
                render();
            }, 32);
        },
        cancel() {
            window.clearTimeout(timer);
            timer = undefined;
        },
    };
}
