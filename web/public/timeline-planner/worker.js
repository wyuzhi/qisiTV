// One Go instance per export. All project data stays in this worker.
self.onmessage = async ({ data }) => {
    try {
        importScripts("./wasm_exec.js");
        const response = await fetch("./planner.wasm");
        if (!response.ok) throw new Error(`无法加载时间线规划器（HTTP ${response.status}）`);
        const go = new Go();
        const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), go.importObject);
        self.timelinePlanInput = JSON.stringify(data);
        await go.run(instance);
        if (self.timelinePlanError) throw new Error(self.timelinePlanError);
        if (!self.timelinePlanOutput) throw new Error("时间线规划器没有返回结果");
        self.postMessage({ plan: JSON.parse(self.timelinePlanOutput) });
    } catch (error) {
        self.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
};
