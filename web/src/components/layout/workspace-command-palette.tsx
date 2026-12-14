import {
    Activity,
    AppWindow,
    Command,
    Database,
    FileText,
    FolderKanban,
    HardDrive,
    Home,
    Plug,
    Plus,
    ScrollText,
    Search,
    SlidersHorizontal,
    Sparkles,
    UserRound,
    X,
} from "lucide-react";
import { App } from "antd";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useNavigate } from "react-router";

import { navigationTools } from "@/constant/navigation-tools";
import { Kbd } from "@/components/ui/base/kbd";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { getSettingsShortcutLabel, navigateToSettings } from "@/lib/settings-navigation";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import { cn } from "@/lib/utils";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useChangelogModalStore } from "@/stores/use-changelog-modal-store";
import { type SettingsModalSection } from "@/stores/use-settings-modal-store";
import { useUserStore } from "@/stores/use-user-store";
import {
    projectPhaseRank,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
} from "@/stores/use-workspace-multi-project-store";
import "./workspace-active-projects.css";

type PaletteEntry = {
    id: string;
    title: string;
    subtitle?: string;
    statusPhase?: string;
    keywords?: string[];
    shortcut?: string;
    icon: ComponentType<{ className?: string; strokeWidth?: number }>;
    to?: string;
    run?: () => void;
};

