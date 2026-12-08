import { isWebsiteWorkspace } from "@/services/browser-workspace";
import { create } from "zustand";

export type SettingsModalSection = "general" | "account" | "models" | "prompts" | "storage" | "mcp" | "diagnostics";

export type SettingsDiagnosticsContext = {
    taskId?: string;
    projectId?: string;
};

export function normalizeSettingsModalSection(value?: string | null): SettingsModalSection {
    switch (value) {
        case "account":
        case "balance":
            return isWebsiteWorkspace() ? "models" : "account";
        case "channels":
        case "models":
            return "models";
        case "prompts":
        case "preferences":
            return "prompts";
        case "storage":
            return "storage";
        case "mcp":
        case "agents":
            return "mcp";
        case "diagnostics":
            return "diagnostics";
        case "general":
        default:
            return "general";
    }
}

type SettingsModalState = {
    open: boolean;
    section: SettingsModalSection;
    lastSection: SettingsModalSection;
    diagnosticsContext: SettingsDiagnosticsContext | null;
    hostMounted: boolean;
    openSettings: (section?: SettingsModalSection | string, diagnosticsContext?: SettingsDiagnosticsContext | null) => void;
    setSection: (section: SettingsModalSection) => void;
    closeSettings: () => void;
    setHostMounted: (mounted: boolean) => void;
};

export const useSettingsModalStore = create<SettingsModalState>((set) => ({
    open: false,
    section: "general",
    lastSection: "general",
    diagnosticsContext: null,
    hostMounted: false,
    openSettings: (requestedSection, diagnosticsContext = null) =>
        set((state) => {
            const nextSection = requestedSection ? normalizeSettingsModalSection(requestedSection) : state.lastSection;
            return {
                open: true,
                section: nextSection,
                lastSection: nextSection,
                diagnosticsContext: nextSection === "diagnostics" ? diagnosticsContext : null,
            };
        }),
    setSection: (section) =>
        set((state) => ({
            section,
            lastSection: section,
            diagnosticsContext: section === "diagnostics" ? state.diagnosticsContext : null,
        })),
    closeSettings: () => set({ open: false, diagnosticsContext: null }),
    setHostMounted: (hostMounted) => set({ hostMounted }),
}));
