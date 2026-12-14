const MAX_CANVAS_TITLE_LEN = 28;

const BOOK_TITLE_RE = /《\s*([^》\r\n]{1,28}?)\s*》/;
const NAMED_QUOTE_TITLE_RE = /(?:标题|片名|剧名|项目名?|名称|叫|名为)[:：]?\s*[「“"『]\s*([^」”"』\r\n]{1,24}?)\s*[」”"』]/;
const WORKFLOW_LEAD_RE = /^(?:请|麻烦)?(?:帮我|给我|帮忙)?(?:使用|用|按|走|启动)[^，。！？；：\r\n]{2,24}(?:工作流|流程|技能)[:：]\s*/;
const CONVERSATIONAL_PREFIX_RE = /^(?:请|麻烦)?(?:帮我|给我|帮忙|我想|我要|一起)?(?:新建|创建|制作|生成|做|写|拍|搭|构思)(?:一个|一部|一支|一段|一套|个)?\s*/;
const FORMAT_LEAD_RE = /^(?:(?:9:16|16:9|4:3|3:4|1:1|21:9|竖屏|横屏)\s*)+/;
const LEADING_PUNCT_RE = /^[\s，。！？；：、\-—]+/;
const LEADING_SINGLE_MENTION_RE = /^@[^\s，。！？；：\r\n]+/;

function stripLeadingMentionsAndPunctuation(input: string, mentionLabels: ReadonlyArray<string>): string {
    const sortedLabels = [...new Set(mentionLabels.map((label) => label.trim()).filter(Boolean))]
        .sort((a, b) => b.length - a.length);
    let current = input.replace(LEADING_PUNCT_RE, "");
    while (current.startsWith("@")) {
        let matchedExact = false;
        for (const label of sortedLabels) {
            const prefix = `@${label}`;
            if (!current.startsWith(prefix)) continue;
            const nextChar = current[prefix.length];
            if (nextChar === undefined || /[\s，。！？；：、\-—@]/.test(nextChar)) {
                current = current.slice(prefix.length).replace(LEADING_PUNCT_RE, "");
                matchedExact = true;
                break;
            }
        }
        if (matchedExact) continue;
        const token = current.match(LEADING_SINGLE_MENTION_RE);
        if (!token) break;
        current = current.slice(token[0].length).replace(LEADING_PUNCT_RE, "");
    }
    return current.trim();
}

function stripStarterPromptPrefix(
    trimmed: string,
    starterPrompts: ReadonlyArray<string>,
    mentionLabels: ReadonlyArray<string>,
): { matched: boolean; rest: string } {
    const sorted = [...starterPrompts]
        .map((item) => item.trim())
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    for (const prompt of sorted) {
        if (trimmed === prompt) {
            return { matched: true, rest: "" };
        }
        if (trimmed.startsWith(prompt)) {
            return {
                matched: true,
                rest: stripLeadingMentionsAndPunctuation(trimmed.slice(prompt.length), mentionLabels),
            };
        }
    }
    return { matched: false, rest: trimmed };
}

export function deriveCanvasTitle(
    text: string,
    starterTitle?: string,
    starterPrompts: ReadonlyArray<string> = [],
    mentionLabels: ReadonlyArray<string> = [],
): string {
    const trimmed = text.trim();
    const strippedStarter = stripStarterPromptPrefix(trimmed, starterPrompts, mentionLabels);
    let effective = strippedStarter.rest;
    if (strippedStarter.matched && !effective) {
        if (starterTitle) return starterTitle;
        effective = trimmed;
    }
    const firstLine = effective
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, "").trim())
        .find(Boolean);
    if (!firstLine) return starterTitle || "新创作";

    const bookMatch = effective.match(BOOK_TITLE_RE);
    if (bookMatch?.[1]) return bookMatch[1].trim();

    const namedQuoteMatch = effective.match(NAMED_QUOTE_TITLE_RE);
    if (namedQuoteMatch?.[1]) return namedQuoteMatch[1].trim();

    let candidate = firstLine
        .replace(WORKFLOW_LEAD_RE, "")
        .replace(CONVERSATIONAL_PREFIX_RE, "")
        .replace(FORMAT_LEAD_RE, "")
        .trim();
    if (!candidate) candidate = firstLine;
    if (candidate.length > 14) {
        const firstClause = candidate.split(/[，。！？；：]/)[0]?.trim();
        if (firstClause && firstClause.length >= 4 && firstClause.length <= MAX_CANVAS_TITLE_LEN) {
            return firstClause;
        }
    }
    if (candidate.length > MAX_CANVAS_TITLE_LEN) {
        return `${candidate.slice(0, MAX_CANVAS_TITLE_LEN)}…`;
    }
    return candidate;
}
