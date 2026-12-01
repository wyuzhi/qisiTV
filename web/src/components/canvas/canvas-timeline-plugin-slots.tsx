import { App, Button, Dropdown, type MenuProps } from "antd";
import { Blocks, ChevronDown, FolderArchive } from "lucide-react";
import { Component, useState, type ReactNode } from "react";

import { Tooltip } from "@/components/ui/base/tooltip";
import type { PluginTimelineContext } from "@/lib/plugins/plugin-types";
import { usePluginSlot } from "@/lib/plugins/slot-registry";

class TimelinePluginSlotBoundary extends Component<
    { pluginId: string; children: ReactNode },
    { failed: boolean }
> {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    componentDidCatch(error: Error) {
        console.warn(`[timeline-plugin-slot] Plugin "${this.props.pluginId}" failed to render:`, error);
    }
    render() {
        return this.state.failed ? null : this.props.children;
    }
}

function TimelinePluginRenderItem({
    renderFn,
    context,
}: {
    renderFn: (ctx: PluginTimelineContext) => ReactNode;
    context: PluginTimelineContext;
}) {
    return <>{renderFn(context)}</>;
}

export function CanvasTimelinePluginToolbarActions({
    context,
}: {
    context: PluginTimelineContext;
}) {
    const { message } = App.useApp();
    const entries = usePluginSlot("timeline.toolbar");
    const [busyId, setBusyId] = useState<string | null>(null);

    if (entries.length === 0) return null;

    return (
        <>
            {entries.map((entry) => {
                const payload = entry.payload;
                if (typeof payload.render === "function") {
                    return (
                        <TimelinePluginSlotBoundary key={entry.entryId} pluginId={entry.pluginId}>
                            <TimelinePluginRenderItem renderFn={payload.render} context={context} />
                        </TimelinePluginSlotBoundary>
                    );
                }
                let isDisabled = false;
                let isActive = false;
                try {
                    isDisabled = typeof payload.disabled === "function" ? Boolean(payload.disabled(context)) : false;
                    isActive = typeof payload.active === "function" ? Boolean(payload.active(context)) : false;
                } catch (err) {
                    console.warn(`[timeline.toolbar] Plugin "${entry.pluginId}" predicate threw:`, err);
                    return null;
                }
                const button = (
                    <Button
                        key={entry.entryId}
                        size="small"
                        data-timeline-plugin-action={`${entry.pluginId}:${payload.id}`}
                        icon={payload.icon ?? <Blocks className="size-3.5" />}
                        aria-pressed={isActive || undefined}
                        loading={busyId === entry.entryId}
                        disabled={isDisabled || (busyId !== null && busyId !== entry.entryId)}
                        onClick={() => {
                            if (typeof payload.onClick !== "function") return;
                            setBusyId(entry.entryId);
                            void Promise.resolve()
                                .then(() => payload.onClick?.(context))
                                .catch((error) => {
                                    message.error(error instanceof Error ? error.message : `插件「${payload.label}」执行失败`);
                                })
                                .finally(() => setBusyId((current) => (current === entry.entryId ? null : current)));
                        }}
                    >
                        {payload.label}
                    </Button>
                );
                return payload.title ? (
                    <Tooltip key={entry.entryId} title={payload.title}>
                        {button}
                    </Tooltip>
                ) : button;
            })}
        </>
    );
}

export function CanvasTimelineProjectExportAction({
    context,
    exporting,
    hasRenderableMedia,
    onExportFcpxml,
}: {
    context: PluginTimelineContext;
    exporting: boolean;
    hasRenderableMedia: boolean;
    onExportFcpxml?: () => void;
}) {
    const { message } = App.useApp();
    const pluginExports = usePluginSlot("timeline.export");
    const [pluginExporting, setPluginExporting] = useState(false);

    if (!onExportFcpxml && pluginExports.length === 0) return null;

    if (pluginExports.length === 0 && onExportFcpxml) {
        return (
            <Tooltip title="导出 FCPXML 工程 + 有序素材 + SRT 字幕包，可直接导入达芬奇 / Final Cut Pro / Premiere 精剪">
                <Button size="small" icon={<FolderArchive className="size-3.5" />} loading={exporting} disabled={!hasRenderableMedia} onClick={onExportFcpxml}>
                    导出剪辑工程
                </Button>
            </Tooltip>
        );
    }

    const menuItems: NonNullable<MenuProps["items"]> = [
        ...(onExportFcpxml
            ? [
                  {
                      key: "builtin:fcpxml",
                      icon: <FolderArchive className="size-3.5" />,
                      disabled: exporting || !hasRenderableMedia,
                      label: (
                          <div className="flex flex-col py-0.5">
                              <span>FCPXML 剪辑工程包 (.zip)</span>
                              <span className="text-xs text-[var(--user-ink-muted)]">标准工程 + 素材 + SRT，支持达芬奇 / FCP / Premiere</span>
                          </div>
                      ),
                      onClick: onExportFcpxml,
                  },
                  { type: "divider" as const },
              ]
            : []),
        ...pluginExports.map((entry) => {
            const payload = entry.payload;
            let disabled = exporting || pluginExporting;
            try {
                if (!disabled && typeof payload.disabled === "function") {
                    disabled = Boolean(payload.disabled(context));
                }
            } catch (err) {
                console.warn(`[timeline.export] Plugin "${entry.pluginId}" disabled predicate threw:`, err);
                disabled = true;
            }
            return {
                key: `plugin:${entry.entryId}`,
                icon: payload.icon ?? <Blocks className="size-3.5" />,
                disabled,
                label: (
                    <div className="flex flex-col py-0.5">
                        <span>{payload.label}</span>
                        {payload.description ? <span className="text-xs text-[var(--user-ink-muted)]">{payload.description}</span> : null}
                    </div>
                ),
                onClick: () => {
                    setPluginExporting(true);
                    void Promise.resolve()
                        .then(() => payload.onExport(context))
                        .catch((error) => {
                            message.error(error instanceof Error ? error.message : `导出「${payload.label}」失败`);
                        })
                        .finally(() => setPluginExporting(false));
                },
            };
        }),
    ];

    return (
        <Dropdown trigger={["click"]} placement="topRight" menu={{ items: menuItems }}>
            <Button
                size="small"
                icon={<FolderArchive className="size-3.5" />}
                loading={exporting || pluginExporting}
                data-timeline-export-menu="true"
            >
                <span className="inline-flex items-center gap-1">
                    导出剪辑工程
                    <ChevronDown className="size-3 opacity-70" />
                </span>
            </Button>
        </Dropdown>
    );
}
