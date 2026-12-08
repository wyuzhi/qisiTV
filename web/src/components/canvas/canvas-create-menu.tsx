import { motion, useReducedMotion } from "motion/react";
import { type CSSProperties, type ReactNode } from "react";

import { aceternityMotion } from "@/lib/aceternity-motion";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType } from "@/types/canvas";

export type CanvasCreateCommand = {
    id: string;
    label: string;
    icon: ReactNode;
    badge?: string;
    disabledReason?: string;
    section: "node" | "workflow" | "project" | "resource";
    onClick: () => void;
};

const advancedNodeIds = new Set<string>([CanvasNodeType.Drawing, "folder", CanvasNodeType.BatchTable]);

export function CanvasCreateMenu({ commands, layout = "grid", title, showSectionTitles = true, showResources = true }: { commands: CanvasCreateCommand[]; layout?: "grid" | "list"; title?: string; showSectionTitles?: boolean; showResources?: boolean }) {
    const theme = canvasThemes[useActiveTheme()];
    const heading = title ?? (layout === "grid" ? "添加节点" : undefined);
    const projectCommands = commands.filter((command) => command.section === "project");
    const nodeCommands = commands.filter((command) =>
        command.section === "node" && (layout !== "list" || !advancedNodeIds.has(command.id)),
    );
    const moreNodeCommands = layout === "list" ? commands.filter((command) => command.section === "node" && advancedNodeIds.has(command.id)) : [];
    const workflowCommands = commands.filter((command) => command.section === "workflow");
    const resourceCommands = commands.filter((command) => command.section === "resource");

    return (
        <div>
            {heading && <header className="flex min-h-7 items-center justify-between gap-2 border-b pb-2" style={{ borderColor: theme.toolbar.border }}>
                <h2 className="font-semibold leading-none" style={{ fontSize: "var(--fs-caption)" }}>{heading}</h2>
                {layout !== "list" && projectCommands.map((command) => (
                    <button
                        key={command.id}
                        type="button"
                        className="inline-flex h-6 min-w-0 items-center gap-1 rounded-[var(--dock-item-radius)] px-1.5 font-medium outline-none transition-colors hover:bg-black/5 focus-visible:ring-2 dark:hover:bg-white/8 [&_svg]:size-3"
                        style={{ color: theme.node.muted, fontSize: "var(--fs-tiny)", "--tw-ring-color": theme.node.muted } as CSSProperties}
                        title={command.label}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={command.onClick}
                    >
                        {command.icon}
                        <span className="whitespace-nowrap">{command.label}</span>
                    </button>
                ))}
            </header>}

            {showSectionTitles ? <MenuSection title="创作节点" color={theme.node.muted} /> : null}
            {layout === "list" ? <CanvasCreateCommandList commands={nodeCommands} /> : <CanvasCreateCommandGrid commands={nodeCommands} variant="node" />}

            {moreNodeCommands.length > 0 && (
                <details className="mt-1">
                    <summary className="cursor-pointer rounded-md px-1.5 py-1.5 text-xs font-medium hover:bg-black/5 dark:hover:bg-white/[.08]" style={{ color: theme.node.muted }}>更多节点</summary>
                    <CanvasCreateCommandList commands={moreNodeCommands} />
                </details>
            )}

            {layout !== "list" && workflowCommands.length ? (
                <>
                    <MenuSection title="工作流" color={theme.node.muted} spaced />
                    <CanvasCreateCommandGrid commands={workflowCommands} variant="workflow" />
                </>
            ) : null}

            {showResources ? <>
                <MenuSection title="导入资源" color={theme.node.muted} spaced />
                {layout === "list" ? <CanvasCreateCommandList commands={resourceCommands} /> : <CanvasCreateCommandGrid commands={resourceCommands} variant="compact" />}
            </> : null}
        </div>
    );
}

