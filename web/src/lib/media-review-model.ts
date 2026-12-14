import { encodeChannelModel, normalizeModelOptionValue, resolveModelChannel, modelOptionName, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

// Pre-migration official review profile defaults, used ONLY when a saved profile
// has neither explicit inputModalities nor explicit capabilityConfig.text limits.
const LEGACY_OFFICIAL_REVIEW_DEFAULTS: Record<string, readonly ("image" | "video" | "audio")[]> = {
    "qwen3.8-omni-flash": ["image", "video", "audio"],
    "wand-vega-vl-1.0-pro": ["image", "video", "audio"],
    "wand-vega-vl-1.0-flash": ["image", "video", "audio"],
};

// Retired/unstable legacy model kept deprioritized behind healthy Omni review models
// during automatic fallback selection.
const DEPRIORITIZED_REVIEW_FALLBACK_MODELS = new Set(["wand-vega-vl-1.0-flash"]);

type ReviewModality = "image" | "video" | "audio";
type ChannelProfile = NonNullable<ModelChannel["modelProfiles"]>[number];

function normalizeReviewModality(raw: string): ReviewModality | "" {
    const lower = raw.trim().toLowerCase();
    if (lower === "video" || lower === "video/mp4") return "video";
    if (lower === "audio" || lower === "audio/wav") return "audio";
    if (lower === "image" || lower === "vision" || lower.startsWith("image/")) return "image";
    return "";
}

function legacyOfficialReviewModalities(channel: Pick<ModelChannel, "modelAliases">, model: string, profile: ChannelProfile): ReviewModality[] {
    if ((profile.inputModalities && profile.inputModalities.length > 0) || profile.capabilityConfig?.text) {
        return [];
    }
    const direct = LEGACY_OFFICIAL_REVIEW_DEFAULTS[model.trim().toLowerCase()];
    if (direct) return [...direct];
    for (const [canonical, alias] of Object.entries(channel.modelAliases || {})) {
        if (alias.trim() === model.trim()) {
            const mapped = LEGACY_OFFICIAL_REVIEW_DEFAULTS[canonical.trim().toLowerCase()];
            if (mapped) return [...mapped];
        }
    }
    return [];
}

function profileDeclaredInputModalities(channel: Pick<ModelChannel, "modelAliases">, profile: ChannelProfile | undefined): { declared: boolean; modalities: ReviewModality[] } {
    if (!profile || profile.capability !== "text") return { declared: false, modalities: [] };
    const declared = Boolean((profile.inputModalities && profile.inputModalities.length > 0) || profile.capabilityConfig?.text);
    const modalities = new Set<ReviewModality>();
    for (const raw of profile.inputModalities || []) {
        const normalized = normalizeReviewModality(String(raw || ""));
        if (normalized) modalities.add(normalized);
    }
    const refs = profile.capabilityConfig?.text?.references;
    if (refs) {
        if ((refs.maxImages ?? 0) > 0) modalities.add("image");
        if ((refs.maxVideos ?? 0) > 0) modalities.add("video");
        if ((refs.maxAudios ?? 0) > 0) modalities.add("audio");
    }
    if (modalities.size === 0) {
        for (const fallback of legacyOfficialReviewModalities(channel, profile.model, profile)) {
            modalities.add(fallback);
        }
    }
    return { declared, modalities: Array.from(modalities) };
}

/**
 * Derives supported multimodal review input modalities strictly from
 * `inputModalities ∪ capabilityConfig.text.references.{maxImages,maxVideos,maxAudios}`,
 * with pre-refresh official fallback only when neither capability metadata source is present.
 */
export function mediaReviewModalitiesForProfile(
    channel: Pick<ModelChannel, "modelAliases">,
    profile: ChannelProfile | undefined,
): ReviewModality[] {
    if (!profile || profile.capability !== "text") return [];
    const protocol = (profile.protocol?.trim() || "chat-completion");
    if (protocol !== "chat-completion") return [];
    return profileDeclaredInputModalities(channel, profile).modalities;
}

export function mediaReviewModelOptions(config: AiConfig): string[] {
    const options: string[] = [];
    const seen = new Set<string>();
    for (const channel of config.channels) {
        if (channel.enabled === false) continue;
        for (const model of channel.models) {
            const profile = channel.modelProfiles?.find((item) => item.model === model);
            if (mediaReviewModalitiesForProfile(channel, profile).length === 0) continue;
            const encoded = encodeChannelModel(channel.id, model);
            if (!seen.has(encoded)) {
                seen.add(encoded);
                options.push(encoded);
            }
        }
    }
    return options;
}

export function normalizeMediaReviewModel(config: AiConfig, value: unknown): string {
    const candidate = normalizeModelOptionValue(value, config.channels);
    return mediaReviewModelOptions(config).includes(candidate) ? candidate : "";
}

/**
 * Matches backend `modelcatalog.ResolveMediaReviewProviderForModality(snapshot, "video")`:
 * returns the explicitly configured `mediaReviewModel` only when its channel is enabled and
 * it supports video review (never silently falling back to a text-only `textModel`).
 */
export function resolveConfiguredVideoReviewModel(config: AiConfig): string {
    const review = modelInputModalities(config, config.mediaReviewModel);
    return review.normalized && review.modalities.includes("video") ? review.normalized : "";
}

function modelInputModalities(config: AiConfig, value: unknown): { normalized: string; declared: boolean; modalities: ReviewModality[] } {
    const normalized = normalizeModelOptionValue(value, config.channels || []);
    if (!normalized) return { normalized: "", declared: false, modalities: [] };
    const channel = resolveModelChannel(config, normalized);
    if (!channel || channel.enabled === false) return { normalized: "", declared: false, modalities: [] };
    const name = modelOptionName(normalized);
    if (channel.models.length > 0 && !channel.models.includes(name)) return { normalized: "", declared: false, modalities: [] };
    const profile = channel.modelProfiles?.find((item) => item.model === name);
    const protocol = (profile?.protocol || "").trim().toLowerCase();
    if (protocol === "gemini-generate-content" || protocol === "google-gemini-generate-content") {
        return { normalized, declared: true, modalities: [] };
    }
    const info = profileDeclaredInputModalities(channel, profile);
    return { normalized, ...info };
}

function firstModelSupportingModality(config: AiConfig, modality: ReviewModality): string {
    let fallback = "";
    for (const option of mediaReviewModelOptions(config)) {
        if (!modelInputModalities(config, option).modalities.includes(modality)) continue;
        const name = modelOptionName(option).trim().toLowerCase();
        if (!DEPRIORITIZED_REVIEW_FALLBACK_MODELS.has(name)) {
            return option;
        }
        if (!fallback) fallback = option;
    }
    return fallback;
}

/**
 * Picks the default model for canvas image/video reverse-prompt nodes.
 * Video reverse-prompt prefers the configured multimodal review model (or any
 * video-capable model) over a text-only default textModel; image reverse-prompt
 * keeps textModel unless it explicitly declares itself text-only while a
 * vision-capable review model is available.
 */
export function resolveReversePromptModel(config: AiConfig, modality: "image" | "video", fallback = ""): string {
    const defaultFallback = config.textModel || config.model || fallback;
    const review = modelInputModalities(config, config.mediaReviewModel);
    const text = modelInputModalities(config, config.textModel);

    if (modality === "video") {
        if (review.normalized && review.modalities.includes("video")) return review.normalized;
        if (text.normalized && text.modalities.includes("video")) return text.normalized;
        return firstModelSupportingModality(config, "video") || defaultFallback;
    }

    if (text.normalized && (!text.declared || text.modalities.includes("image"))) {
        return text.normalized;
    }
    if (review.normalized && review.modalities.includes("image")) return review.normalized;
    return firstModelSupportingModality(config, "image") || defaultFallback;
}
