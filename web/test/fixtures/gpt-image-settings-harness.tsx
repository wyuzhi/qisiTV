import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ImageSettingsPanel } from "../../src/components/image-settings-panel";
import { canvasThemes } from "../../src/lib/canvas-theme";
import { defaultConfig, createModelChannel, normalizeConfigSnapshot, type AiConfig } from "../../src/stores/use-config-store";
import { imageSizePresets } from "../../src/lib/image-size-presets";
import { defaultModelCapabilityConfig } from "../../src/lib/model-capabilities";
import { submitBackendGenerationTask } from "../../src/services/api/generation-task";

const fixtureModels = ["gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "dola-seedream-5-0-pro-260628", "doubao-seedream-5-0-260128"];
const legacyProfile = defaultModelCapabilityConfig("openai-image", "gpt-image-2");
legacyProfile.image!.quality = { supported: true, values: ["auto", "low", "medium", "high"], default: "auto" };
const versionedImage25Profile = defaultModelCapabilityConfig("openai-image", "gpt-image-2.5");
versionedImage25Profile.image!.size.values = versionedImage25Profile.image!.size.values.filter((value) => value !== "auto");
versionedImage25Profile.image!.size.presets = imageSizePresets(versionedImage25Profile.image!).filter((preset) =>
    preset.tier !== "4k" || !["21:9", "9:21"].includes(preset.ratio));
const suppliedProfiles = (window as Window & { testImageProfiles?: AiConfig["channels"][number]["modelProfiles"] }).testImageProfiles;
const models = suppliedProfiles?.map(({ model }) => model) || fixtureModels;
const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app/v1", apiKey: "fixture-only", models,
    modelProfiles: suppliedProfiles || models.map((model) => ({
        model, capability: "image", protocol: "openai-image",
        ...(model.startsWith("gpt-image-2.5")
            ? { capabilityConfig: versionedImage25Profile, imageCapabilitiesVersion: "fixture-v1" }
            : { capabilityConfig: model.includes("seedream") ? defaultModelCapabilityConfig("openai-image", model) : legacyProfile }),
    })),
});

function Harness() {
    const [config, setConfig] = useState<AiConfig>(() => normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: `beeftv::${models[0]}`, imageModel: `beeftv::${models[0]}`, quality: "auto", size: "1024x1024", count: "1" } }).config);
    const [status, setStatus] = useState("");
    const theme = new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "light";
    return <main className="p-4" style={{ width: 360, maxWidth: "100%", color: canvasThemes[theme].node.text, background: canvasThemes[theme].canvas.background }}>
        <label>模型<select aria-label="模型" value={config.model} onChange={(event) => setConfig((old) => ({ ...old, model: event.target.value, quality: "low" }))}>
            {models.map((model) => <option key={model} value={`beeftv::${model}`}>{model}</option>)}
        </select></label>
        <ImageSettingsPanel config={config} theme={canvasThemes[theme]} onConfigChange={(key, value) => setConfig((old) => ({ ...old, [key]: value }))} />
        <button onClick={async () => { setStatus(""); try { await submitBackendGenerationTask({ config, mode: "image", prompt: "fixture cat", projectId: "fixture-project" }); setStatus("已校验"); } catch (error) { setStatus(String(error)); } }}>校验请求</button>
        <output data-testid="selection">{JSON.stringify({ quality: config.quality, size: config.size })}</output>
        <output role="status">{status}</output>
    </main>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
