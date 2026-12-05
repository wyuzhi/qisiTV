import { expect, test } from "bun:test";
import { mediaReviewModelOptions, normalizeMediaReviewModel } from "@/lib/media-review-model";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "@/stores/use-config-store";
import { canAdoptManagedMediaReview, mergeManagedBeefTVCatalog, withChannels } from "@/pages/settings/channel-settings-pane";

const model = "wand-vega-vl-1.0-flash";
const managed = createModelChannel({ id: "beeftv", pinned: true, models: [model, "gpt-6-astra"], modelProfiles: [
    { model, capability: "text", protocol: "chat-completion" },
    { model: "gpt-6-astra", capability: "text", protocol: "chat-completion" },
] });
const custom = { ...managed, id: "custom", pinned: false };
const config = { ...defaultConfig, assistantModel: "beeftv::gpt-6-astra", channels: [managed, custom] };

test("media choices require an available video adapter and do not use main assistant restrictions", () => {
    expect(mediaReviewModelOptions(config)).toEqual([`beeftv::${model}`, `custom::${model}`]);
    for (const change of [{ enabled: false }, { models: [] }, { modelProfiles: [] }, { modelProfiles: [{ model, capability: "video" as const, protocol: "newapi" }] }, { modelProfiles: [{ model, capability: "text" as const, protocol: "responses" }] }]) {
        expect(mediaReviewModelOptions({ ...config, channels: [{ ...managed, ...change }] })).toEqual([]);
    }
    expect(normalizeMediaReviewModel(config, "beeftv::gpt-6-astra")).toBe("");
    expect(normalizeMediaReviewModel(config, `missing::${model}`)).toBe("");
    expect(normalizeMediaReviewModel(config, "")).toBe("");
});

test("saved media choice and explicit off survive normalization, reconnect and catalog refresh", () => {
    for (const selection of [`custom::${model}`, "", `missing::${model}`]) {
        const saved = normalizeConfigSnapshot({ config: { ...config, mediaReviewModel: selection } }).config;
        expect(saved.mediaReviewModel).toBe(selection);
        const server = { ...config, mediaReviewModel: `beeftv::${model}` };
        expect(mergeManagedBeefTVCatalog(saved, server, true).mediaReviewModel).toBe(selection);
        expect(mergeManagedBeefTVCatalog(saved, server).mediaReviewModel).toBe(selection);
    }
    const selected = { ...config, mediaReviewModel: `custom::${model}` };
    expect(withChannels(selected, [managed]).mediaReviewModel).toBe("");
    expect(withChannels(selected, [{ ...managed, models: [] }, custom]).mediaReviewModel).toBe(selected.mediaReviewModel);
    expect(normalizeConfigSnapshot({ config: { ...config, mediaReviewModel: undefined } }).config.mediaReviewModel).toBe("");
});

test("catalog aliases are selectable without silently choosing another model", () => {
    const channel = { ...managed, models: ["catalog-wand"], modelAliases: { [model]: "catalog-wand" }, modelProfiles: [{ model: "catalog-wand", capability: "text" as const, protocol: "chat-completion" as const }] };
    const aliased = { ...config, channels: [channel] };
    expect(mediaReviewModelOptions(aliased)).toEqual(["beeftv::catalog-wand"]);
    expect(normalizeMediaReviewModel(aliased, `beeftv::${model}`)).toBe("beeftv::catalog-wand");
});

