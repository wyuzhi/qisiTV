import { useQuery } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { AudioLines, Play, Square, Unlink2, Upload, Volume2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { CHARACTER_VOICE_UPLOAD_ACCEPT, isSupportedCharacterVoiceFile } from "@/lib/character-voice-formats";
import { entityCardVoiceSampleResourceId, entityVoiceHasBinding } from "@/lib/entity-card";
import { getPlayingAudioVoiceId, previewAudioVoice, stopAudioVoicePreview } from "@/lib/voice-preview-player";
import { listVoiceProfiles } from "@/services/api/projects";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import type { AudioAsset, EntityVoiceBinding } from "@/stores/asset-types";
import type { CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    value: EntityVoiceBinding;
    libraryAudioAssets: AudioAsset[];
    canvasAudioNodes?: CanvasNodeData[];
    readOnly?: boolean;
    onChange: (next: EntityVoiceBinding) => void;
};

export function EntityCardVoiceSection({ open, value, libraryAudioAssets, canvasAudioNodes = [], readOnly = false, onChange }: Props) {
    const { message } = App.useApp();
    const audioInputRef = useRef<HTMLInputElement>(null);
    const [uploadingSample, setUploadingSample] = useState(false);
    const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(() => getPlayingAudioVoiceId());

    const profilesQuery = useQuery({
        queryKey: ["workspace-voice-profiles"],
        queryFn: ({ signal }) => listVoiceProfiles(signal),
        enabled: open,
        staleTime: 60_000,
        retry: 1,
    });

    useEffect(() => {
        if (!open) {
            stopAudioVoicePreview();
            setPlayingVoiceId(null);
        }
        return () => {
            stopAudioVoicePreview();
        };
    }, [open]);

    const profiles = profilesQuery.data?.profiles ?? [];
    const sampleResourceId = entityCardVoiceSampleResourceId(value);
    const sampleAudioUrl = sampleResourceId ? resourceFileUrl(sampleResourceId) : value.sampleUrl?.trim() || "";
    const hasBinding = entityVoiceHasBinding(value);

    const presetOptions = useMemo(
        () =>
            profiles.map((profile) => ({
                value: profile.id,
                label: [profile.name, profile.language, profile.timbre].filter(Boolean).join(" · "),
                profile,
            })),
        [profiles],
    );

    const existingSampleOptions = useMemo(() => {
        const items: Array<{ value: string; label: string; resourceId?: string; storageKey?: string; url: string; title: string }> = [];
        const seen = new Set<string>();
        for (const node of canvasAudioNodes) {
            const storageKey = node.metadata?.storageKey;
            const resourceId = resourceIdFromStorageKey(storageKey);
            const url = resourceId ? resourceFileUrl(resourceId) : node.metadata?.content || "";
            if (!url && !resourceId) continue;
            const key = resourceId ? `res:${resourceId}` : `url:${url}`;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push({
                value: key,
                label: `画布音频 · ${node.title || "未命名音频"}`,
                resourceId: resourceId || undefined,
                storageKey: storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined),
                url,
                title: node.title || "画布音频样本",
            });
        }
        for (const asset of libraryAudioAssets) {
            const resourceId = resourceIdFromStorageKey(asset.data.storageKey);
            const url = resourceId ? resourceFileUrl(resourceId) : asset.data.url || "";
            if (!url && !resourceId) continue;
            const key = resourceId ? `res:${resourceId}` : `url:${url}`;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push({
                value: key,
                label: `素材库 · ${asset.title || "未命名音频"}`,
                resourceId: resourceId || undefined,
                storageKey: asset.data.storageKey || (resourceId ? resourceStorageKey(resourceId) : undefined),
                url,
                title: asset.title || "素材库音频样本",
            });
        }
        return items;
    }, [canvasAudioNodes, libraryAudioAssets]);

    const handleSelectProfile = (profileId: string | undefined) => {
        if (!profileId) {
            onChange({
                ...value,
                profileId: undefined,
                voiceKey: undefined,
                voiceName: sampleAudioUrl ? value.voiceName : undefined,
                provider: undefined,
            });
            return;
        }
        const profile = profiles.find((item) => item.id === profileId);
        if (!profile) return;
        const profileSampleId = profile.sampleResourceId?.trim() || undefined;
        onChange({
            ...value,
            profileId: profile.id,
            voiceKey: profile.voiceKey,
            voiceName: profile.name,
            provider: profile.provider,
            language: profile.language || value.language,
            timbre: profile.timbre || value.timbre,
            sampleResourceId: profileSampleId,
            sampleStorageKey: profileSampleId ? resourceStorageKey(profileSampleId) : undefined,
            sampleUrl: profileSampleId ? resourceFileUrl(profileSampleId) : undefined,
        });
    };

    const clearSample = () => {
        onChange({
            ...value,
            sampleResourceId: undefined,
            sampleStorageKey: undefined,
            sampleUrl: undefined,
            ...(value.voiceKey?.trim() ? {} : { voiceName: undefined }),
        });
    };

    const handleUploadAudioSample = async (file?: File) => {
        if (!file) return;
        if (!isSupportedCharacterVoiceFile(file)) {
            message.warning("不支持该音频格式，请上传 MP3、WAV、M4A、AAC、FLAC、OGG、Opus 或 WebM 音频");
            return;
        }
        setUploadingSample(true);
        try {
            const resource = await uploadResourceFile(file, "audio");
            onChange({
                ...value,
                voiceName: value.voiceName || file.name.replace(/\.[^.]+$/, "") || "自定义音色样本",
                sampleResourceId: resource.id,
                sampleStorageKey: resourceStorageKey(resource.id),
                sampleUrl: resourceFileUrl(resource.id),
            });
            message.success("已上传参考音色样本");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "上传音频样本失败");
        } finally {
            setUploadingSample(false);
        }
    };

    const handleTogglePreview = () => {
        const key = value.voiceKey?.trim();
        if (!key) return;
        if (playingVoiceId === key) {
            stopAudioVoicePreview();
            setPlayingVoiceId(null);
            return;
        }
        previewAudioVoice(key, (nextPlaying) => setPlayingVoiceId(nextPlaying));
    };

    return (
        <section className="space-y-3 rounded-xl border border-border bg-foreground/[.02] p-4" aria-label="角色音色绑定">
            <input
                ref={audioInputRef}
                type="file"
                accept={CHARACTER_VOICE_UPLOAD_ACCEPT}
                className="hidden"
                onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    void handleUploadAudioSample(file);
                }}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <span className="grid size-6 place-items-center rounded bg-foreground/[.06]">
                        <AudioLines className="size-3.5" />
                    </span>
                    <span>声音与音色绑定</span>
                    {hasBinding ? (
                        <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                            已绑定
                        </span>
                    ) : (
                        <span className="rounded bg-foreground/[.06] px-1.5 py-0.5 text-xs text-[var(--user-ink-muted)]">
                            未绑定
                        </span>
                    )}
                </div>
                {hasBinding && !readOnly ? (
                    <Button
                        size="small"
                        type="text"
                        icon={<Unlink2 className="size-3.5" />}
                        onClick={() => {
                            stopAudioVoicePreview();
                            setPlayingVoiceId(null);
                            onChange({});
                        }}
                    >
                        清除绑定
                    </Button>
                ) : null}
            </div>

            <div className="grid gap-2.5">
                <div className="grid gap-1">
                    <span className="text-xs text-[var(--user-ink-muted)]">预设音色（配音任务直接沿用）</span>
                    <div className="flex items-center gap-2">
                        <Select
                            className="min-w-0 flex-1"
                            size="small"
                            allowClear
                            showSearch
                            disabled={readOnly}
                            optionFilterProp="label"
                            loading={profilesQuery.isLoading}
                            placeholder="选择系统预设音色（可选）"
                            aria-label="选择预设音色"
                            value={value.profileId || profiles.find((p) => value.voiceKey && p.voiceKey === value.voiceKey)?.id}
                            options={presetOptions.map(({ value: id, label }) => ({ value: id, label }))}
                            onChange={(next) => handleSelectProfile(next)}
                        />
                        {value.voiceKey ? (
                            <Button
                                size="small"
                                icon={playingVoiceId === value.voiceKey ? <Square className="size-3" /> : <Play className="size-3" />}
                                onClick={handleTogglePreview}
                            >
                                {playingVoiceId === value.voiceKey ? "停止" : "试听"}
                            </Button>
                        ) : null}
                    </div>
                </div>

                <div className="grid gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-[var(--user-ink-muted)]">音频参考样本（视频口型与声音克隆参考）</span>
                        <Button
                            size="small"
                            loading={uploadingSample}
                            disabled={readOnly}
                            icon={<Upload className="size-3.5" />}
                            onClick={() => audioInputRef.current?.click()}
                        >
                            上传音频样本
                        </Button>
                    </div>
                    {existingSampleOptions.length > 0 ? (
                        <Select
                            size="small"
                            allowClear
                            showSearch
                            disabled={readOnly}
                            optionFilterProp="label"
                            placeholder="或从当前画布 / 个人素材库选择已有音频"
                            aria-label="从已有音频选择参考样本"
                            value={
                                sampleResourceId
                                    ? existingSampleOptions.find((item) => item.resourceId === sampleResourceId)?.value
                                    : sampleAudioUrl
                                        ? existingSampleOptions.find((item) => item.url === sampleAudioUrl)?.value
                                        : undefined
                            }
                            options={existingSampleOptions.map(({ value: optVal, label }) => ({ value: optVal, label }))}
                            onChange={(next) => {
                                if (!next) {
                                    clearSample();
                                    return;
                                }
                                const picked = existingSampleOptions.find((item) => item.value === next);
                                if (!picked) return;
                                onChange({
                                    ...value,
                                    voiceName: value.voiceName || picked.title,
                                    sampleResourceId: picked.resourceId,
                                    sampleStorageKey: picked.storageKey,
                                    sampleUrl: picked.url,
                                });
                            }}
                        />
                    ) : null}
                    {sampleAudioUrl ? (
                        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
                            <Volume2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-300" />
                            <audio controls src={sampleAudioUrl} className="h-8 min-w-0 flex-1" preload="metadata" />
                            {!readOnly ? (
                                <Button
                                    size="small"
                                    type="text"
                                    onClick={clearSample}
                                >
                                    移除
                                </Button>
                            ) : null}
                        </div>
                    ) : null}
                </div>

                <div className="grid gap-2 sm:grid-cols-3">
                    <label className="grid gap-1">
                        <span className="text-xs text-[var(--user-ink-muted)]">语言与口音</span>
                        <Input
                            size="small"
                            disabled={readOnly}
                            placeholder="例如：普通话标准"
                            value={value.language || ""}
                            onChange={(event) => onChange({ ...value, language: event.target.value })}
                        />
                    </label>
                    <label className="grid gap-1">
                        <span className="text-xs text-[var(--user-ink-muted)]">声音年龄感</span>
                        <Input
                            size="small"
                            disabled={readOnly}
                            placeholder="例如：25岁青年女声"
                            value={value.voiceAge || ""}
                            onChange={(event) => onChange({ ...value, voiceAge: event.target.value })}
                        />
                    </label>
                    <label className="grid gap-1">
                        <span className="text-xs text-[var(--user-ink-muted)]">音色气质</span>
                        <Input
                            size="small"
                            disabled={readOnly}
                            placeholder="例如：冷静克制、低沉"
                            value={value.timbre || ""}
                            onChange={(event) => onChange({ ...value, timbre: event.target.value })}
                        />
                    </label>
                </div>

                <label className="grid gap-1">
                    <span className="text-xs text-[var(--user-ink-muted)]">表演与朗读要求</span>
                    <Input.TextArea
                        rows={2}
                        disabled={readOnly}
                        placeholder="例如：语速偏慢，带轻度压抑感，句尾轻微上扬"
                        value={value.instructions || ""}
                        onChange={(event) => onChange({ ...value, instructions: event.target.value })}
                    />
                </label>
            </div>
        </section>
    );
}
