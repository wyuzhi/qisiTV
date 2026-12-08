import { hasBuiltinChannelProfileUpgrade } from "@/lib/builtin-service-presets";
import { localWorkspaceConfig } from "@/lib/user-session";
import { commitModelConfig, hydrateModelConfig } from "@/services/model-config-repository";
import { normalizeConfigSnapshot, useConfigStore } from "@/stores/use-config-store";

let applyingHydratedModelConfig = false;

export function isApplyingHydratedModelConfig() {
    return applyingHydratedModelConfig;
}

export function shouldPersistHydratedModelConfig(health: string) {
    return health === "migrated" || health === "recovered";
}

export async function hydrateLocalModelConfig() {
    const result = await hydrateModelConfig();
    // 还有没保存的设置修改：界面保留它，等它保存，不用读回的旧快照覆盖。
    if (result.supersededByLocalEdit) return;
    const profilesMigrated = hasBuiltinChannelProfileUpgrade(result.config?.channels);
    const normalizedConfig = localWorkspaceConfig(normalizeConfigSnapshot({ config: result.config }).config);
    applyingHydratedModelConfig = true;
    try {
        useConfigStore.getState().replaceConfig(normalizedConfig);
    } finally {
        applyingHydratedModelConfig = false;
    }
    if (shouldPersistHydratedModelConfig(result.health) || profilesMigrated) await commitModelConfig(normalizedConfig);
}
