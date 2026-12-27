import { App } from "antd";
import { createRoot } from "react-dom/client";
import { BeefTVConnectionProvider } from "@/components/layout/beeftv-connection-provider";
import { QISI_API_BASE_URL } from "@/lib/likeai-service";
import { ChannelSettingsPane } from "@/pages/settings/channel-settings-pane";
import { hydrateModelConfig } from "@/services/model-config-repository";
import { createModelChannel, useConfigStore } from "@/stores/use-config-store";

await hydrateModelConfig();
const channels = ["A", "B"].map((id) => createModelChannel({
    id, name: "测试渠道 " + id, apiFormat: "likeai", baseUrl: QISI_API_BASE_URL,
    apiKey: "fixture-" + id, models: id === "A" ? ["doubao_seedance_2_5"] : [],
}));
useConfigStore.setState({ config: { ...useConfigStore.getState().config, channels } });

const requests: { signal?: AbortSignal | null; respond: (response: Response) => void }[] = [];
const original = window.fetch;
window.fetch = (input, init) => {
    if (String(input) !== "/api-service/likeai/task/models") return original(input, init);
    if ((init?.method ?? "GET") !== "GET") throw new Error("unexpected request");
    // Intentionally return late data even for aborted reads.
    return new Promise((respond) => { requests.push({ signal: init?.signal, respond }); });
};
window.fixtureCatalog = {
    list: () => requests.map((x) => x.signal?.aborted),
    models: () => useConfigStore.getState().config.channels.map((x) => x.models),
    reply(index, status = 200) {
        requests[index]!.respond(status === 200
            ? Response.json({ code: 200, data: { models: [{ api_name: "doubao_seedream_4_5", type: "image" }] } })
            : new Response("private-data", { status, headers: { "Retry-After": "42" } }));
    },
};
declare global {
    interface Window {
        fixtureCatalog: {
            list: () => (boolean | undefined)[];
            models: () => string[][];
            reply: (index: number, status?: number) => void;
        };
    }
}

createRoot(document.getElementById("root")!).render(
    <App><BeefTVConnectionProvider><ChannelSettingsPane embedded /></BeefTVConnectionProvider></App>,
);
