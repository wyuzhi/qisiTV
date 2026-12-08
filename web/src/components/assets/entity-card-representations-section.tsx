import { Button, Input, Popover, Select } from "antd";
import { Image as ImageIcon, MapPin, Package, Plus, Star, Trash2, Upload, UserRound } from "lucide-react";
import { useState, type ReactNode, type RefObject } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import {
    ENTITY_CATEGORY_META,
    ENTITY_REPRESENTATION_ROLES,
    MAX_ENTITY_REPRESENTATIONS,
    entityRepresentationRoleLabel,
} from "@/lib/entity-card";
import { resourceFileUrl } from "@/services/api/resources";
import type { EntityCategory, EntityRepresentation, ImageAsset } from "@/stores/asset-types";
import type { CanvasNodeData } from "@/types/canvas";

export function EntityCategoryGlyph({ category, className = "size-4" }: { category: EntityCategory; className?: string }) {
    if (category === "environment") return <MapPin className={className} />;
    if (category === "prop") return <Package className={className} />;
    return <UserRound className={className} />;
}

type Props = {
    category: EntityCategory;
    title: string;
    representations: EntityRepresentation[];
    activeRep: EntityRepresentation | null;
    uploadingImages: boolean;
    remainingSlots: number;
    imageUploadInputRef: RefObject<HTMLInputElement | null>;
    libraryImageAssets: ImageAsset[];
    canvasImageNodes: CanvasNodeData[];
    onSelectRep: (id: string) => void;
    onUpdateActiveRep: (patch: Partial<EntityRepresentation>) => void;
    onSetPrimary: (id: string) => void;
    onRemoveRep: (id: string) => void;
    onPickLibraryImage: (img: ImageAsset) => Promise<void> | void;
    onPickCanvasImage: (node: CanvasNodeData) => Promise<void> | void;
    aiGenerateTrigger?: ReactNode;
    readOnly?: boolean;
};