/** 全局 ⌘K / Ctrl+K 命令面板：页面跳转与设置直达使用与侧栏一致的命名。 */
export function WorkspaceCommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [query, setQuery] = useState("");
    const [highlight, setHighlight] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const pluginCommandEntries = usePluginSlot("app.command");
    const pluginCenterEnabled = useUserStore((state) => state.features.pluginCenterEnabled);
    const localProjects = useCanvasStore((state) => state.projects);
    const localFolders = useCanvasStore((state) => state.folders);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);

    const entries = useMemo<PaletteEntry[]>(() => {
        const toolEntry = (slug: string, to?: string, keywords?: string[]): PaletteEntry => {
            const tool = navigationTools.find((item) => item.slug === slug);
            return { id: slug, title: tool?.label ?? slug, keywords, icon: tool?.icon ?? Home, to };
        };
        const folderNameById = new Map(localFolders.map((folder) => [folder.id, folder.name]));
        const unreadSet = new Set(unreadCompletedIds);
        const projectEntries: PaletteEntry[] = localProjects
            .map((project) => {
                const activity = summarizeWorkspaceProjectActivity({
                    projectId: project.id,
                    memberCanvasIds: [project.id],
                    sessionsByCanvas,
                    activeTasksByCanvas,
                    unreadSet,
                });
                return { project, activity };
            })
            .sort((a, b) => {
                const diff = projectPhaseRank(a.activity.phase, a.activity.unread)
                    - projectPhaseRank(b.activity.phase, b.activity.unread);
                if (diff !== 0) return diff;
                return new Date(b.project.updatedAt).getTime() - new Date(a.project.updatedAt).getTime();
            })
            .map(({ project, activity }) => {
                const folderName = project.folderId ? folderNameById.get(project.folderId) : undefined;
                const subtitle = folderName
                    ? (activity.subtitle ? `${folderName} · ${activity.subtitle}` : folderName)
                    : (activity.subtitle || "画布");
                return {
                    id: `project:${project.id}`,
                    title: resolveCanvasProjectDisplayTitle(project, localProjects),
                    subtitle,
                    statusPhase: activity.phase !== "idle" ? activity.phase : undefined,
                    keywords: ["project", "canvas", "项目", "画布", ...(folderName ? [folderName] : []), subtitle],
                    icon: FolderKanban,
                    to: `/canvas/${encodeURIComponent(activity.targetCanvasId)}`,
                };
            });
        const settingsEntry = (
            id: string,
            title: string,
            section: SettingsModalSection,
            icon: PaletteEntry["icon"],
            keywords: string[],
            shortcut?: string,
        ): PaletteEntry => ({
            id,
            title,
            keywords,
            shortcut,
            icon,
            run: () => navigateToSettings({ section }),
        });
        const pluginEntries: PaletteEntry[] = pluginCommandEntries.map((entry) => ({
            id: `plugin:${entry.entryId}`,
            title: entry.payload.title,
            keywords: entry.payload.keywords,
            shortcut: entry.payload.shortcut,
            icon: Command,
            run: () => {
                void entry.payload.handler();
            },
        }));
        return [
            ...projectEntries,
            { id: "create", title: "新建并行创作（AI 导演台）", keywords: ["create", "agent", "home", "主页", "对话", "导演", "助手"], icon: Sparkles, to: "/" },
            {
                id: "new-window",
                title: "新建独立窗口",
                keywords: ["window", "multi", "new window", "窗口", "多窗口", "新窗口", "并行"],
                shortcut: typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⇧⌘N" : "Ctrl+Shift+N",
                icon: AppWindow,
                run: () => {
                    void openWorkspaceWindowWithFeedback({ path: "/" }, message);
                },
            },
            { id: "new-canvas", title: "新建空白画布", keywords: ["new", "canvas", "新建项目", "画布"], icon: Plus, to: "/canvas?mode=new" },
            toolEntry("canvas", "/project", ["project", "projects", "画布", "项目库"]),
            toolEntry("assets", "/assets", ["assets", "素材", "历史", "挂载"]),
            toolEntry("skills", "/skills", ["skills", "技能库", "工作流"]),
            ...(pluginCenterEnabled ? [toolEntry("plugins", "/plugins", ["plugins", "插件市场"])] : []),
            settingsEntry(
                "settings:general",
                "设置 · 通用与多项目切换",
                "general",
                SlidersHorizontal,
                ["settings", "general", "proxy", "theme", "sound", "update", "keepalive", "设置", "通用", "多项目", "常驻", "轻量", "网络代理", "外观", "主题"],
                getSettingsShortcutLabel(),
            ),
            settingsEntry(
                "settings:account",
                "设置 · 账号与余额",
                "account",
                UserRound,
                ["account", "balance", "login", "topup", "账号", "余额", "充值", "登录"],
            ),
            settingsEntry(
                "settings:models",
                "设置 · 模型与渠道",
                "models",
                Database,
                ["models", "channels", "api", "key", "byok", "模型配置", "模型", "渠道", "默认模型"],
            ),
            settingsEntry(
                "settings:prompts",
                "设置 · 提示词偏好",
                "prompts",
                FileText,
                ["prompts", "agents", "agents.md", "slash", "提示词", "个性化", "快捷指令", "助手"],
            ),
            settingsEntry(
                "settings:storage",
                "设置 · 存储与缓存",
                "storage",
                HardDrive,
                ["storage", "cache", "download", "directory", "存储设置", "存储", "目录", "自动下载", "迁移", "容量"],
            ),
            settingsEntry(
                "settings:mcp",
                "设置 · 外部工具 (MCP)",
                "mcp",
                Plug,
                ["mcp", "agents", "codex", "claude", "cursor", "cli", "命令行", "外部工具"],
            ),
            settingsEntry(
                "settings:diagnostics",
                "问题诊断与导出诊断包",
                "diagnostics",
                Activity,
                ["diagnostics", "log", "bug", "error", "诊断", "日志", "报错", "导出"],
            ),
            {
                id: "changelog",
                title: "更新日志与新版亮点",
                keywords: ["changelog", "whats new", "release", "version", "更新日志", "新功能", "版本", "亮点"],
                icon: ScrollText,
                run: () => useChangelogModalStore.getState().openChangelog(),
            },
            ...pluginEntries,
        ];
    }, [activeTasksByCanvas, localFolders, localProjects, pluginCenterEnabled, pluginCommandEntries, sessionsByCanvas, unreadCompletedIds]);

    const filtered = useMemo(() => {
        const keyword = query.trim().toLowerCase();
        if (!keyword) {
            let projectCount = 0;
            return entries.filter((entry) => {
                if (!entry.id.startsWith("project:")) return true;
                projectCount += 1;
                return projectCount <= 12;
            });
        }
        return entries.filter(
            (entry) =>
                entry.title.toLowerCase().includes(keyword) ||
                (entry.keywords ?? []).some((kw) => kw.toLowerCase().includes(keyword)),
        );
    }, [entries, query]);

    const activateEntry = (entry: PaletteEntry) => {
        onClose();
        if (entry.run) {
            entry.run();
            return;
        }
        if (entry.to) navigate(entry.to);
    };

    useEffect(() => {
        if (open) {
            setQuery("");
            window.setTimeout(() => inputRef.current?.focus(), 20);
        }
    }, [open]);

    useEffect(() => {
        setHighlight(0);
    }, [filtered.length, open]);

    useEffect(() => {
        if (!open) return;
        const handler = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
            }
            if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlight((index) => Math.min(index + 1, Math.max(filtered.length - 1, 0)));
                return;
            }
            if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight((index) => Math.max(index - 1, 0));
                return;
            }
            if (event.key === "Enter" && filtered[highlight]) {
                event.preventDefault();
                activateEntry(filtered[highlight]);
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, [activateEntry, filtered, highlight, onClose, open]);

    if (!open) return null;

    return (
        <div role="dialog" aria-modal="true" aria-label="快速切换项目与设置" className="absolute inset-0 z-50 flex items-start justify-center bg-background/40 px-4 pt-28 backdrop-blur-sm lg:pt-32">
            <div className="absolute inset-0" onClick={onClose} />
            <div className="relative w-full max-w-xl overflow-hidden rounded-xl border border-[var(--workspace-border)] bg-[var(--workspace-surface-strong)] shadow-2xl animate-in fade-in zoom-in-95 duration-200">
                <div className="p-3 pb-2">
                    <div className="flex h-10 items-center gap-2 rounded-[var(--r-md)] border border-[var(--workspace-border)] bg-foreground/5 px-3 transition-colors hover:border-[var(--workspace-border-strong)] focus-within:border-[var(--workspace-border-strong)] focus-within:bg-foreground/[.06]">
                        <Search className="size-4 shrink-0 text-foreground/45" strokeWidth={1.6} />
                        <input
                            ref={inputRef}
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            className="min-w-0 flex-1 bg-transparent text-[var(--fs-body)] outline-none placeholder:text-foreground/45"
                            placeholder="搜索页面、设置或操作（如「代理」「存储」）…"
                        />
                        <Kbd onClick={onClose} className="hidden shrink-0 cursor-pointer transition-colors hover:bg-surface-hover hover:text-foreground sm:inline-flex">
                            ⌘K
                        </Kbd>
                        <button
                            type="button"
                            onClick={onClose}
                            className="ml-0.5 shrink-0 rounded-md p-1 text-foreground/50 transition-colors hover:bg-surface-hover hover:text-foreground"
                            aria-label="关闭搜索"
                        >
                            <X className="size-4" strokeWidth={1.6} />
                        </button>
                    </div>
                </div>

                <div className="max-h-80 overflow-y-auto p-2">
                    {filtered.length ? (
                        <ul className="flex flex-col gap-0.5">
                            {filtered.map((entry, index) => {
                                const Icon = entry.icon;
                                return (
                                    <li key={entry.id}>
                                        <button
                                            type="button"
                                            onMouseEnter={() => setHighlight(index)}
                                            onClick={() => activateEntry(entry)}
                                            className={cn(
                                                "flex w-full items-center justify-between gap-2.5 rounded-[var(--r-sm)] px-3 py-2.5 text-left text-[var(--fs-body)] transition-colors",
                                                index === highlight ? "bg-surface-hover text-foreground" : "text-foreground/65",
                                            )}
                                        >
                                            <span className="flex min-w-0 items-center gap-2.5">
                                                {entry.statusPhase ? (
                                                    <span className="workspace-project-status-dot" data-phase={entry.statusPhase} />
                                                ) : (
                                                    <Icon className={cn("size-4 shrink-0", index === highlight ? "text-foreground" : "text-foreground/55")} strokeWidth={1.6} />
                                                )}
                                                <span className="truncate">{entry.title}</span>
                                            </span>
                                            {entry.shortcut ? (
                                                <Kbd className="shrink-0">{entry.shortcut}</Kbd>
                                            ) : entry.subtitle ? (
                                                <span className="shrink-0 text-xs text-foreground/45">{entry.subtitle}</span>
                                            ) : null}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-8">
                            <Command className="mb-2 size-6 text-foreground/30" strokeWidth={1.5} />
                            <p className="text-[var(--fs-caption)] font-medium text-foreground/55">未找到「{query}」相关页面或设置</p>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
