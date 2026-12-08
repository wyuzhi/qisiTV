import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import type { HighlighterCore, LanguageRegistration } from "shiki/core";

type AiMessageCodeBlockProps = {
    children?: ReactNode;
    className?: string;
    isStreaming?: boolean;
};

type LanguageLoader = () => Promise<{ default: LanguageRegistration[] }>;

const SHIKI_LANGUAGE_LOADERS = {
    json: () => import("shiki/langs/json.mjs"),
    yaml: () => import("shiki/langs/yaml.mjs"),
    shellscript: () => import("shiki/langs/shellscript.mjs"),
    javascript: () => import("shiki/langs/javascript.mjs"),
    typescript: () => import("shiki/langs/typescript.mjs"),
    tsx: () => import("shiki/langs/tsx.mjs"),
    jsx: () => import("shiki/langs/jsx.mjs"),
    python: () => import("shiki/langs/python.mjs"),
    go: () => import("shiki/langs/go.mjs"),
    rust: () => import("shiki/langs/rust.mjs"),
    sql: () => import("shiki/langs/sql.mjs"),
    html: () => import("shiki/langs/html.mjs"),
    css: () => import("shiki/langs/css.mjs"),
    markdown: () => import("shiki/langs/markdown.mjs"),
    diff: () => import("shiki/langs/diff.mjs"),
    toml: () => import("shiki/langs/toml.mjs"),
    docker: () => import("shiki/langs/docker.mjs"),
    xml: () => import("shiki/langs/xml.mjs"),
} as const satisfies Record<string, LanguageLoader>;

type SupportedShikiLanguage = keyof typeof SHIKI_LANGUAGE_LOADERS;

/** 用户常见语言写法 → shiki 语言名；未收录语言回退纯文本（无高亮但外壳不变）。 */
const LANGUAGE_ALIASES: Record<string, SupportedShikiLanguage> = {
    bash: "shellscript",
    sh: "shellscript",
    shell: "shellscript",
    zsh: "shellscript",
    shellscript: "shellscript",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    javascript: "javascript",
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    typescript: "typescript",
    tsx: "tsx",
    jsx: "jsx",
    py: "python",
    python: "python",
    yml: "yaml",
    yaml: "yaml",
    json: "json",
    go: "go",
    rs: "rust",
    rust: "rust",
    sql: "sql",
    html: "html",
    css: "css",
    md: "markdown",
    mdx: "markdown",
    markdown: "markdown",
    diff: "diff",
    toml: "toml",
    dockerfile: "docker",
    docker: "docker",
    xml: "xml",
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguagePromises = new Map<SupportedShikiLanguage, Promise<void>>();

export function resolveSupportedCodeLanguage(language: string): SupportedShikiLanguage | null {
    const normalized = language.trim().toLowerCase();
    return Object.hasOwn(LANGUAGE_ALIASES, normalized) ? LANGUAGE_ALIASES[normalized] : null;
}

export async function highlightCodeBlock(code: string, language: string): Promise<string | null> {
    const resolvedLang = resolveSupportedCodeLanguage(language);
    if (!code.trim() || !resolvedLang) return null;
    const highlighter = await loadHighlighter();
    await ensureLanguageLoaded(highlighter, resolvedLang);
    return highlighter.codeToHtml(code.trimEnd(), {
        lang: resolvedLang,
        themes: { light: "github-light", dark: "github-dark" },
        defaultColor: false,
        cssVariablePrefix: "--shiki-",
    });
}

function loadHighlighter(): Promise<HighlighterCore> {
    if (!highlighterPromise) {
        highlighterPromise = Promise.all([
            import("shiki/core"),
            import("shiki/engine/javascript"),
            import("shiki/themes/github-light.mjs"),
            import("shiki/themes/github-dark.mjs"),
        ])
            .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, githubLight, githubDark]) =>
                createHighlighterCore({
                    themes: [githubLight.default, githubDark.default],
                    langs: [],
                    engine: createJavaScriptRegexEngine({ target: "ES2018", forgiving: true }),
                }),
            )
            .catch((error) => {
                highlighterPromise = null;
                throw error;
            });
    }
    return highlighterPromise;
}

async function ensureLanguageLoaded(highlighter: HighlighterCore, lang: SupportedShikiLanguage): Promise<void> {
    const existing = loadedLanguagePromises.get(lang);
    if (existing) {
        await existing;
        return;
    }
    const loading = SHIKI_LANGUAGE_LOADERS[lang]()
        .then((mod) => highlighter.loadLanguage(mod.default))
        .catch((error) => {
            loadedLanguagePromises.delete(lang);
            throw error;
        });
    loadedLanguagePromises.set(lang, loading);
    await loading;
}

function collectText(node: ReactNode): string {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join("");
    if (typeof node === "object" && "props" in node) {
        return collectText((node.props as { children?: ReactNode }).children);
    }
    return "";
}

function detectLanguage(children: ReactNode, ownClassName?: string): string {
    const pattern = /language-([^\s]+)/;
    const own = typeof ownClassName === "string" ? ownClassName.match(pattern) : null;
    if (own) return own[1];
    const first = Array.isArray(children) ? children[0] : children;
    if (first && typeof first === "object" && "props" in first) {
        const className = (first.props as { className?: unknown }).className;
        const match = typeof className === "string" ? className.match(pattern) : null;
        if (match) return match[1];
    }
    return "";
}

/**
 * 自研代码块：语言标签 + 复制按钮 + 统一圆角/边框/底色；
 * 消息结束后用 shiki/core 按需加载目标语言上色（github-light/dark 双主题 CSS 变量，
 * 由 .dark 类切换），流式期间及未收录语言保持纯文本避免闪烁与全量语法包膨胀。
 */
export function AiMessageCodeBlock({ children, className, isStreaming = false, ...props }: AiMessageCodeBlockProps) {
    const [copied, setCopied] = useState(false);
    const [highlightHtml, setHighlightHtml] = useState<string | null>(null);
    const timerRef = useRef<number | undefined>(undefined);
    const codeText = collectText(children);
    const language = detectLanguage(children, className).toLowerCase();

    useEffect(() => {
        setHighlightHtml(null);
        if (isStreaming || !codeText.trim() || !resolveSupportedCodeLanguage(language)) {
            return;
        }
        let cancelled = false;
        const timer = window.setTimeout(() => {
            void highlightCodeBlock(codeText, language)
                .then((html) => {
                    if (!cancelled) setHighlightHtml(html);
                })
                .catch(() => {
                    if (!cancelled) setHighlightHtml(null);
                });
        }, 120);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [codeText, language, isStreaming]);

    const handleCopy = () => {
        const payload = codeText.trimEnd();
        void navigator.clipboard?.writeText(payload).catch(() => {});
        setCopied(true);
        window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    };

    return (
        <div className="ai-message-codeblock">
            <div className="ai-message-codeblock-header">
                <span className="ai-message-codeblock-lang">{language || "code"}</span>
                <button type="button" className="ai-message-codeblock-copy" aria-label={copied ? "已复制" : "复制代码"} onClick={handleCopy}>
                    {copied ? <Check /> : <Copy />}
                    <span>{copied ? "已复制" : "复制"}</span>
                </button>
            </div>
            {highlightHtml ? (
                <div className="ai-message-codeblock-pre" dangerouslySetInnerHTML={{ __html: highlightHtml }} />
            ) : (
                <pre {...props} className="ai-message-codeblock-pre">
                    {children}
                </pre>
            )}
        </div>
    );
}
