import { Button, Switch, Tooltip } from "antd";
import { Lock, ShieldCheck, Unlock } from "lucide-react";

import { entityCardVersionLabel } from "@/lib/entity-card";

type Props = {
    mode: "create" | "edit";
    version: number;
    locked: boolean;
    projectExclusive: boolean;
    referencedShotCount: number;
    disabled?: boolean;
    onToggleLocked: (next: boolean) => void;
    onToggleProjectExclusive: (next: boolean) => void;
};

export function EntityCardVersionLockBar({
    mode,
    version,
    locked,
    projectExclusive,
    referencedShotCount,
    disabled = false,
    onToggleLocked,
    onToggleProjectExclusive,
}: Props) {
    const versionLabel = entityCardVersionLabel(version);
    return (
        <div
            className="space-y-2 rounded-lg border border-border bg-foreground/[.025] px-3 py-2.5"
            data-entity-version-lock-bar="true"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded bg-foreground/[.08] px-1.5 py-0.5 text-xs font-semibold tabular-nums text-foreground">
                        {versionLabel}
                    </span>
                    {locked ? (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                            <Lock className="size-3" />
                            <span>已定稿锁定</span>
                        </span>
                    ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                            <Unlock className="size-3" />
                            <span>可编辑</span>
                        </span>
                    )}
                    {projectExclusive ? (
                        <span className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-1.5 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
                            <ShieldCheck className="size-3" />
                            <span>本项目专属</span>
                        </span>
                    ) : null}
                </div>

                <div className="flex items-center gap-2.5">
                    <Tooltip title="标记为本项目专属主体，在画布、素材库与发行交付自查中显式标注专属归属，提示跨剧复用风险">
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--user-ink-muted)]">
                            <span>本项目专属</span>
                            <Switch
                                size="small"
                                checked={projectExclusive}
                                disabled={disabled || (mode === "edit" && locked)}
                                aria-label="本项目专属"
                                onChange={onToggleProjectExclusive}
                            />
                        </label>
                    </Tooltip>
                    <Button
                        size="small"
                        disabled={disabled}
                        icon={locked ? <Unlock className="size-3.5" /> : <Lock className="size-3.5" />}
                        onClick={() => onToggleLocked(!locked)}
                    >
                        {locked ? "解锁编辑" : "锁定定稿"}
                    </Button>
                </div>
            </div>

            <p className="m-0 text-xs leading-5 text-[var(--user-ink-muted)]">
                {mode === "edit" && locked
                    ? "已锁定保护：外貌设定、参考图、音色与专属标记均已冻结，助手与外部客户端无法私自改写或解锁；如需修改请先点击「解锁编辑」。"
                    : mode === "edit" && referencedShotCount > 0
                      ? `当前画布已有 ${referencedShotCount} 个镜头引用此卡；保存外貌/参考图/音色变更将自动升版为 ${entityCardVersionLabel(version + 1)}，并提示旧镜头检查重拍。`
                      : "定稿后可点击「锁定定稿」冻结形象；每次修改设定或参考图都会自动升版并追踪关联镜头。"}
            </p>
        </div>
    );
}
