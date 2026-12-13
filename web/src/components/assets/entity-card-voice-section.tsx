import { useQuery } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { AudioLines, Play, Square, Unlink2, Upload, Volume2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useRenderableAudioUrl } from "@/hooks/use-renderable-audio-url";
import { CHARACTER_VOICE_UPLOAD_ACCEPT, isSupportedCharacterVoiceFile } from "@/lib/character-voice-formats";
import { entityCardVoiceSampleResourceId, entityVoiceHasBinding } from "@/lib/entity-card";
import { collectCatalogPresetVoices, type CatalogPresetVoiceOption } from "@/lib/model-selection";
import { getPlayingAudioVoiceId, isPlayableVoicePreviewUrl, previewAudioVoice, stopAudioVoicePreview } from "@/lib/voice-preview-player";
import { listVoiceProfiles } from "@/services/api/projects";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import type { AudioAsset, EntityVoiceBinding } from "@/stores/asset-types";
import { useConfigStore } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    value: EntityVoiceBinding;
    libraryAudioAssets: AudioAsset[];
    canvasAudioNodes?: CanvasNodeData[];
    readOnly?: boolean;
    onChange: (next: EntityVoiceBinding) => void;
};

type PresetSelectItem = {
    value: string;
    label: string;
    voiceKey: string;
    voiceName: string;
    provider?: string;
    language?: string;
    timbre?: string;
    profileId?: string;
    sampleResourceId?: string;
};

type PresetSelectGroup = {
    label: string;
    options: Array<{ value: string; label: string }>;
};