export function EntityCardRepresentationsSection({
    category,
    title,
    representations,
    activeRep,
    uploadingImages,
    remainingSlots,
    imageUploadInputRef,
    libraryImageAssets,
    canvasImageNodes,
    onSelectRep,
    onUpdateActiveRep,
    onSetPrimary,
    onRemoveRep,
    onPickLibraryImage,
    onPickCanvasImage,
    aiGenerateTrigger,
    readOnly = false,
}: Props) {
    const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
    const [canvasPickerOpen, setCanvasPickerOpen] = useState(false);
    const meta = ENTITY_CATEGORY_META[category];
    const roleOptions = ENTITY_REPRESENTATION_ROLES[category];

    return (
        <section className="flex min-h-0 flex-col border-b border-border bg-foreground/[.03] md:border-b-0 md:border-r" aria-label="多图参考管理">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-semibold">
                    <ImageIcon className="size-3.5" />
                    <span>参考图（{representations.length}/{MAX_ENTITY_REPRESENTATIONS}）</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {aiGenerateTrigger}
                    <Button
                        size="small"
                        loading={uploadingImages}
                        disabled={readOnly || remainingSlots <= 0}
                        icon={<Upload className="size-3.5" />}
                        onClick={() => imageUploadInputRef.current?.click()}
                    >
                        上传图片
                    </Button>
                    <Popover
                        open={libraryPickerOpen}
                        onOpenChange={setLibraryPickerOpen}
                        trigger="click"
                        placement="bottomRight"
                        content={
                            <div className="w-72 space-y-2">
                                <div className="text-xs font-medium text-foreground">从个人素材库选择图片</div>
                                {libraryImageAssets.length === 0 ? (
                                    <div className="py-4 text-center text-xs text-[var(--user-ink-muted)]">素材库暂无图片</div>
                                ) : (
                                    <div className="thin-scrollbar grid max-h-60 grid-cols-3 gap-2 overflow-y-auto">
                                        {libraryImageAssets.slice(0, 36).map((img) => (
                                            <button
                                                key={img.id}
                                                type="button"
                                                className="group relative aspect-square overflow-hidden rounded-md border border-border bg-foreground/[.04] hover:border-foreground/50"
                                                onClick={() => {
                                                    setLibraryPickerOpen(false);
                                                    void onPickLibraryImage(img);
                                                }}
                                                title={img.title}
                                            >
                                                <CachedResourceImage
                                                    storageKey={img.data.storageKey}
                                                    src={img.data.dataUrl}
                                                    alt={img.title}
                                                    className="size-full object-cover"
                                                />
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>
                        }
                    >
                        <Button size="small" disabled={readOnly || remainingSlots <= 0 || uploadingImages} icon={<Plus className="size-3.5" />}>
                            素材库
                        </Button>
                    </Popover>
                    {canvasImageNodes.length > 0 ? (
                        <Popover
                            open={canvasPickerOpen}
                            onOpenChange={setCanvasPickerOpen}
                            trigger="click"
                            placement="bottomRight"
                            content={
                                <div className="w-72 space-y-2">
                                    <div className="text-xs font-medium text-foreground">从当前画布选取图片</div>
                                    <div className="thin-scrollbar grid max-h-60 grid-cols-3 gap-2 overflow-y-auto">
                                        {canvasImageNodes.map((node) => (
                                            <button
                                                key={node.id}
                                                type="button"
                                                className="group relative aspect-square overflow-hidden rounded-md border border-border bg-foreground/[.04] hover:border-foreground/50"
                                                onClick={() => {
                                                    setCanvasPickerOpen(false);
                                                    void onPickCanvasImage(node);
                                                }}
                                                title={node.title}
                                            >
                                                <CachedResourceImage
                                                    storageKey={node.metadata?.storageKey}
                                                    src={node.metadata?.previewContent || node.metadata?.content || ""}
                                                    alt={node.title}
                                                    className="size-full object-cover"
                                                />
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            }
                        >
                            <Button size="small" disabled={readOnly || remainingSlots <= 0 || uploadingImages}>
                                从画布选
                            </Button>
                        </Popover>
                    ) : null}
                </div>
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center p-4">
                {activeRep ? (
                    <CachedResourceImage
                        eager
                        storageKey={activeRep.storageKey}
                        src={activeRep.url || (activeRep.resourceId ? resourceFileUrl(activeRep.resourceId) : "")}
                        alt={activeRep.label || title || meta.label}
                        className="max-h-full max-w-full rounded-lg object-contain shadow-sm"
                        fallback={<EntityCategoryGlyph category={category} className="size-12 text-foreground/25" />}
                    />
                ) : (
                    <button
                        type="button"
                        disabled={readOnly}
                        className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border px-8 py-10 text-[var(--user-ink-muted)] transition hover:border-foreground/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-55"
                        onClick={() => imageUploadInputRef.current?.click()}
                    >
                        <EntityCategoryGlyph category={category} className="size-10 stroke-[1.35]" />
                        <span className="text-xs font-medium">上传主定妆图、三视图或多角度参考图</span>
                        <span className="text-xs text-[var(--user-ink-muted)]">最多 8 张，生成时将按模型容量自动带入</span>
                    </button>
                )}
            </div>

            {representations.length > 0 ? (
                <div className="space-y-2.5 border-t border-border/70 bg-background/80 px-4 py-3">
                    {activeRep ? (
                        <div className="flex flex-wrap items-center gap-2">
                            <Select
                                size="small"
                                className="w-28"
                                aria-label="当前参考图类型"
                                value={activeRep.role}
                                options={roleOptions}
                                disabled={readOnly}
                                onChange={(role) => onUpdateActiveRep({ role })}
                            />
                            <Input
                                size="small"
                                className="min-w-0 flex-1"
                                placeholder="备注标签（可选，如：雨衣造型）"
                                value={activeRep.label || ""}
                                disabled={readOnly}
                                onChange={(event) => onUpdateActiveRep({ label: event.target.value })}
                            />
                            <Button
                                size="small"
                                icon={<Star className="size-3.5" />}
                                disabled={readOnly || (representations[0]?.id === activeRep.id && activeRep.role === "primary")}
                                onClick={() => onSetPrimary(activeRep.id)}
                            >
                                设为主图
                            </Button>
                            <Button
                                size="small"
                                danger
                                type="text"
                                aria-label="删除当前参考图"
                                disabled={readOnly}
                                icon={<Trash2 className="size-3.5" />}
                                onClick={() => onRemoveRep(activeRep.id)}
                            />
                        </div>
                    ) : null}
                    <div className="thin-scrollbar flex gap-2 overflow-x-auto pb-0.5">
                        {representations.map((rep, idx) => {
                            const selected = rep.id === activeRep?.id;
                            return (
                                <button
                                    key={rep.id}
                                    type="button"
                                    onClick={() => onSelectRep(rep.id)}
                                    className={`relative size-14 shrink-0 overflow-hidden rounded-lg border-2 transition ${selected ? "border-foreground" : "border-border hover:border-foreground/40"}`}
                                    title={rep.label || entityRepresentationRoleLabel(rep.role)}
                                >
                                    <CachedResourceImage
                                        storageKey={rep.storageKey}
                                        src={rep.url || (rep.resourceId ? resourceFileUrl(rep.resourceId) : "")}
                                        alt={rep.label || `参考图 ${idx + 1}`}
                                        className="size-full object-cover"
                                    />
                                    <span className="absolute inset-x-0 bottom-0 truncate bg-black/70 px-1 py-0.5 text-[11px] leading-tight text-white">
                                        {entityRepresentationRoleLabel(rep.role)}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </section>
    );
}
