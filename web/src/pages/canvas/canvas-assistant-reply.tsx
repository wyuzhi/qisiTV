import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { assistantVisibleReply } from "./canvas-assistant-copy";

const markdownComponents: Components = {
    table: ({ children }) => (
        <div className="canvas-assistant-table-scroll" role="region" aria-label="回复表格" tabIndex={0}>
            <table>{children}</table>
        </div>
    ),
};

/** 助手回复用 Markdown 渲染，只走 react-markdown 的安全默认值，不放开原始 HTML。 */
export const CanvasAssistantReply = memo(function CanvasAssistantReply({ text }: { text: string }) {
    const visible = assistantVisibleReply(text);
    if (!visible) return null;
    return (
        <div className="canvas-assistant-reply">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{visible}</ReactMarkdown>
        </div>
    );
});
