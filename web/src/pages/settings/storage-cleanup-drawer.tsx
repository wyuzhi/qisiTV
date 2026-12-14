import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Skeleton } from "antd";
import { RefreshCw, Trash2 } from "lucide-react";
import { DetailDrawer } from "@/components/ui/product/app-drawer";
import {
    describeStorageCleanupError,
    formatStorageBytes,
    getStorageCleanupPreview,
    isStorageCleanupAbortError,
    runStorageCleanup,
    selectDefaultCleanupCategories,
    storageCleanupConflictMessage,
    type StorageCleanupCategoryKey,
    type StorageCleanupPreview,
    type StorageCleanupResult,
} from "@/services/api/storage-cleanup";

type StorageCleanupDrawerProps = {
    open: boolean;
    onClose: () => void;
    onPreviewLoaded?: (preview: StorageCleanupPreview) => void;
    onCleaned?: (result: StorageCleanupResult) => void;
};

export function StorageCleanupDrawer({
    open,
    onClose,
    onPreviewLoaded,
    onCleaned,
}: StorageCleanupDrawerProps) {
    const { message } = App.useApp();
    const [preview, setPreview] = useState<StorageCleanupPreview | null>(null);
    const [selectedKeys, setSelectedKeys] = useState<StorageCleanupCategoryKey[]>([]);
    const [scanning, setScanning] = useState(false);
    const [cleaning, setCleaning] = useState(false);
    const [error, setError] = useState("");
    const [lastResult, setLastResult] = useState<StorageCleanupResult | null>(null);
    const scanAbortRef = useRef<AbortController | null>(null);
    const cleaningRef = useRef(false);

    const runScan = useCallback(async (options?: { preserveResult?: boolean }) => {
        scanAbortRef.current?.abort();
        const controller = new AbortController();
        scanAbortRef.current = controller;
        setScanning(true);
        setError("");
        if (!options?.preserveResult) {
            setLastResult(null);
        }
        try {
            const next = await getStorageCleanupPreview({ signal: controller.signal });
            if (controller.signal.aborted) return;
            setPreview(next);
            setSelectedKeys(selectDefaultCleanupCategories(next));
            onPreviewLoaded?.(next);
        } catch (err) {
            if (controller.signal.aborted || isStorageCleanupAbortError(err)) return;
            setError(describeStorageCleanupError(err, "无法扫描本地存储空间，请重试。"));
        } finally {
            if (scanAbortRef.current === controller) {
                setScanning(false);
            }
        }
    }, [onPreviewLoaded]);

    useEffect(() => {
        if (!open) {
            scanAbortRef.current?.abort();
            return;
        }
        void runScan();
        return () => {
            scanAbortRef.current?.abort();
        };
    }, [open, runScan]);

    const selectedSummary = useMemo(() => {
        if (!preview) return { bytes: 0, files: 0, count: 0 };
        const selectedSet = new Set(selectedKeys);
        let bytes = 0;
        let files = 0;
        let count = 0;
        for (const item of preview.categories) {
            if (!selectedSet.has(item.key)) continue;
            bytes += item.bytes;
            files += item.fileCount;
            if (item.fileCount > 0 || item.bytes > 0) count += 1;
        }
        return { bytes, files, count };
    }, [preview, selectedKeys]);

    const toggleCategory = (key: StorageCleanupCategoryKey, checked: boolean) => {
        setSelectedKeys((prev) => {
            if (checked) {
                return prev.includes(key) ? prev : [...prev, key];
            }
            return prev.filter((item) => item !== key);
        });
    };

    const handleCleanup = async () => {
        if (cleaningRef.current || scanning || !preview || preview.activeTransferBlocked || selectedKeys.length === 0) {
            return;
        }
        cleaningRef.current = true;
        setCleaning(true);
        setError("");
        try {
            const result = await runStorageCleanup(selectedKeys);
            setLastResult(result);
            setPreview(result.remaining);
            const nonEmptyKeys = new Set(
                result.remaining.categories
                    .filter((item) => item.fileCount > 0 || item.bytes > 0)
                    .map((item) => item.key),
            );
            setSelectedKeys((prev) => prev.filter((key) => nonEmptyKeys.has(key)));
            onCleaned?.(result);
            if (result.removedFiles > 0 || result.freedBytes > 0) {
                message.success(`已清理 ${result.removedFiles} 项，释放 ${formatStorageBytes(result.freedBytes)}`);
            } else {
                message.info("当前所选分类没有可清理的文件");
            }
        } catch (err) {
            const msg = describeStorageCleanupError(err, "存储清理失败，请重试。");
            setError(msg);
            message.error(msg);
        } finally {
            cleaningRef.current = false;
            setCleaning(false);
        }
    };

    const blockedMessage = preview?.activeTransferBlocked
        ? storageCleanupConflictMessage(preview.blockReason)
        : "";
    const canClean = Boolean(
        preview &&
        !scanning &&
        !cleaning &&
        !preview.activeTransferBlocked &&
        selectedKeys.length > 0 &&
        (selectedSummary.bytes > 0 || selectedSummary.files > 0),
    );
    const primaryLabel = cleaning
        ? "正在清理…"
        : selectedSummary.bytes > 0 || selectedSummary.files > 0
            ? `确认清理（预计释放 ${formatStorageBytes(selectedSummary.bytes)}）`
            : "暂无可清理项";

    return (
        <DetailDrawer
            rootClassName="storage-drawer storage-cleanup-drawer"
            icon={<Trash2 size={20} />}
            title="清理存储空间"
            open={open}
            busy={cleaning}
            onClose={onClose}
            footer={
                <div className="storage-cleanup-footer">
                    <Button disabled={cleaning} onClick={onClose}>
                        关闭
                    </Button>
                    <Button
                        type="primary"
                        loading={cleaning}
                        disabled={!canClean}
                        onClick={() => void handleCleanup()}
                    >
                        {primaryLabel}
                    </Button>
                </div>
            }
        >
            <div className="storage-detail-sections">
                <section className="storage-detail-card storage-cleanup-summary" aria-label="存储概览">
                    <div className="storage-detail-heading">
                        <h3>可释放空间</h3>
                        <Button
                            size="small"
                            type="text"
                            icon={<RefreshCw size={14} />}
                            loading={scanning}
                            disabled={cleaning}
                            onClick={() => void runScan({ preserveResult: false })}
                        >
                            重新扫描
                        </Button>
                    </div>
                    {scanning && !preview ? (
                        <Skeleton active paragraph={{ rows: 2 }} title={false} />
                    ) : (
                        <>
                            <p className="storage-cleanup-total" data-testid="storage-cleanup-reclaimable">
                                {preview ? formatStorageBytes(preview.reclaimableBytes) : "—"}
                            </p>
                            {preview && (
                                <p className="storage-detail-note storage-cleanup-stats">
                                    工作区已用 {formatStorageBytes(preview.totalWorkspaceBytes)} · 磁盘可用 {formatStorageBytes(preview.diskFreeBytes)}
                                </p>
                            )}
                        </>
                    )}
                </section>

                {blockedMessage && (
                    <div role="alert" className="storage-cleanup-notice storage-cleanup-notice-warning">
                        {blockedMessage}
                    </div>
                )}

                {lastResult && (
                    <div role="status" className="storage-cleanup-notice storage-cleanup-notice-success" data-testid="storage-cleanup-result">
                        本次已释放 {formatStorageBytes(lastResult.freedBytes)}（清理 {lastResult.removedFiles} 项
                        {lastResult.skippedFiles > 0 ? `，自动跳过 ${lastResult.skippedFiles} 项受保护或使用中文件` : ""}）。
                    </div>
                )}

                {error && (
                    <div role="alert" className="storage-cleanup-notice storage-cleanup-notice-error">
                        {error}
                    </div>
                )}

                <section className="storage-detail-section" aria-labelledby="storage-cleanup-categories-title">
                    <h3 id="storage-cleanup-categories-title">按分类选择清理项</h3>
                    {scanning && !preview ? (
                        <div className="storage-cleanup-list">
                            <Skeleton active paragraph={{ rows: 4 }} title={false} />
                        </div>
                    ) : (
                        <div className="storage-cleanup-list">
                            {(preview?.categories || []).map((category) => {
                                const empty = category.fileCount === 0 && category.bytes === 0;
                                const checked = !empty && selectedKeys.includes(category.key);
                                return (
                                    <label
                                        key={category.key}
                                        className={`storage-cleanup-item${empty ? " is-empty" : ""}`}
                                        data-category-key={category.key}
                                    >
                                        <Checkbox
                                            checked={checked}
                                            disabled={scanning || cleaning || empty || Boolean(preview?.activeTransferBlocked)}
                                            onChange={(event) => toggleCategory(category.key, event.target.checked)}
                                        />
                                        <span className="storage-cleanup-item-body">
                                            <span className="storage-cleanup-item-head">
                                                <span className="storage-cleanup-item-title">{category.label}</span>
                                                <span className="storage-cleanup-item-size">
                                                    {category.fileCount} 项 · {formatStorageBytes(category.bytes)}
                                                </span>
                                            </span>
                                            <span className="storage-cleanup-item-desc">{category.description}</span>
                                        </span>
                                    </label>
                                );
                            })}
                        </div>
                    )}
                    <p className="storage-detail-note">
                        仅清理未被任何项目、画布、素材库、创作对话或历史版本引用的文件及可重建缓存；最近 {preview?.protectionWindowMinutes ?? 15} 分钟内新建或处理中的文件会自动保护，闲置文件满 {preview?.autoGcWindowHours ?? 24} 小时后也会自动回收。
                    </p>
                </section>
            </div>
        </DetailDrawer>
    );
}