export function EntityCardVoiceSection({ open, value, libraryAudioAssets, canvasAudioNodes = [], readOnly = false, onChange }: Props) {
    const { message } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const audioInputRef = useRef<HTMLInputElement>(null);
    const sampleAudioRef = useRef<HTMLAudioElement>(null);
    const [uploadingSample, setUploadingSample] = useState(false);
    const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(() => getPlayingAudioVoiceId());

    const pauseSampleAudio = () => {
        const el = sampleAudioRef.current;
        if (!el) return;
        try {
            el.pause();
        } catch {
            // Ignore pause failure on detached media elements
        }
    };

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
            pauseSampleAudio();
            setPlayingVoiceId(null);
        }
        return () => {
            stopAudioVoicePreview();
        };
    }, [open]);

    const currentTrimmedVoiceKey = value.voiceKey?.trim() || "";
    useEffect(() => {
        const active = getPlayingAudioVoiceId();
        if (active && active !== currentTrimmedVoiceKey) {
            stopAudioVoicePreview();
            setPlayingVoiceId(null);
        }
    }, [currentTrimmedVoiceKey]);

    const profiles = profilesQuery.data?.profiles ?? [];
    const sampleResourceId = entityCardVoiceSampleResourceId(value);
    const rawSampleStorageKey = value.sampleStorageKey?.trim() || (sampleResourceId ? resourceStorageKey(sampleResourceId) : undefined);
    const rawSampleAudioUrl = sampleResourceId ? resourceFileUrl(sampleResourceId) : value.sampleUrl?.trim() || "";
    const hasSampleAudio = Boolean(rawSampleStorageKey || rawSampleAudioUrl);
    const hasBinding = entityVoiceHasBinding(value);

    const sampleAudio = useRenderableAudioUrl(rawSampleStorageKey, rawSampleAudioUrl, {
        enabled: open && hasSampleAudio,
        eager: true,
    });

    const catalogVoiceGroups = useMemo(() => collectCatalogPresetVoices(config), [config]);

    const { presetSelectOptions, presetItemsByValue, previewUrlByVoiceKey } = useMemo(() => {
        const itemsByValue = new Map<string, PresetSelectItem>();
        const previewByKey = new Map<string, string>();
        const groups: PresetSelectGroup[] = [];
        const catalogVoiceKeys = new Set<string>();

        for (const group of catalogVoiceGroups) {
            const opts: Array<{ value: string; label: string }> = [];
            for (const voice of group.options as CatalogPresetVoiceOption[]) {
                const optValue = `catalog:${voice.voiceKey}`;
                catalogVoiceKeys.add(voice.voiceKey);
                if (voice.previewUrl) previewByKey.set(voice.voiceKey, voice.previewUrl);
                itemsByValue.set(optValue, {
                    value: optValue,
                    label: voice.label,
                    voiceKey: voice.voiceKey,
                    voiceName: voice.label,
                    provider: voice.provider,
                });
                opts.push({ value: optValue, label: voice.label });
            }
            if (opts.length) {
                groups.push({ label: group.label, options: opts });
            }
        }

        const customProfileOpts: Array<{ value: string; label: string }> = [];
        const legacyProfileOpts: Array<{ value: string; label: string }> = [];
        const currentVoiceKey = value.voiceKey?.trim() || "";
        const hasCatalogVoices = catalogVoiceKeys.size > 0;

        for (const profile of profiles) {
            if (catalogVoiceKeys.has(profile.voiceKey)) continue;
            const isLegacyBuiltin = profile.provider === "openai_compatible" && !profile.sampleResourceId;
            if (isLegacyBuiltin && hasCatalogVoices && profile.voiceKey !== currentVoiceKey) {
                continue;
            }
            const optValue = `profile:${profile.id}`;
            const label = [profile.name, profile.language, profile.timbre].filter(Boolean).join(" · ");
            itemsByValue.set(optValue, {
                value: optValue,
                label,
                profileId: profile.id,
                voiceKey: profile.voiceKey,
                voiceName: profile.name,
                provider: profile.provider,
                language: profile.language,
                timbre: profile.timbre,
                sampleResourceId: profile.sampleResourceId?.trim() || undefined,
            });
            if (isLegacyBuiltin) {
                legacyProfileOpts.push({ value: optValue, label });
            } else {
                customProfileOpts.push({ value: optValue, label });
            }
        }

        if (customProfileOpts.length) {
            groups.push({ label: "自定义音色档案", options: customProfileOpts });
        }
        if (legacyProfileOpts.length) {
            groups.push({ label: hasCatalogVoices ? "历史兼容音色" : "通用预设音色", options: legacyProfileOpts });
        }

        // Preserve any previously saved custom voiceKey so opening an existing card never hides its binding.
        if (currentVoiceKey && !Array.from(itemsByValue.values()).some((item) => item.voiceKey === currentVoiceKey)) {
            const optValue = `bound:${currentVoiceKey}`;
            const label = value.voiceName?.trim() || currentVoiceKey;
            itemsByValue.set(optValue, {
                value: optValue,
                label,
                voiceKey: currentVoiceKey,
                voiceName: label,
                provider: value.provider,
            });
            groups.push({ label: "当前已绑定", options: [{ value: optValue, label }] });
        }

        return {
            presetSelectOptions: groups,
            presetItemsByValue: itemsByValue,
            previewUrlByVoiceKey: previewByKey,
        };
    }, [catalogVoiceGroups, profiles, value.voiceKey, value.voiceName, value.provider]);

    const selectedPresetValue = useMemo(() => {
        const key = value.voiceKey?.trim();
        if (key) {
            if (presetItemsByValue.has(`catalog:${key}`)) return `catalog:${key}`;
            for (const item of presetItemsByValue.values()) {
                if (item.voiceKey === key) return item.value;
            }
        }
        if (value.profileId && presetItemsByValue.has(`profile:${value.profileId}`)) {
            return `profile:${value.profileId}`;
        }
        return undefined;
    }, [presetItemsByValue, value.profileId, value.voiceKey]);

    const selectedPreviewUrl = useMemo(() => {
        const key = value.voiceKey?.trim();
        if (!key) return "";
        return previewUrlByVoiceKey.get(key) || "";
    }, [previewUrlByVoiceKey, value.voiceKey]);

    const canPreviewSelectedVoice = Boolean(value.voiceKey?.trim() && isPlayableVoicePreviewUrl(selectedPreviewUrl));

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

    const handleSelectProfile = (selectedValue: string | undefined) => {
        stopAudioVoicePreview();
        pauseSampleAudio();
        setPlayingVoiceId(null);
        if (!selectedValue) {
            onChange({
                ...value,
                profileId: undefined,
                voiceKey: undefined,
                voiceName: hasSampleAudio ? value.voiceName : undefined,
                provider: undefined,
            });
            return;
        }
        const picked = presetItemsByValue.get(selectedValue);
        if (!picked) return;
        const profileSampleId = picked.sampleResourceId;
        onChange({
            ...value,
            profileId: picked.profileId,
            voiceKey: picked.voiceKey,
            voiceName: picked.voiceName,
            provider: picked.provider,
            language: picked.language || value.language,
            timbre: picked.timbre || value.timbre,
            ...(profileSampleId
                ? {
                      sampleResourceId: profileSampleId,
                      sampleStorageKey: resourceStorageKey(profileSampleId),
                      sampleUrl: resourceFileUrl(profileSampleId),
                  }
                : {}),
        });
    };

    const clearSample = () => {
        pauseSampleAudio();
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
        const key = currentTrimmedVoiceKey;
        if (!key || !canPreviewSelectedVoice) return;
        pauseSampleAudio();
        if (playingVoiceId === key) {
            stopAudioVoicePreview();
            setPlayingVoiceId(null);
            return;
        }
        void previewAudioVoice(key, selectedPreviewUrl, (nextPlaying) => setPlayingVoiceId(nextPlaying), {
            onError: (msg) => message.warning(msg),
        });
    };

    const isPlayingSelectedVoice = Boolean(currentTrimmedVoiceKey && playingVoiceId === currentTrimmedVoiceKey);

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
                            pauseSampleAudio();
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
                            loading={profilesQuery.isLoading && catalogVoiceGroups.length === 0}
                            placeholder="选择系统预设音色（可选）"
                            aria-label="选择预设音色"
                            value={selectedPresetValue}
                            options={presetSelectOptions}
                            onChange={(next) => handleSelectProfile(next)}
                        />
                        {canPreviewSelectedVoice ? (
                            <Button
                                size="small"
                                icon={isPlayingSelectedVoice ? <Square className="size-3" /> : <Play className="size-3" />}
                                onClick={handleTogglePreview}
                            >
                                {isPlayingSelectedVoice ? "停止" : "试听"}
                            </Button>
                        ) : null}
                    </div>
                </div>

                <div className="grid gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-[var(--user-ink-muted)]">音频参考样本（独立于预设音色，用于视频口型与声音克隆参考）</span>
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
                                    : rawSampleAudioUrl
                                        ? existingSampleOptions.find((item) => item.url === rawSampleAudioUrl)?.value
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
                    {hasSampleAudio ? (
                        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
                            <Volume2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-300" />
                            {sampleAudio.url ? (
                                <audio
                                    ref={sampleAudioRef}
                                    key={sampleAudio.url}
                                    controls
                                    src={sampleAudio.url}
                                    className="h-8 min-w-0 flex-1"
                                    preload="metadata"
                                    onPlay={() => {
                                        stopAudioVoicePreview();
                                        setPlayingVoiceId(null);
                                    }}
                                    onError={sampleAudio.handleMediaError}
                                />
                            ) : sampleAudio.failed ? (
                                <div className="flex min-w-0 flex-1 items-center justify-between gap-2 text-xs text-[var(--user-ink-muted)]">
                                    <span>音频样本加载失败</span>
                                    <Button size="small" type="link" onClick={sampleAudio.retry}>
                                        重试
                                    </Button>
                                </div>
                            ) : (
                                <span className="min-w-0 flex-1 text-xs text-[var(--user-ink-muted)]">正在加载音频样本...</span>
                            )}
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
