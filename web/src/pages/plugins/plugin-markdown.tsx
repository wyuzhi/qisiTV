import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type PluginMarkdownProps = {
    source: string;
    className?: string;
    relativeDocBaseUrl?: string;
    onNavigateRelativeDoc?: (href: string) => boolean;
};

const EXTERNAL_LINK_RE = /^(https?:|mailto:)/i;

export function PluginMarkdown({
    source,
    className = "",
    relativeDocBaseUrl,
    onNavigateRelativeDoc,
}: PluginMarkdownProps) {
    return (
        <div className={`plugin-markdown ${className}`.trim()}>
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    a: ({ children, href }) => {
                        if (!href || href.startsWith("#")) {
                            return <a href={href}>{children}</a>;
                        }
                        if (EXTERNAL_LINK_RE.test(href)) {
                            return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
                        }
                        const resolvedHref = relativeDocBaseUrl
                            ? new URL(href, relativeDocBaseUrl).toString()
                            : href;
                        return (
                            <a
                                href={resolvedHref}
                                target={EXTERNAL_LINK_RE.test(resolvedHref) ? "_blank" : undefined}
                                rel={EXTERNAL_LINK_RE.test(resolvedHref) ? "noreferrer" : undefined}
                                onClick={(event) => {
                                    if (onNavigateRelativeDoc?.(href)) {
                                        event.preventDefault();
                                    }
                                }}
                            >
                                {children}
                            </a>
                        );
                    },
                    table: ({ children }) => (
                        <div className="plugin-markdown-table-wrap">
                            <table>{children}</table>
                        </div>
                    ),
                }}
            >
                {source}
            </ReactMarkdown>
        </div>
    );
}
