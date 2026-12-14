import { Button } from "antd";
import { Download, Eye, EyeOff, FileText, Play } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type Ref } from "react";
import { useResourceVideoPlayback } from "@/hooks/use-resource-video-playback";
import { queryGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { getResourceBlob, getResourceVideoPoster, resourceStorageKey } from "@/services/api/resources";
import { downloadOwnedOrBrowserMedia, isWailsNativeShell } from "@/services/desktop-media-save";
import type { AssistantTurnOutput } from "@/services/api/agent-assistant";
import { CanvasAssistantTurnMenu, type AssistantTurnMenuItems } from "./canvas-assistant-turn-menu";
import { useNearViewport } from "@/components/canvas/use-near-viewport";
import { canUseSameOriginResourceAsset, resourcePosterAssetUrl } from "@/services/media-asset-url";

const Player = lazy(() => import("@/components/video-player").then(module => ({ default: module.VideoPlayer })));

export function assistantOutputResource(task: GenerationTask | undefined): string | null {
    if (task?.status !== "succeeded" || !task.resultJson) return null;
    try {
        const result = JSON.parse(task.resultJson);
        return typeof result?.resourceId === "string" && result.resourceId.trim() ? result.resourceId.trim() : null;
    } catch { return null; }
}

const TEXT_PREVIEW_EXT_RE = /\.(md|markdown|txt|srt|vtt|ass|csv|tsv|json|yaml|yml|xml|html|svg|js|ts|py|sh|css)$/i;
const MAX_INLINE_PREVIEW_CHARS = 24_000;

function formatDeliverableBytes(bytes?: number): string {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isPreviewableDeliverable(fileName: string, mimeType?: string): boolean {
    const mime = (mimeType || "").toLowerCase();
    if (mime.startsWith("text/") || mime.includes("json") || mime.includes("xml") || mime.includes("yaml") || mime.includes("subrip") || mime.includes("javascript")) {
        return true;
    }
    return TEXT_PREVIEW_EXT_RE.test(fileName);
}

export function CanvasAssistantFileOutputs({ outputs, includeProjects = true }: { outputs: AssistantTurnOutput[]; includeProjects?: boolean }) {
    const projects = includeProjects ? outputs.filter(output => output.kind === "project") : [];
    const files = outputs.filter((output): output is Extract<AssistantTurnOutput, {kind:"file"}> => output.kind === "file");
    return (
        <>
            {projects.map(output => <AssistantProjectDownload key={output.resourceId} output={output} />)}
            {files.map(output => (
                <AssistantFileDeliverableCard
                    key={output.resourceId}
                    resourceId={output.resourceId}
                    fileName={output.fileName}
                    mimeType={output.mimeType}
                    bytes={output.bytes}
                />
            ))}
        </>
    );
}

export function AssistantFileDeliverableCard({
    resourceId,
    fileName,
    mimeType,
    bytes,
    title = "交付文件",
}: {
    resourceId?: string;
    fileName: string;
    mimeType?: string;
    bytes?: number;
    title?: string;
}) {
    const [feedback, setFeedback] = useState("");
    const [loading, setLoading] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewText, setPreviewText] = useState<string | null>(null);
    const canPreview = Boolean(resourceId && isPreviewableDeliverable(fileName, mimeType));
    const sizeLabel = formatDeliverableBytes(bytes);

    async function download() {
        if (!resourceId) return;
        let url = "";
        setLoading(true);
        setFeedback("");
        try {
            if (!isWailsNativeShell()) {
                const blob = await getResourceBlob(resourceStorageKey(resourceId));
                if (!blob) throw Error("missing deliverable");
                url = URL.createObjectURL(blob);
            }
            const result = await downloadOwnedOrBrowserMedia({ fileName, resourceId, browserUrl: url || undefined });
            if (result === "saved") setFeedback("文件已保存");
        } catch {
            setFeedback("文件下载未完成，请重试");
        } finally {
            setLoading(false);
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    async function togglePreview() {
        if (!resourceId) return;
        if (previewOpen) {
            setPreviewOpen(false);
            return;
        }
        setPreviewOpen(true);
        if (previewText !== null) return;
        setPreviewLoading(true);
        setFeedback("");
        try {
            const blob = await getResourceBlob(resourceStorageKey(resourceId));
            if (!blob) throw Error("missing deliverable");
            const raw = await blob.text();
            setPreviewText(raw.length > MAX_INLINE_PREVIEW_CHARS ? `${raw.slice(0, MAX_INLINE_PREVIEW_CHARS)}\n\n…（预览已截断，请下载查看完整内容）` : raw);
        } catch {
            setPreviewOpen(false);
            setFeedback("预览读取失败，请直接下载查看");
        } finally {
            setPreviewLoading(false);
        }
    }

    const dotIdx = fileName.lastIndexOf(".");
    const rawExt = dotIdx > 0 && dotIdx < fileName.length - 1 ? fileName.slice(dotIdx + 1) : "";
    const extLabel = /^[a-z0-9]{1,6}$/i.test(rawExt) ? rawExt.toUpperCase() : "";
    const metaParts = [extLabel, title, sizeLabel].filter(Boolean).join(" · ");

    return (
        <div className="canvas-assistant-card">
            <div className="canvas-assistant-deliverable-head">
                <span className="canvas-assistant-deliverable-badge" aria-hidden="true">
                    <FileText size={16} />
                </span>
                <div className="canvas-assistant-deliverable-info">
                    <span className="canvas-assistant-deliverable-name">{fileName}</span>
                    <span className="canvas-assistant-meta">{metaParts}</span>
                </div>
            </div>
            {resourceId ? (
                <div className="canvas-assistant-card-actions">
                    <Button size="small" icon={<Download size={13} />} loading={loading} onClick={() => void download()}>下载文件</Button>
                    {canPreview ? (
                        <Button size="small" icon={previewOpen ? <EyeOff size={13} /> : <Eye size={13} />} loading={previewLoading} onClick={() => void togglePreview()}>
                            {previewOpen ? "收起预览" : "预览内容"}
                        </Button>
                    ) : null}
                </div>
            ) : (
                <span className="canvas-assistant-meta">仅保留在本地脚本输出目录</span>
            )}
            {previewOpen && previewText !== null ? (
                <pre className="canvas-assistant-deliverable-preview">{previewText}</pre>
            ) : null}
            {feedback ? <span className="canvas-assistant-meta" role="status">{feedback}</span> : null}
        </div>
    );
}

export async function downloadAssistantProject(output: Extract<AssistantTurnOutput, { kind: "project" }>) {
    return downloadOwnedOrBrowserMedia({ fileName: output.fileName, resourceId: output.resourceId, showProgress: true });
}

function AssistantProjectDownload({ output }: { output: Extract<AssistantTurnOutput, { kind: "project" }> }) {
    const [feedback, setFeedback] = useState("");
    const [loading, setLoading] = useState(false);

    async function download() {
        setLoading(true);
        setFeedback("");
        try {
            const result = await downloadAssistantProject(output);
            if (result === "saved") setFeedback("工程已保存，可在 qisiTV 导入后继续编辑");
            if (result === "download-started") setFeedback("工程下载已开始，请在浏览器下载列表中查看");
        } catch {
            setFeedback("工程下载未完成，请重试");
        } finally {
            setLoading(false);
        }
    }

    return <div>
        <div className="canvas-assistant-project-output">
            <span>{output.fileName}</span>
            <Button type="text" size="small" icon={<Download size={14} />} loading={loading} onClick={() => void download()}>下载工程</Button>
        </div>
        {feedback ? <span role="status">{feedback}</span> : null}
    </div>;
}

export function CanvasAssistantVideoOutputs({ outputs, items = [], menuTriggerRef }: {
    outputs: AssistantTurnOutput[];
    items?: AssistantTurnMenuItems;
    menuTriggerRef?: Ref<HTMLButtonElement>;
}) {
    const videos = outputs.filter(output => output.kind === "video");
    return videos.length ? <AssistantVideoResults outputs={videos} items={items} menuTriggerRef={menuTriggerRef} /> : null;
}

function AssistantVideoResults({ outputs, items, menuTriggerRef }: {
    outputs: Extract<AssistantTurnOutput, { kind: "video" }>[];
    items: AssistantTurnMenuItems;
    menuTriggerRef?: Ref<HTMLButtonElement>;
}) {
    const signature = JSON.stringify(outputs.map(output => [output.taskId, output.kind, output.sourceRevision]));
    const identity = signature;
    const currentIdentity = useRef(identity);
    currentIdentity.current = identity;
    const [records, setRecords] = useState<{ identity: string; tasks: Record<string, GenerationTask>; unread: string[] }>({ identity: "", tasks: {}, unread: [] });
    const [activePlay, setActivePlay] = useState<{ identity: string; taskId: string } | null>(null);
    const [feedback, setFeedback] = useState<{ identity: string; text: string } | null>(null);
    const ownedURLs = useRef(new Set<string>());
    const requestSerial = useRef(0);
    const [retry, setRetry] = useState(0);
    const [expandedVersions, setExpandedVersions] = useState(false);
    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const targets = JSON.parse(signature) as [string, string, number?][];
        const read = async () => {
            const entries = await Promise.all(targets.map(async ([taskId]) => {
                try { return [taskId, await queryGenerationTask(taskId, { signal: controller.signal })] as const; }
                catch { return [taskId, null] as const; }
            }));
            if (cancelled) return;
            const tasks: Record<string, GenerationTask> = {}, unread: string[] = [];
            for (const [id, task] of entries) {
                if (task && task.id === id) tasks[id] = task;
                else unread.push(id);
            }
            setRecords(previous => ({ identity, tasks: { ...(previous.identity === identity ? previous.tasks : {}), ...tasks }, unread }));
            if (entries.some(([, task]) => task?.status === "queued" || task?.status === "running")) timer = setTimeout(() => void read(), 2000);
        };
        void read();
        return () => { cancelled = true; controller.abort(); if (timer) clearTimeout(timer); };
    }, [identity, signature, retry]);
    useEffect(() => {
        const urls = ownedURLs.current;
        return () => { requestSerial.current++; for (const url of urls) URL.revokeObjectURL(url); urls.clear(); };
    }, [identity]);
    const tasks = records.identity === identity ? records.tasks : {};
    const playingTaskId = activePlay?.identity === identity ? activePlay.taskId : "";
    const playingResourceId = playingTaskId ? assistantOutputResource(tasks[playingTaskId]) : null;
    const videoPlayback = useResourceVideoPlayback(playingResourceId ? resourceStorageKey(playingResourceId) : "", "", Boolean(playingResourceId));
    const last = outputs.at(-1);
    const lastReady = last && assistantOutputResource(tasks[last.taskId]);
    const lastTask = last ? tasks[last.taskId] : undefined;
    const lastUnread = Boolean(last && records.identity === identity && records.unread.includes(last.taskId));
    const previousNotice = lastUnread || !lastTask ? "这是之前已完成的版本；后一次合成结果尚未确认。"
        : lastTask.status === "queued" || lastTask.status === "running" ? "这是之前已完成的版本；后一次正在合成。"
        : lastTask.status === "failed" || lastTask.status === "cancelled" ? "这是之前已完成的版本；后一次合成未完成。"
        : lastTask.status === "succeeded" ? "这是之前已完成的版本；后一次成片暂不可用。" : "这是之前已完成的版本；后一次合成结果尚未确认。";
    function play(taskId: string) {
        if (!assistantOutputResource(tasks[taskId])) return;
        if (playingTaskId === taskId) {
            videoPlayback.retry();
            return;
        }
        setActivePlay({ identity, taskId });
    }
    async function download(taskId: string, title: string) {
        const resourceId = assistantOutputResource(tasks[taskId]);
        if (!resourceId) return;
        const serial = requestSerial.current;
        let url = "";
        try {
            if (!isWailsNativeShell()) {
                const blob = await getResourceBlob(resourceStorageKey(resourceId));
                if (serial !== requestSerial.current || currentIdentity.current !== identity) return;
                if (!blob) throw Error("missing media");
                url = URL.createObjectURL(blob);
                ownedURLs.current.add(url);
            }
            const result = await downloadOwnedOrBrowserMedia({ fileName: `${title}.mp4`, resourceId, browserUrl: url || undefined });
            if (result === "saved" && currentIdentity.current === identity) setFeedback({ identity, text: "成片已保存" });
        } catch {
            if (currentIdentity.current === identity) setFeedback({ identity, text: "下载没有完成，请再试一次" });
        } finally {
            // The browser starts reading the clicked link asynchronously.
            // Scope/unmount cleanup can revoke earlier; otherwise let it start first.
            if (url) { const savedURL = url; setTimeout(() => { URL.revokeObjectURL(savedURL); ownedURLs.current.delete(savedURL); }, 1000); }
        }
    }
    const entries = outputs.map((output, index) => ({
        output,
        title: `成片${index + 1}`,
        resourceId: assistantOutputResource(tasks[output.taskId]),
    }));
    const ready = entries.filter(entry => entry.resourceId);
    const primary = ready.at(-1);
    const earlier = ready.slice(0, -1);
    const visibleFilms = expandedVersions ? ready : ready.filter(entry => entry === primary || entry.output.taskId === playingTaskId);
    const menuItems: AssistantTurnMenuItems = earlier.length ? [...items, {
        key: "versions",
        label: expandedVersions ? "收起其他版本" : `查看其他版本（${earlier.length}）`,
        onClick: () => {
            if (expandedVersions && playingTaskId !== primary?.output.taskId) setActivePlay(null);
            setExpandedVersions(!expandedVersions);
        },
    }] : items;
    const lastStatus = lastUnread ? "暂时无法读取合成状态" : !lastTask ? "正在读取合成状态"
        : lastTask.status === "failed" || lastTask.status === "cancelled" ? "合成未完成"
        : lastTask.status === "succeeded" ? "成片暂不可用"
        : lastTask.status === "queued" || lastTask.status === "running" ? "正在合成" : "暂时无法确认合成状态";

    return <section className="canvas-assistant-outputs" aria-label="成片结果">
        {feedback?.identity === identity ? <span role="status">{feedback.text}</span> : null}
        {last && !lastReady ? <div className="canvas-assistant-film-heading">
            <span className="canvas-assistant-meta" role="status">{lastStatus}</span>
            <div className="canvas-assistant-film-actions">
                {lastUnread ? <Button size="small" onClick={() => setRetry(value => value + 1)}>重读状态</Button> : null}
                {!primary ? <CanvasAssistantTurnMenu items={menuItems} triggerRef={menuTriggerRef} /> : null}
            </div>
        </div> : null}
        {visibleFilms.map(({ output, title, resourceId }) => resourceId ? <div key={output.taskId} className="canvas-assistant-film">
            <div className="canvas-assistant-film-heading">
                <strong>{output.taskId === last?.taskId ? "最终成片" : title}</strong>
                <div className="canvas-assistant-film-actions">
                    <Button type="text" size="small" icon={<Download size={14} />} autoInsertSpace={false} onClick={() => void download(output.taskId, title)}>下载</Button>
                    {output.taskId === primary?.output.taskId ? <CanvasAssistantTurnMenu items={menuItems} triggerRef={menuTriggerRef} /> : null}
                </div>
            </div>
            <span className="sr-only" role="status">已就绪</span>
            {output.taskId !== last?.taskId ? <span className="canvas-assistant-meta">{lastReady ? "之前的版本" : previousNotice}</span> : null}
            <AssistantFilmPreview
                key={resourceId}
                resourceId={resourceId}
                title={title}
                playback={playingTaskId === output.taskId ? videoPlayback : undefined}
                onPlay={() => play(output.taskId)}
            />
        </div> : null)}
    </section>;
}

function AssistantFilmPreview({ resourceId, title, playback, onPlay }: {
    resourceId: string;
    title: string;
    playback?: ReturnType<typeof useResourceVideoPlayback>;
    onPlay: () => void;
}) {
    const previewRef = useRef<HTMLDivElement>(null);
    const nearViewport = useNearViewport(previewRef);
    const url = playback?.error ? "" : playback?.url;
    const cover = <button type="button" className="canvas-assistant-film-cover" aria-label="播放成片" aria-description={title}
        disabled={playback?.loading} onClick={onPlay}>
        {nearViewport ? <AssistantFilmPoster resourceId={resourceId} /> : null}
        <span className="canvas-assistant-film-play" aria-hidden="true"><Play size={20} fill="currentColor" /></span>
    </button>;
    return <>
        <div ref={previewRef} className="canvas-assistant-film-screen">
            {url && playback ? <Suspense fallback={cover}>
                <Player key={url} src={url} title={title} mimeType="video/mp4" autoPlay compactControls onError={() => { if (!playback.requestCompatible()) playback.fail(); }} />
            </Suspense> : cover}
        </div>
        {playback?.error ? <span className="canvas-assistant-meta" role="status">暂时无法播放，点击画面重试。</span> : playback?.loading ? <span className="canvas-assistant-meta" role="status">正在读取成片…</span> : null}
    </>;
}

function AssistantFilmPoster({ resourceId }: { resourceId: string }) {
    const directUrl = canUseSameOriginResourceAsset() ? resourcePosterAssetUrl(resourceId) : "";
    const [blobUrl, setBlobUrl] = useState("");
    useEffect(() => {
        if (directUrl) return;
        const controller = new AbortController();
        let ownedUrl = "";
        void getResourceVideoPoster(resourceId, { signal: controller.signal }).then(blob => {
            if (controller.signal.aborted || !blob?.type.startsWith("image/")) return;
            ownedUrl = URL.createObjectURL(blob);
            setBlobUrl(ownedUrl);
        }).catch(() => undefined);
        return () => {
            controller.abort();
            if (ownedUrl) URL.revokeObjectURL(ownedUrl);
        };
    }, [directUrl, resourceId]);
    const url = directUrl || blobUrl;
    return url ? <img src={url} alt="" className="canvas-assistant-film-poster" decoding="async"
        onError={event => { event.currentTarget.hidden = true; }} /> : null;
}
