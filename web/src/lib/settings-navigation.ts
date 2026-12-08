import { appHref, appPathname, appSearch } from "@/lib/app-routing";
import { useSettingsModalStore, type SettingsDiagnosticsContext } from "@/stores/use-settings-modal-store";

export type SettingsSection = "general" | "account" | "channels" | "models" | "preferences" | "prompts" | "storage" | "mcp" | "diagnostics";

export function isApplePlatform(): boolean {
    if (typeof navigator === "undefined") return false;
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function getSettingsShortcutLabel(): string {
    return isApplePlatform() ? "⌘," : "Ctrl+,";
}

export function settingsPath(section: SettingsSection | "last" = "channels", continueCreation = false) {
    const params = new URLSearchParams({ section: section === "last" ? "general" : section });
    if (continueCreation) params.set("continue", "1");
    return `/settings?${params.toString()}`;
}

/**
 * 在已有全局设置窗口宿主时优先原地打开统一设置窗口（不离开当前画布），
 * 未挂载宿主时回退到 `/settings` 兼容路由。
 */
export function navigateToSettings(options?: {
    section?: SettingsSection | "last";
    continueCreation?: boolean;
    returnNodeId?: string;
    diagnosticsContext?: SettingsDiagnosticsContext | null;
}) {
    const store = useSettingsModalStore.getState();
    if (store.hostMounted && !options?.continueCreation) {
        const target = options?.section === "last" ? undefined : (options?.section ?? "channels");
        store.openSettings(target, options?.diagnosticsContext);
        return;
    }
    if (options?.returnNodeId && appPathname().startsWith("/canvas/")) {
        const query = new URLSearchParams(appSearch());
        query.set("focusNode", options.returnNodeId);
        window.history.replaceState(window.history.state, "", appHref(`${appPathname()}?${query}`));
    }
    const to = settingsPath(options?.section, options?.continueCreation);
    navigateWorkspacePath(to);
}

type AccountSettingsModalSection = "account" | "general" | "models" | "plugins" | "diagnostics";

export function openAccountSettingsModal(section: AccountSettingsModalSection = "general") {
    if (section === "plugins") {
        navigateWorkspacePath("/plugins");
        return;
    }
    navigateToSettings({ section });
}

function navigateWorkspacePath(to: string) {
    const event = new CustomEvent<{ to: string }>("workspace:navigate", { detail: { to }, cancelable: true });
    if (window.dispatchEvent(event)) window.location.assign(appHref(to));
}
