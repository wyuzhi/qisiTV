import type { AiConfig } from "@/stores/use-config-store";

export type UserModelPreferences = {
    pinnedModels?: string[];
    hiddenModels?: string[];
    defaultOptions?: Record<string, Record<string, string | number | boolean>>;
};

export function normalizeUserModelPreferences(raw?: UserModelPreferences | null): UserModelPreferences {
    const pinnedModels = Array.from(new Set((raw?.pinnedModels || []).filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())));
    const hiddenModels = Array.from(new Set((raw?.hiddenModels || []).filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())));
    const defaultOptions: Record<string, Record<string, string | number | boolean>> = {};
    if (raw?.defaultOptions && typeof raw.defaultOptions === "object") {
        for (const [modelKey, opts] of Object.entries(raw.defaultOptions)) {
            if (!modelKey.trim() || !opts || typeof opts !== "object") continue;
            const cleaned: Record<string, string | number | boolean> = {};
            for (const [optKey, val] of Object.entries(opts)) {
                if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
                    cleaned[optKey] = val;
                }
            }
            if (Object.keys(cleaned).length > 0) {
                defaultOptions[modelKey.trim()] = cleaned;
            }
        }
    }
    return {
        ...(pinnedModels.length ? { pinnedModels } : {}),
        ...(hiddenModels.length ? { hiddenModels } : {}),
        ...(Object.keys(defaultOptions).length ? { defaultOptions } : {}),
    };
}

export function isModelPinned(config: Pick<AiConfig, "userModelPreferences">, modelKey: string): boolean {
    return Boolean(config.userModelPreferences?.pinnedModels?.includes(modelKey));
}

export function isModelHidden(config: Pick<AiConfig, "userModelPreferences">, modelKey: string): boolean {
    return Boolean(config.userModelPreferences?.hiddenModels?.includes(modelKey));
}

export function filterVisibleModels(config: Pick<AiConfig, "userModelPreferences">, models: string[], keepSelected?: string): string[] {
    const hidden = new Set(config.userModelPreferences?.hiddenModels || []);
    if (!hidden.size) return models;
    return models.filter((model) => model === keepSelected || !hidden.has(model));
}

export function withToggledPinnedModel(prefs: UserModelPreferences | undefined, modelKey: string): UserModelPreferences {
    const current = normalizeUserModelPreferences(prefs);
    const pinned = new Set(current.pinnedModels || []);
    if (pinned.has(modelKey)) {
        pinned.delete(modelKey);
    } else {
        pinned.add(modelKey);
    }
    return normalizeUserModelPreferences({ ...current, pinnedModels: Array.from(pinned) });
}

export function withToggledHiddenModel(prefs: UserModelPreferences | undefined, modelKey: string): UserModelPreferences {
    const current = normalizeUserModelPreferences(prefs);
    const hidden = new Set(current.hiddenModels || []);
    const pinned = new Set(current.pinnedModels || []);
    if (hidden.has(modelKey)) {
        hidden.delete(modelKey);
    } else {
        hidden.add(modelKey);
        pinned.delete(modelKey);
    }
    return normalizeUserModelPreferences({
        ...current,
        pinnedModels: Array.from(pinned),
        hiddenModels: Array.from(hidden),
    });
}
