const MAX_CANVAS_TITLE_LEN = 28;

const BOOK_TITLE_RE = /《\s*([^》\r\n]{1,28}?)\s*》/;
const NAMED_QUOTE_TITLE_RE = /(?:标题|片名|剧名|项目名?|名称|叫|名为)[:：]?\s*[「“"『]\s*([^」”"』\r\n]{1,24}?)\s*[」”"』]/;
const CONVERSATIONAL_PREFIX_RE = /^(?:请|麻烦)?(?:帮我|给我|帮忙|我想|我要|一起)?(?:新建|创建|制作|生成|做|写|拍|搭|构思)(?:一个|一部|一支|一段|一套|个)?\s*/;
const FORMAT_LEAD_RE = /^(?:(?:9:16|16:9|4:3|3:4|1:1|21:9|竖屏|横屏)\s*)+/;

export function deriveCanvasTitle(
    text: string,
    starterTitle?: string,
    starterPrompts: ReadonlyArray<string> = [],
): string {
    const trimmed = text.trim();
    const firstLine = text
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, "").trim())
        .find(Boolean);
    if (starterTitle && (!firstLine || starterPrompts.includes(trimmed))) {
        return starterTitle;
    }
    if (!firstLine) return starterTitle || "新创作";

    const bookMatch = trimmed.match(BOOK_TITLE_RE);
    if (bookMatch?.[1]) return bookMatch[1].trim();

    const namedQuoteMatch = trimmed.match(NAMED_QUOTE_TITLE_RE);
    if (namedQuoteMatch?.[1]) return namedQuoteMatch[1].trim();

    let candidate = firstLine.replace(CONVERSATIONAL_PREFIX_RE, "").replace(FORMAT_LEAD_RE, "").trim();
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
