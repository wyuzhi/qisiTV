import { useState } from "react";

import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import type { RegisteredPlugin } from "@/lib/plugins/plugin-types";
import type { PluginManagement } from "@/services/api/plugins";

import pluginDevelopmentPage from "../../../../docs/content/docs/plugins/plugin-development.mdx?raw";
import pluginReferencePage from "../../../../docs/content/docs/plugins/plugin-reference.mdx?raw";
import { getPluginDocumentation, PLUGIN_PERMISSION_LABELS, PLUGIN_ORIGIN_LABELS, pluginOrigin } from "./plugin-documentation";
import { PluginMarkdown } from "./plugin-markdown";
import "./plugins.css";

const stripFrontmatter = (source: string) => source.replace(/^---[\s\S]*?---\s*/, "");
const pluginDevelopmentGuideMarkdown = stripFrontmatter(pluginDevelopmentPage);
const pluginReferenceGuideMarkdown = stripFrontmatter(pluginReferencePage);

const PLUGIN_DOCS_GITHUB_BASE = "https://github.com/glanderness/BeefTV/blob/main/docs/content/docs/plugins/";

type PluginDevelopmentGuideModalProps = {
    open: boolean;
    onClose: () => void;
};

export function PluginDevelopmentGuideModal({ open, onClose }: PluginDevelopmentGuideModalProps) {
    const [tab, setTab] = useState<"guide" | "reference">("guide");
    const handleNavigateRelativeDoc = (href: string) => {
        const cleanPath = href.split("#")[0];
        if (cleanPath === "./plugin-reference.mdx" || cleanPath === "plugin-reference.mdx") {
            setTab("reference");
            return true;
        }
        if (cleanPath === "./plugin-development.mdx" || cleanPath === "plugin-development.mdx") {
            setTab("guide");
            return true;
        }
        return false;
    };

    return (
        <AppModal
            flush
            scrollBody
            className="plugin-details-modal"
            wrapClassName="plugin-details-wrap"
            width="min(860px, calc(100vw - 32px))"
            title="插件开发指南"
            open={open}
            centered
            footer={null}
            destroyOnHidden
            onCancel={onClose}
        >
            <article className="plugin-details-content" tabIndex={0} aria-label="插件开发文档">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <SegmentedControl
                        size="sm"
                        value={tab}
                        onChange={(value) => setTab(value as "guide" | "reference")}
                        options={[
                            { value: "guide", label: "五分钟上手" },
                            { value: "reference", label: "接口与挂点参考" },
                        ]}
                    />
                    <span className="text-xs text-[var(--user-ink-muted)]">
                        命令行脚手架：<code>beeftv plugin init &lt;name&gt;</code>
                    </span>
                </div>
                <PluginMarkdown
                    className="plugin-details-document"
                    relativeDocBaseUrl={PLUGIN_DOCS_GITHUB_BASE}
                    onNavigateRelativeDoc={handleNavigateRelativeDoc}
                    source={tab === "guide" ? pluginDevelopmentGuideMarkdown : pluginReferenceGuideMarkdown}
                />
            </article>
        </AppModal>
    );
}

type PluginDetailsModalProps = {
    plugin?: RegisteredPlugin;
    management?: PluginManagement;
    restoreFocus: boolean;
    onClose: () => void;
};

export function PluginDetailsModal({ plugin, management, restoreFocus, onClose }: PluginDetailsModalProps) {
    const contributions = plugin?.manifest.contributes;
    const capabilities = [
        contributions?.providers?.length ? "模型渠道" : "",
        contributions?.canvasNodes?.length ? "画布节点" : "",
        contributions?.workflows?.length ? "工作流" : "",
    ].filter(Boolean);
    return (
        <AppModal
            flush
            scrollBody
            className="plugin-details-modal"
            wrapClassName="plugin-details-wrap"
            width="min(760px, calc(100vw - 32px))"
            title={plugin?.manifest.name}
            open={Boolean(plugin)}
            centered
            footer={null}
            destroyOnHidden
            focusTriggerAfterClose={restoreFocus}
            onCancel={onClose}
        >
            {plugin ? (
                <article className="plugin-details-content" tabIndex={0} aria-label="插件详情内容">
                    <div className="plugin-details-overview">
                        <dl className="plugin-details-metadata">
                            <div><dt>版本</dt><dd>{plugin.manifest.version}</dd></div>
                            {plugin.manifest.author ? <div><dt>作者</dt><dd>{plugin.manifest.author}</dd></div> : null}
                            <div><dt>来源</dt><dd>{PLUGIN_ORIGIN_LABELS[pluginOrigin(plugin)]}</dd></div>
                        </dl>
                        {plugin.manifest.description ? <p>{plugin.manifest.description}</p> : null}
                    </div>
                    <div className="plugin-details-sections">
                    <details>
                        <summary>使用说明</summary>
                        <PluginMarkdown className="plugin-details-document" source={getPluginDocumentation(plugin.manifest)} />
                    </details>
                    <details>
                        <summary>权限与能力</summary>
                        <ul className="plugin-details-permissions">
                            {plugin.manifest.permissions.length ? plugin.manifest.permissions.map(permission => (
                                <li key={permission}>{PLUGIN_PERMISSION_LABELS[permission] || permission}</li>
                            )) : <li>未声明额外权限</li>}
                        </ul>
                    </details>
                    <details>
                        <summary>插件与高级信息</summary>
                        <dl>
                            <div><dt>插件 ID</dt><dd>{plugin.manifest.id}</dd></div>
                            <div><dt>功能类型</dt><dd>{capabilities.join("、") || "应用扩展"}</dd></div>
                            {management ? <div><dt>启停范围</dt><dd>{management.activationScope === "user" ? "当前用户" : "整个工作区"}</dd></div> : null}
                            <div><dt>信任依据</dt><dd>{plugin.manifest.trusted
                                ? "运行时授予内置信任，依据随应用发布的来源配置。"
                                : "由用户自行确认安装来源与所需权限。"}</dd></div>
                        </dl>
                    </details>
                    </div>
                </article>
            ) : null}
        </AppModal>
    );
}
