import { Button } from "antd";
import { ScrollText } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type CSSProperties, type ReactNode } from "react";

import { normalizeAppVersion, useChangelogModalStore } from "@/stores/use-changelog-modal-store";

const AppChangelogDialog = lazy(() => import("@/components/layout/app-changelog-dialog").then((module) => ({ default: module.AppChangelogDialog })));

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";

type AppChangelogButtonProps = {
    appearance?: "plain" | "button";
    className?: string;
    style?: CSSProperties;
    showVersion?: boolean;
    showLabel?: boolean;
    showIcon?: boolean;
    labelClassName?: string;
    versionClassName?: string;
    icon?: ReactNode;
    label?: ReactNode;
    version?: string;
    ariaLabel?: string;
};

let changelogHostMounted = false;

export function isChangelogHostMounted() {
    return changelogHostMounted;
}

export function formatAppVersionLabel(version: string) {
    return normalizeAppVersion(version);
}

export function AppChangelogHost({
    onRestartUpdate,
}: {
    onRestartUpdate?: () => void;
}) {
    const open = useChangelogModalStore((state) => state.open);
    const mode = useChangelogModalStore((state) => state.mode);
    const pendingRelease = useChangelogModalStore((state) => state.pendingRelease);
    const bootstrapForVersion = useChangelogModalStore((state) => state.bootstrapForVersion);
    const close = useChangelogModalStore((state) => state.close);

    useEffect(() => {
        changelogHostMounted = true;
        return () => {
            changelogHostMounted = false;
        };
    }, []);

    useEffect(() => {
        if (APP_VERSION) {
            bootstrapForVersion(APP_VERSION);
        }
    }, [bootstrapForVersion]);

    if (!open) return null;

    return (
        <Suspense fallback={null}>
            <AppChangelogDialog
                open
                mode={mode}
                pendingRelease={pendingRelease}
                onRestartUpdate={onRestartUpdate}
                onClose={() => close(APP_VERSION)}
            />
        </Suspense>
    );
}

export function AppChangelogButton({
    appearance = "plain",
    className,
    style,
    showVersion = false,
    showLabel = false,
    showIcon = true,
    labelClassName,
    versionClassName,
    icon,
    label = "更新日志",
    version,
    ariaLabel,
}: AppChangelogButtonProps) {
    const [localOpen, setLocalOpen] = useState(false);
    const openChangelog = useChangelogModalStore((state) => state.openChangelog);
    const displayed = formatAppVersionLabel(version ?? APP_VERSION);
    const resolvedAriaLabel = ariaLabel || (displayed ? `当前版本 ${displayed}，查看更新日志` : "查看更新日志");

    const handleClick = () => {
        if (changelogHostMounted) {
            openChangelog(displayed || APP_VERSION);
            return;
        }
        setLocalOpen(true);
    };

    return (
        <>
            {appearance === "button" ? (
                <Button className={className} style={style} onClick={handleClick} aria-label={resolvedAriaLabel} title={displayed ? `当前版本 ${displayed}` : "更新日志"}>
                    {label}
                </Button>
            ) : (
                <button type="button" className={className} style={style} onClick={handleClick} aria-label={resolvedAriaLabel} title={displayed ? `当前版本 ${displayed}` : "更新日志"}>
                    {showIcon ? (icon ?? <ScrollText className="size-4 shrink-0" />) : null}
                    {showLabel ? <span className={`whitespace-nowrap ${labelClassName || ""}`}>{label}</span> : null}
                    {showVersion && displayed ? <span className={versionClassName}>{displayed}</span> : null}
                </button>
            )}
            {localOpen ? (
                <Suspense fallback={null}>
                    <AppChangelogDialog open onClose={() => setLocalOpen(false)} />
                </Suspense>
            ) : null}
        </>
    );
}
