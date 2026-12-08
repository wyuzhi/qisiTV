/**
 * Built-in official applications visible to all users in Plugins Center.
 * Migrated community plugins (`eagle-asset-connector`, `prompt-optimizer`, `ai-art-critique`, `media-conversion`)
 * are distributed via `beeftv-plugins` and installed on demand as user-managed packages.
 */
export const OFFICIAL_APPLICATION_PLUGIN_IDS = [
    "beeftv-plugin-director-3d",
] as const;

export const BUILTIN_APPLICATION_PLUGIN_IDS = new Set<string>(OFFICIAL_APPLICATION_PLUGIN_IDS);

export function isOfficialApplicationPluginId(pluginId: string): boolean {
    return BUILTIN_APPLICATION_PLUGIN_IDS.has(pluginId.trim());
}