test("capability-driven selection accepts any model declaring inputModalities or text reference limits", () => {
    const byokChannel = createModelChannel({
        id: "byok",
        models: ["qwen-omni-review", "vision-ref-model", "audio-ref-model", "text-only-declared", "plain-chat"],
        modelProfiles: [
            { model: "qwen-omni-review", capability: "text", protocol: "chat-completion", inputModalities: ["text", "image", "video", "audio"] },
            {
                model: "vision-ref-model",
                capability: "text",
                protocol: "chat-completion",
                capabilityConfig: { version: 1, text: { references: { promptMaxChars: 32000, maxImages: 4, maxImageBytes: 8_000_000, maxVideos: 0, maxVideoBytes: 0, maxAudios: 0, maxAudioBytes: 0 } } },
            },
            {
                model: "audio-ref-model",
                capability: "text",
                protocol: "chat-completion",
                capabilityConfig: { version: 1, text: { references: { promptMaxChars: 32000, maxImages: 0, maxImageBytes: 0, maxVideos: 0, maxVideoBytes: 0, maxAudios: 1, maxAudioBytes: 8_000_000 } } },
            },
            { model: "text-only-declared", capability: "text", protocol: "chat-completion", inputModalities: ["text"] },
            { model: "plain-chat", capability: "text", protocol: "chat-completion" },
        ],
    });
    const byokConfig = { ...defaultConfig, channels: [byokChannel] };
    expect(mediaReviewModelOptions(byokConfig)).toEqual([
        "byok::qwen-omni-review",
        "byok::vision-ref-model",
        "byok::audio-ref-model",
    ]);
    expect(normalizeMediaReviewModel(byokConfig, "byok::qwen-omni-review")).toBe("byok::qwen-omni-review");
    expect(normalizeMediaReviewModel(byokConfig, "byok::vision-ref-model")).toBe("byok::vision-ref-model");
    expect(normalizeMediaReviewModel(byokConfig, "byok::audio-ref-model")).toBe("byok::audio-ref-model");
    expect(normalizeMediaReviewModel(byokConfig, "byok::text-only-declared")).toBe("");
    expect(normalizeMediaReviewModel(byokConfig, "byok::plain-chat")).toBe("");
});

test("mergeManagedBeefTVCatalog adopts backend-initialized Omni mediaReviewModel only when opted in and local is empty", () => {
    const omniChannel = createModelChannel({
        id: "beeftv",
        pinned: true,
        models: ["qwen3.8-omni-flash", "gpt-6-astra"],
        modelProfiles: [
            { model: "qwen3.8-omni-flash", capability: "text", protocol: "chat-completion", inputModalities: ["text", "image", "audio", "video"] },
            { model: "gpt-6-astra", capability: "text", protocol: "chat-completion" },
        ],
    });
    const localEmpty = { ...defaultConfig, mediaReviewModel: "", channels: [omniChannel, custom] };
    const serverWithOmni = { ...defaultConfig, mediaReviewModel: "beeftv::qwen3.8-omni-flash", channels: [omniChannel, custom] };

    expect(mergeManagedBeefTVCatalog(localEmpty, serverWithOmni, false, true).mediaReviewModel).toBe("beeftv::qwen3.8-omni-flash");
    expect(mergeManagedBeefTVCatalog(localEmpty, serverWithOmni, false, false).mediaReviewModel).toBe("");

    // Existing non-empty local choice is preserved even when adoptManagedMediaReview is true.
    const localChosen = { ...localEmpty, mediaReviewModel: `custom::${model}` };
    expect(mergeManagedBeefTVCatalog(localChosen, serverWithOmni, false, true).mediaReviewModel).toBe(`custom::${model}`);

    // Explicit clear persisted on server stays empty.
    const serverCleared = { ...serverWithOmni, mediaReviewModel: "" };
    expect(mergeManagedBeefTVCatalog(localEmpty, serverCleared, false, true).mediaReviewModel).toBe("");

    // Race guards: refuse adoption if local edits are dirty, revision is stale, or user cleared during reload.
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "", currentMediaReview: "", hadUnsavedLocalEdit: false, isDirty: false, serverRevision: 6, localRevision: 5 })).toBe(true);
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "", currentMediaReview: "", hadUnsavedLocalEdit: true, isDirty: false, serverRevision: 6, localRevision: 5 })).toBe(false);
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "", currentMediaReview: "", hadUnsavedLocalEdit: false, isDirty: true, serverRevision: 6, localRevision: 5 })).toBe(false);
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "", currentMediaReview: "", hadUnsavedLocalEdit: false, isDirty: false, serverRevision: 5, localRevision: 6 })).toBe(false);
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "beeftv::qwen3.8-omni-flash", currentMediaReview: "", hadUnsavedLocalEdit: false, isDirty: false, serverRevision: 6, localRevision: 5 })).toBe(false);
    expect(canAdoptManagedMediaReview({ beforeMediaReview: "custom::x", currentMediaReview: "custom::x", hadUnsavedLocalEdit: false, isDirty: false, serverRevision: 6, localRevision: 5 })).toBe(false);
});
