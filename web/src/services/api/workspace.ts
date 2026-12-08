import type { ModelCapabilityConfig } from "@/lib/model-capabilities";
import { defaultModelCapabilityConfig, normalizeModelCapabilityConfig } from "@/lib/model-capabilities";
import type { ModelProtocol } from "@/lib/model-protocols";
import { http } from "@/services/api/request";
import type { WorkspaceCapabilityContract } from "@/services/workspace-mode";
import type { AiConfig } from "@/stores/use-config-store";
import type { FeatureAvailability, LocalUser, RuntimeLimits } from "@/stores/use-user-store";
import { isBrowserWorkspace } from "@/services/browser-workspace";

export type ModelCapabilityDraftInput = {
    capability?: string;
    category?: string;
    type?: string;
    protocol?: ModelProtocol | string;
    interfaceType?: ModelProtocol | string;
    model: string;
    baseUrl?: string;
    channelId?: string;
    videoCapabilitiesVersion?: string;
    capabilityConfig?: ModelCapabilityConfig;
};

export function normalizeModelCapabilityDraft(draft: ModelCapabilityDraftInput): Promise<ModelCapabilityConfig & { capabilityConfig?: ModelCapabilityConfig }> {
    if (isBrowserWorkspace()) return Promise.resolve(normalizeModelCapabilityConfig(draft.capabilityConfig || defaultModelCapabilityConfig((draft.protocol || draft.interfaceType) as ModelProtocol | undefined, draft.model)));
    return http.post<ModelCapabilityConfig & { capabilityConfig?: ModelCapabilityConfig }>("/workspace/model-config/capability", draft);
}

export type LocalWorkspace = {
    id: string;
    name: string;
    owner: "local";
    storage: "sqlite" | "indexeddb";
};

export type WorkspaceBootstrapPayload = {
    contractVersion: number;
    profile: "local";
    capabilities: WorkspaceCapabilityContract["capabilities"];
    user: LocalUser;
    workspace: LocalWorkspace;
    storageMode: "local";
    runtimeLimits?: RuntimeLimits;
    features?: FeatureAvailability;
};

export const WORKSPACE_BOOTSTRAP_TIMEOUT_MS = 15_000;

export function getWorkspaceBootstrap() {
    if (isBrowserWorkspace()) return Promise.resolve(createLocalWorkspacePayload());
    return http.get<WorkspaceBootstrapPayload>("/workspace/bootstrap", { timeout: WORKSPACE_BOOTSTRAP_TIMEOUT_MS });
}

export function createLocalWorkspacePayload(): WorkspaceBootstrapPayload {
    return {
        contractVersion: 1,
        profile: "local",
        capabilities: { localAssets: true, providerCalls: true },
        user: { id: "local", username: "local", displayName: "本地工作区", role: "user", status: "active", createdAt: "", updatedAt: "" },
        workspace: { id: "local", name: "本地工作区", owner: "local", storage: isBrowserWorkspace() ? "indexeddb" : "sqlite" },
        storageMode: "local",
        features: { shortDramaEnabled: true, taskCenterEnabled: true, customChannelsEnabled: true, frontendModelsEnabled: false, pluginCenterEnabled: !isBrowserWorkspace(), systemPluginsVisibleToUsers: !isBrowserWorkspace() },
    };
}

export function getLocalModelConfig() {
	return http.get<LocalModelConfigPayload>("/workspace/model-config", { timeout: WORKSPACE_BOOTSTRAP_TIMEOUT_MS });
}

export type LocalModelConfigPayload = {
	config: AiConfig;
	revision: number;
	health: "ready" | "default" | "migrated" | "recovered";
	source: "builtin+local";
};

export function saveLocalModelConfig(config: AiConfig, expectedRevision: number) {
	return http.put<{ saved: boolean; revision: number }>("/workspace/model-config", { config, expectedRevision });
}

export type RecoverCorruptLocalModelConfigResult = {
	recovered: boolean;
	quarantinedFiles: string[];
};

export function recoverCorruptLocalModelConfig() {
	return http.post<RecoverCorruptLocalModelConfigResult>("/workspace/model-config/recover-corrupt", undefined, {
		timeout: WORKSPACE_BOOTSTRAP_TIMEOUT_MS,
	});
}