function CanvasCreateCommandList({ commands }: { commands: CanvasCreateCommand[] }) {
    const theme = canvasThemes[useActiveTheme()];
    return (
        <div className="grid gap-0.5">
            {commands.map((command) => (
                    <button
                        key={command.id}
                        type="button"
                        disabled={Boolean(command.disabledReason)}
                        aria-disabled={Boolean(command.disabledReason)}
                        aria-description={command.disabledReason}
                        className={cn("group flex min-h-8 w-full items-center gap-2 rounded-md px-1.5 text-left outline-none transition-colors focus-visible:ring-2", command.disabledReason ? "cursor-not-allowed opacity-40 grayscale" : "hover:bg-black/5 dark:hover:bg-white/[.08]")}
                        style={{ color: theme.node.text, "--tw-ring-color": theme.toolbar.border } as CSSProperties}
                        title={command.disabledReason ? `${command.label}：${command.disabledReason}` : command.label}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={() => { if (!command.disabledReason) command.onClick(); }}
                >
                    <span className="grid size-5 shrink-0 place-items-center opacity-80 [&_svg]:size-4">{command.icon}</span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium">{command.label}</span>
                    {command.badge ? <span className="shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold opacity-70">{command.badge}</span> : null}
                </button>
            ))}
        </div>
    );
}

function CanvasCreateCommandGrid({ commands, variant }: { commands: CanvasCreateCommand[]; variant: "node" | "compact" | "workflow" }) {
    const theme = canvasThemes[useActiveTheme()];
    const reducedMotion = useReducedMotion();

    return (
        <div className={cn("grid gap-1", variant === "node" ? "grid-cols-4" : variant === "workflow" ? "grid-cols-1" : "grid-cols-2")}>
            {commands.map((command) => (
                <motion.button
                    key={command.id}
                    type="button"
                    disabled={Boolean(command.disabledReason)}
                    aria-disabled={Boolean(command.disabledReason)}
                    aria-description={command.disabledReason}
                    whileHover={reducedMotion ? undefined : { y: -1 }}
                    whileTap={reducedMotion ? undefined : { scale: 0.98 }}
                    transition={aceternityMotion.spring.dock}
                    className={cn(
                        "group min-w-0 overflow-hidden border border-black/10 bg-white/70 outline-none transition-colors focus-visible:ring-2 dark:border-white/10 dark:bg-white/[.04]",
                        command.disabledReason ? "cursor-not-allowed opacity-40 grayscale" : "hover:border-black/20 hover:bg-black/5 dark:hover:border-white/20 dark:hover:bg-white/8",
                        variant === "node"
                            ? "flex h-[var(--canvas-create-node-height)] flex-col items-start justify-between rounded-[var(--dock-item-radius)] px-2 py-2 text-left"
                            : variant === "workflow"
                                ? "flex h-[var(--canvas-create-resource-height)] items-center justify-start gap-2 rounded-[var(--dock-item-radius)] px-2 text-left"
                                : "flex h-[var(--canvas-create-resource-height)] items-center justify-center gap-1.5 rounded-[var(--dock-item-radius)] px-2 text-center",
                    )}
                    style={{ color: theme.node.text, "--tw-ring-color": theme.toolbar.border } as CSSProperties}
                    title={command.disabledReason ? `${command.label}：${command.disabledReason}` : command.label}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => { if (!command.disabledReason) command.onClick(); }}
                >
                    {variant === "node" ? (
                        <>
                            <span className="flex w-full min-w-0 items-center justify-between gap-1">
                                <span className="grid size-6 shrink-0 place-items-center opacity-65 transition-opacity group-hover:opacity-100 [&_svg]:size-5">{command.icon}</span>
                                {command.badge ? <span className="shrink-0 font-medium leading-none" style={{ color: theme.node.muted, fontSize: "var(--fs-tiny)" }}>{command.badge}</span> : null}
                            </span>
                            <span className="block w-full overflow-hidden text-ellipsis whitespace-nowrap font-medium leading-none" style={{ fontSize: "var(--fs-label)" }}>{command.label}</span>
                        </>
                    ) : (
                        <>
                            <span className="grid size-4 shrink-0 place-items-center opacity-65 transition-opacity group-hover:opacity-100 [&_svg]:size-3.5">{command.icon}</span>
                            <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-medium leading-none" style={{ fontSize: "var(--fs-label)" }}>{command.label}</span>
                        </>
                    )}
                </motion.button>
            ))}
        </div>
    );
}

function MenuSection({ title, color, spaced = false }: { title: string; color: string; spaced?: boolean }) {
    return <h3 className="mb-1 mt-2 px-1 font-medium leading-none" style={{ color, fontSize: "var(--fs-tiny)", marginTop: spaced ? "var(--space-4)" : "var(--space-2)" }}>{title}</h3>;
}
