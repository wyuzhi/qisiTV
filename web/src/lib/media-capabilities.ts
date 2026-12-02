export type MediaControlSpec = {
    type?: string;
    enum?: Array<string | number | boolean>;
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
    controls?: Record<string, MediaControlSpec>;
};

export type MediaCapabilities = Partial<Record<"audio" | "upscale" | "video", MediaCapability>>;

export function isDedicatedMediaToolCapability(capabilities?: MediaCapabilities): boolean {
    if (!capabilities) return false;
    if (capabilities.upscale) return true;
    if (capabilities.audio?.operations.length && capabilities.audio.operations.every(op => op === "stem_separation" || op === "video_dubbing")) return true;
    if (capabilities.video?.operations.length && capabilities.video.operations.every(op => op === "subtitle_erase" || op === "watermark_erase" || op === "privacy_protect" || op === "video_translation")) return true;
    return false;
}

export function sanitizeMediaCapabilities(value: unknown): MediaCapabilities | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const result: MediaCapabilities = {};
    for (const kind of ["audio", "upscale", "video"] as const) {
        const raw = (value as Record<string, unknown>)[kind];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const record = raw as Record<string, unknown>;
        const operations = stringList(record.operations);
        const options = stringList(record.options);
        const refs = stringList(record.referenceKinds ?? record.reference_kinds);
        const maxOutputs = record.maxOutputs ?? record.max_outputs;
        const promptMaxChars = record.promptMaxChars ?? record.prompt_max_chars;
        if (!operations?.length || !options || !refs || refs.some(item => !["image", "video", "audio", "subtitle"].includes(item)) || typeof maxOutputs !== "number" || !Number.isInteger(maxOutputs) || maxOutputs < 1) continue;
        if (promptMaxChars !== undefined && (typeof promptMaxChars !== "number" || !Number.isInteger(promptMaxChars) || promptMaxChars < 1)) continue;
        const controls = sanitizeMediaControls(record.controls);
        result[kind] = {
            operations, options, referenceKinds: refs as MediaCapability["referenceKinds"], maxOutputs,
            ...(typeof promptMaxChars === "number" ? { promptMaxChars } : {}),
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
