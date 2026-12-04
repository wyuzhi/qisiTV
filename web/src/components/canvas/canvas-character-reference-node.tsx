import { Image as ImageIcon, MapPin, Package, UserRound, Volume2 } from "lucide-react";
import type { ReactNode } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { entityCategoryLabel, normalizeEntityCategory } from "@/lib/entity-card";
import type { CanvasNodeData } from "@/types/canvas";

export function CanvasCharacterReferenceNodeContent({ node }: { node: CanvasNodeData }) {
    const category = normalizeEntityCategory(node.metadata?.entityCategory);
    const visualReady = node.metadata?.characterVisualStatus === "ready";
    const voiceReady = node.metadata?.characterVoiceStatus === "ready";
    const repCount = node.metadata?.entityRepresentationCount || 0;
    const FallbackIcon = category === "environment" ? MapPin : category === "prop" ? Package : UserRound;
    const placeholder = <div className="grid h-full place-items-center text-foreground/22"><FallbackIcon className="size-12" /></div>;
    const visualLabel = visualReady ? (repCount > 1 ? `参考图 ${repCount} 张` : "形象就绪") : "形象待完善";
    return <div className="flex h-full w-full flex-col overflow-hidden bg-background">
        <div className="relative min-h-0 flex-1 overflow-hidden bg-foreground/[.045]">
            {node.metadata?.characterCoverUrl || node.metadata?.storageKey ? <CachedResourceImage storageKey={node.metadata.storageKey} src={node.metadata.characterCoverUrl || ""} alt={node.metadata?.characterName || node.title} className="h-full w-full object-contain p-2" draggable={false} fallback={placeholder} /> : placeholder}
            <span className="absolute left-3 top-3 inline-flex items-center gap-1 rounded bg-black/65 px-2 py-1 text-[var(--fs-tiny)] font-medium text-white">
                <FallbackIcon className="size-3" />
                <span>{entityCategoryLabel(category)}</span>
            </span>
        </div>
        <div className="shrink-0 border-t border-border/70 px-3 py-2.5">
            <div className="truncate text-sm font-semibold">{node.metadata?.characterName || node.title}</div>
            <div className="mt-2 flex min-w-0 gap-1.5">
                <State icon={<ImageIcon className="size-3" />} ready={visualReady} label={visualLabel} />
                {category === "character" ? (
                    <State icon={<Volume2 className="size-3" />} ready={voiceReady} label={voiceReady ? node.metadata?.characterVoiceName || "声音已绑定" : "声音未绑定"} />
                ) : null}
            </div>
        </div>
    </div>;
}

function State({ icon, ready, label }: { icon: ReactNode; ready: boolean; label: string }) {
    return <span className={`inline-flex min-w-0 items-center gap-1 rounded px-1.5 py-1 text-[var(--fs-tiny)] ${ready ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-foreground/[.055] text-foreground/45"}`}>{icon}<span className="truncate">{label}</span></span>;
}
