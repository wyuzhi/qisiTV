import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { AiMessageCodeBlock } from "./ai-message-code-block";

type AIMessageMarkdownProps = {
    children: string;
    isStreaming?: boolean;
    className?: string;
};

function buildComponents(isStreaming: boolean): Components {
    return {
        h1: ({ node: _node, children, ...props }) => <h2 {...props} className="ai-message-markdown-heading ai-message-markdown-heading-1">{children}</h2>,
        h2: ({ node: _node, children, ...props }) => <h3 {...props} className="ai-message-markdown-heading ai-message-markdown-heading-2">{children}</h3>,
        h3: ({ node: _node, children, ...props }) => <h4 {...props} className="ai-message-markdown-heading ai-message-markdown-heading-3">{children}</h4>,
        h4: ({ node: _node, children, ...props }) => <h5 {...props} className="ai-message-markdown-heading ai-message-markdown-heading-4">{children}</h5>,
        p: ({ node: _node, children, ...props }) => <p {...props} className="ai-message-markdown-paragraph">{children}</p>,
        ul: ({ node: _node, children, ...props }) => <ul {...props} className="ai-message-markdown-list ai-message-markdown-list-unordered">{children}</ul>,
        ol: ({ node: _node, children, ...props }) => <ol {...props} className="ai-message-markdown-list ai-message-markdown-list-ordered">{children}</ol>,
        li: ({ node: _node, children, ...props }) => <li {...props} className="ai-message-markdown-list-item">{children}</li>,
        blockquote: ({ node: _node, children, ...props }) => <blockquote {...props} className="ai-message-markdown-blockquote">{children}</blockquote>,
        pre: ({ node: _node, children, ...props }) => <AiMessageCodeBlock isStreaming={isStreaming} {...props}>{children}</AiMessageCodeBlock>,
        code: ({ node: _node, children, className, ...props }) => <code {...props} className={`ai-message-markdown-code ${className || ""}`.trim()}>{children}</code>,
        a: ({ node: _node, children, ...props }) => <a {...props} className="ai-message-markdown-link" target="_blank" rel="noreferrer">{children}</a>,
        hr: ({ node: _node, ...props }) => <hr {...props} className="ai-message-markdown-rule" />,
        table: ({ node: _node, children, ...props }) => <div className="ai-message-markdown-table-wrap"><table {...props} className="ai-message-markdown-table">{children}</table></div>,
        th: ({ node: _node, children, ...props }) => <th {...props} className="ai-message-markdown-table-cell ai-message-markdown-table-header">{children}</th>,
        td: ({ node: _node, children, ...props }) => <td {...props} className="ai-message-markdown-table-cell">{children}</td>,
        input: ({ node: _node, ...props }) => <input {...props} className="ai-message-markdown-task" disabled />,
    };
}

const staticComponents = buildComponents(false);
const streamingComponents = buildComponents(true);
const remarkPlugins = [remarkGfm];

export const AIMessageMarkdown = memo(function AIMessageMarkdown({ children, isStreaming = false, className = "" }: AIMessageMarkdownProps) {
    if (!children.trim()) return null;
    return (
        <div dir="auto" className={`ai-message-markdown ${isStreaming ? "ai-message-markdown-streaming" : ""} ${className}`.trim()}>
            <ReactMarkdown
                remarkPlugins={remarkPlugins}
                skipHtml
                components={isStreaming ? streamingComponents : staticComponents}
            >
                {children}
            </ReactMarkdown>
        </div>
    );
});
