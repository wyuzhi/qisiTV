export type MediaControlSpec = {
    type?: string;
    enum?: Array<string | number | boolean>;
    labels?: Record<string, string>;
    preview_urls?: Record<string, string>;
    min?: number;
    max?: number;
    step?: number;
    max_chars?: number;
    default?: string | number | boolean;
    required?: boolean;
    visible_when?: Record<string, string | number | boolean>;
};

export type MediaCapability = {
    operations: string[];
    options: string[];
    referenceKinds: Array<"image" | "video" | "audio" | "subtitle">;
    maxOutputs: number;
    promptMaxChars?: number;
    outputFormats?: string[];
    controls?: Record<string, MediaControlSpec>;
};

export type MediaCapabilities = Partial<Record<"image" | "audio" | "upscale" | "video", MediaCapability>>;

const DEDICATED_AUDIO_TOOL_OPS = new Set(["stem_separation", "video_dubbing"]);
const DEDICATED_VIDEO_TOOL_OPS = new Set(["subtitle_erase", "watermark_erase", "privacy_protect", "video_translation", "depth_capture"]);

export function isDedicatedMediaToolCapability(capabilities?: MediaCapabilities): boolean {
    if (!capabilities || capabilities.image) return false;
    const hasAudio = Boolean(capabilities.audio?.operations.length);
    const hasVideo = Boolean(capabilities.video?.operations.length);
    const hasUpscale = Boolean(capabilities.upscale);
    if (!hasAudio && !hasVideo && !hasUpscale) return false;
    if (hasAudio && !capabilities.audio!.operations.every((op) => DEDICATED_AUDIO_TOOL_OPS.has(op))) return false;
    if (hasVideo && !capabilities.video!.operations.every((op) => DEDICATED_VIDEO_TOOL_OPS.has(op))) return false;
    return true;
}

export function sanitizeMediaCapabilities(value: unknown): MediaCapabilities | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const result: MediaCapabilities = {};
    for (const kind of ["image", "audio", "upscale", "video"] as const) {
        const raw = (value as Record<string, unknown>)[kind];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const record = raw as Record<string, unknown>;
        const operations = stringList(record.operations);
        const options = record.options === undefined || record.options === null ? [] : stringList(record.options);
        const refs = stringList(record.referenceKinds ?? record.reference_kinds);
        const maxOutputs = record.maxOutputs ?? record.max_outputs;
        const promptMaxChars = record.promptMaxChars ?? record.prompt_max_chars;
        const outputFormats = stringList(record.outputFormats ?? record.output_formats);
        if (!operations?.length || !options || !refs || refs.some(item => !["image", "video", "audio", "subtitle"].includes(item)) || typeof maxOutputs !== "number" || !Number.isInteger(maxOutputs) || maxOutputs < 1) continue;
        if (promptMaxChars !== undefined && (typeof promptMaxChars !== "number" || !Number.isInteger(promptMaxChars) || promptMaxChars < 1)) continue;
        const controls = sanitizeMediaControls(record.controls);
        result[kind] = {
            operations, options, referenceKinds: refs as MediaCapability["referenceKinds"], maxOutputs,
            ...(typeof promptMaxChars === "number" ? { promptMaxChars } : {}),
            ...(outputFormats?.length ? { outputFormats } : {}),
            ...(controls ? { controls } : {}),
        };
    }
    return Object.keys(result).length ? result : undefined;
}

function isMediaControlPrimitive(value: unknown): value is string | number | boolean {
    if (typeof value === "string" || typeof value === "boolean") return true;
    return typeof value === "number" && Number.isFinite(value);
}

function sanitizeMediaControls(value: unknown): Record<string, MediaControlSpec> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const out: Record<string, MediaControlSpec> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        const cleanKey = key.trim();
        if (!cleanKey || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const record = raw as Record<string, unknown>;
        const spec: MediaControlSpec = {};
        if (typeof record.type === "string" && record.type.trim()) spec.type = record.type.trim();
        if (Array.isArray(record.enum)) {
            const cleanedEnum = record.enum.filter(isMediaControlPrimitive);
            if (cleanedEnum.length) spec.enum = cleanedEnum;
        }
        if (record.labels && typeof record.labels === "object" && !Array.isArray(record.labels)) {
            const labels: Record<string, string> = {};
            for (const [valKey, labelVal] of Object.entries(record.labels as Record<string, unknown>)) {
                if (valKey.trim() && typeof labelVal === "string" && labelVal.trim()) {
                    labels[valKey.trim()] = labelVal.trim();
                }
            }
            if (Object.keys(labels).length) spec.labels = labels;
        }
        const rawPreviewUrls = record.preview_urls ?? record.previewUrls;
        if (rawPreviewUrls && typeof rawPreviewUrls === "object" && !Array.isArray(rawPreviewUrls)) {
            const previewUrls: Record<string, string> = {};
            for (const [valKey, rawUrl] of Object.entries(rawPreviewUrls as Record<string, unknown>)) {
                const voiceKey = valKey.trim();
                const cleanUrl = typeof rawUrl === "string" ? rawUrl.trim() : "";
                if (voiceKey && /^(https?:\/\/|\/v1\/)/i.test(cleanUrl)) {
                    previewUrls[voiceKey] = cleanUrl;
                }
            }
            if (Object.keys(previewUrls).length) spec.preview_urls = previewUrls;
        }
        if (typeof record.min === "number" && Number.isFinite(record.min)) spec.min = record.min;
        if (typeof record.max === "number" && Number.isFinite(record.max)) spec.max = record.max;
        if (typeof record.step === "number" && Number.isFinite(record.step) && record.step > 0) spec.step = record.step;
        if (typeof record.max_chars === "number" && Number.isInteger(record.max_chars) && record.max_chars > 0) spec.max_chars = record.max_chars;
        if (isMediaControlPrimitive(record.default)) spec.default = record.default;
        if (typeof record.required === "boolean") spec.required = record.required;
        if (record.visible_when && typeof record.visible_when === "object" && !Array.isArray(record.visible_when)) {
            const visibleWhen: Record<string, string | number | boolean> = {};
            for (const [depKey, depVal] of Object.entries(record.visible_when as Record<string, unknown>)) {
                if (depKey.trim() && isMediaControlPrimitive(depVal)) visibleWhen[depKey.trim()] = depVal;
            }
            if (Object.keys(visibleWhen).length) spec.visible_when = visibleWhen;
        }
        out[cleanKey] = spec;
    }
    return Object.keys(out).length ? out : undefined;
}

function stringList(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) return;
    return [...new Set(value.map(item => item.trim()))];
}
