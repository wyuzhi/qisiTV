#!/usr/bin/env bun
// Copies the canonical official BeefTV skills from plugins/beeftv-skills/skills/
// into the backend's agentguide embed directory AND keeps the builtin creation
// skills inside backend/internal/skills/seed/skills.json synchronized.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MANAGED_SKILLS = [
    "beeftv-canvas",
    "beeftv-canvas-guide",
    "beeftv-director-styles",
    "beeftv-h3-prompt",
    "beeftv-seed-audio-prompt",
    "beeftv-seedream-prompt",
    "beeftv-wan3-prompt",
    "beeftv-kling3-prompt",
    "beeftv-climax-first",
    "beeftv-media-review",
    "beeftv-timeline-deliver",
    "beeftv-drama-precheck",
    "beeftv-feishu-review",
    "beeftv-dcc-handoff",
    "beeftv-computer-use",
    "beeftv-ecosystem",
];

// Builtin official creation skills synced from plugins/beeftv-skills/skills/<id>/SKILL.md
// into backend/internal/skills/seed/skills.json so the built-in assistant and external
// MCP clients share one single editable source of truth.
const BUILTIN_OFFICIAL_SKILLS = [
    {
        skill_id: "beeftv-canvas-guide",
        skill_name: "BeefTV 画布使用与功能指南",
        description: "回答 BeefTV 画布怎么用、快捷键、按钮入口、节点能力、提示词增强与常见排查疑问，并按需用 canvas_ui_control 帮用户聚焦节点或打开编辑面板时使用。",
        tag: "others",
        sort_weight: 96,
        create_time: 1795880005000,
        update_time: 1795880005000,
    },
    {
        skill_id: "beeftv-director-styles",
        skill_name: "导演风格模板库",
        description: "5 套短片导演风格模板（电影实拍、暗黑奇幻、自然科技纪录、皮克斯3D反转、人物微纪录）与去 AI 味守则，定视觉圣经时按需读取。",
        tag: "creative",
        sort_weight: 95,
        create_time: 1795880006000,
        update_time: 1795880006000,
    },
    {
        skill_id: "beeftv-h3-prompt",
        skill_name: "H3 音视频提示词",
        description: "使用 MiniMax H3 / H3 Max 等音视频同出模型在 BeefTV 创作视频时使用。指导英文结构化镜头提示词写作、原生音画同步设计，以及 T2VA / I2VA / FL2VA / L2VA / Ref2VA 五种模式在画布节点中的参数与连线配法。",
        tag: "drama",
        sort_weight: 95,
        create_time: 1795880000000,
        update_time: 1795880000000,
    },
    {
        skill_id: "beeftv-seed-audio-prompt",
        skill_name: "Seed Audio 1.5 音频配音",
        description: "使用 Seed Audio 1.5（含全能音频、视频配音、音频分轨与视频翻译）在 BeefTV 生成对白、拟音、配乐或配音译制时使用。严格遵循官方 seed-audio-1-5-pe 契约：写全逐字台词、@音频1–6 绑定参考音色、视频配音禁写 @视频、四层时间轴与多语种配法。",
        tag: "drama",
        sort_weight: 95,
        create_time: 1795880011000,
        update_time: 1795880011000,
        default_added: true,
    },
    {
        skill_id: "beeftv-seedream-prompt",
        skill_name: "Seedream 5 出图改图与图层",
        description: "使用 Seedream 5.0 Pro / 5.0 Flash / 5.5 在 BeefTV 生成高质量定妆图、改图修瑕、画面精准排版文字、透明底资产与多图层拆分时使用。遵循方舟官方自然语言、引号锁字、单轮单改与参考上限契约。",
        tag: "creative",
        sort_weight: 94,
        create_time: 1795880012000,
        update_time: 1795880012000,
        default_added: true,
    },
    {
        skill_id: "beeftv-wan3-prompt",
        skill_name: "万相 Wan 3.0 音视频分镜",
        description: "使用阿里云万相 Wan 3.0（wan3.0-video / wan3.0-video-prime）在 BeefTV 生成音视频镜头与多镜连贯分镜时使用。严格遵循百炼官方 /wan3-pe 契约：图/视频/音频分开编号、2–5 秒首尾相接分镜、负向写进正文、无台词无 BGM 必须显式声明。",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880013000,
        update_time: 1795880013000,
        default_added: true,
    },
    {
        skill_id: "beeftv-kling3-prompt",
        skill_name: "可灵 Kling 3.0 多镜与音色",
        description: "使用可灵 Kling 3.0 / Kling Video v3（kling-video-v3）在 BeefTV 生成单镜音视频、自定义多镜分镜与主体音色绑定镜头时使用。遵循官方 API 契约：自定义多镜走 multi_prompt 且顶层 prompt 失效、15 秒原生音画、不写死未证实镜头上限。",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880014000,
        update_time: 1795880014000,
        default_added: true,
    },
    {
        skill_id: "beeftv-climax-first",
        skill_name: "高潮优先与双向接镜",
        description: "围绕核心高潮镜头展开的高连贯短片工作流：先做并验收高潮镜，免费抽首尾帧建画布图片节点，再用 L2V/FL2V 倒推前序铺垫、I2V 顺接后续结尾。",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880001000,
        update_time: 1795880001000,
    },
    {
        skill_id: "beeftv-media-review",
        skill_name: "媒体审片与局部修复",
        description: "按最低必要原则验收 BeefTV 画布上的图片、视频、音频和渲染成片，先记录真实画面与声音事实再下结论，并只对有缺陷的单镜原地重做与局部刷新。",
        tag: "creative",
        sort_weight: 93,
        create_time: 1795880002000,
        update_time: 1795880002000,
    },
    {
        skill_id: "beeftv-timeline-deliver",
        skill_name: "时间线剪辑与一键交付",
        description: "按节点真实时长编排时间线、精剪旁白静音、配置多行字幕与音量淡变，一次完成免费本地渲染、成片绑定与可编辑工程 ZIP 导出。",
        tag: "drama",
        sort_weight: 92,
        create_time: 1795880003000,
        update_time: 1795880003000,
    },
    {
        skill_id: "beeftv-drama-precheck",
        skill_name: "微短剧过审与精品预检",
        description: "微短剧与 AI 短片上线前低成本自查：免费体检黑场静音并本地转写台词，排查违规红线、同质化套路、穿帮与缺失 AI 标识，一键免费补加本地合规角标并导出分级整改报告。",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880007000,
        update_time: 1795880007000,
        default_added: true,
    },
    {
        skill_id: "beeftv-feishu-review",
        skill_name: "飞书审片意见联动改稿",
        description: "连接飞书文档或多维表格 MCP 只读拉取审片意见，映射画布节点完成本地低成本改稿与复核，并在用户确认外部工具确认卡后回写飞书。",
        tag: "workflow",
        sort_weight: 91,
        create_time: 1795880008000,
        update_time: 1795880008000,
        default_added: true,
    },
    {
        skill_id: "beeftv-dcc-handoff",
        skill_name: "Blender 与达芬奇后期交接",
        description: "将 BeefTV 已确认的画布分镜、参考图与成片交接给本机 Blender 或 DaVinci Resolve MCP 做 3D 预演与调色精剪，全程经外部确认卡批准并回收核验产物。",
        tag: "workflow",
        sort_weight: 90,
        create_time: 1795880009000,
        update_time: 1795880009000,
        default_added: false,
    },
    {
        skill_id: "beeftv-computer-use",
        skill_name: "电脑软件后台协同",
        description: "通过本机可选安装的开源 Cua Driver MCP，在不抢鼠标和前台窗口的前提下后台观察并操作剪映、AE、PS、Keynote 等无接口软件，读画面免打扰、写操作经确认卡批准。",
        tag: "workflow",
        sort_weight: 89,
        create_time: 1795880010000,
        update_time: 1795880010000,
        default_added: false,
    },
    {
        skill_id: "beeftv-ecosystem",
        skill_name: "第三方 API 与插件技能配置",
        description: "根据用户提供的 API Key 与第三方文档（文本、文件或网址）自动配置模型渠道、离线试跑并热安装自定义协议插件、配置联网搜索以及安装社区插件与技能。",
        tag: "others",
        sort_weight: 91,
        create_time: 1795880004000,
        update_time: 1795880004000,
    },
];

function stripFrontmatter(markdown) {
    const match = markdown.match(/^---\n[\s\S]*?\n---\n+/);
    return match ? markdown.slice(match[0].length) : markdown;
}

const check = process.argv.includes("--check");
const legacyTarget = join(root, "backend", "internal", "agentguide", "skilldata", "SKILL.md");

let drifted = false;
for (const name of MANAGED_SKILLS) {
    const source = join(root, "plugins", "beeftv-skills", "skills", name, "SKILL.md");
    const target = join(root, "backend", "internal", "agentguide", "skilldata", name, "SKILL.md");
    if (!existsSync(source)) {
        console.error(`缺少规范技能：${source}`);
        process.exit(1);
    }
    const sourceText = readFileSync(source, "utf8");
    if (check) {
        const current = existsSync(target) ? readFileSync(target, "utf8") : "";
        if (current !== sourceText) {
            console.error(`后端嵌入技能与规范技能不一致：${name}；运行 bun scripts/sync-agent-skill.mjs`);
            drifted = true;
        }
    } else {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(source, target);
    }
}

if (existsSync(legacyTarget)) {
    if (check) {
        console.error(`存在过时的旧嵌入文件：${legacyTarget}；运行 bun scripts/sync-agent-skill.mjs`);
        drifted = true;
    } else {
        rmSync(legacyTarget);
    }
}

const seedPath = join(root, "backend", "internal", "skills", "seed", "skills.json");
const seedSkills = JSON.parse(readFileSync(seedPath, "utf8"));
const byId = new Map(seedSkills.map((item) => [item.skill_id, item]));

// Ensure the flagship producer skill is default_added for out-of-box creation.
const producer = byId.get("14811816970252");
if (producer) {
    if (check) {
        if (producer.default_added !== true) {
            console.error("内置官方技能 14811816970252 缺少 default_added: true；运行 bun scripts/sync-agent-skill.mjs");
            drifted = true;
        }
    } else {
        producer.default_added = true;
    }
}

for (const meta of BUILTIN_OFFICIAL_SKILLS) {
    const source = join(root, "plugins", "beeftv-skills", "skills", meta.skill_id, "SKILL.md");
    const canonicalInstruction = stripFrontmatter(readFileSync(source, "utf8")).trim();
    const expectedDefaultAdded = meta.default_added !== false;
    const existing = byId.get(meta.skill_id);
    if (check) {
        if (!existing || existing.instruction !== canonicalInstruction || Boolean(existing.default_added) !== expectedDefaultAdded) {
            console.error(`内置种子技能与规范技能不一致：${meta.skill_id}；运行 bun scripts/sync-agent-skill.mjs`);
            drifted = true;
        }
        continue;
    }
    const nextEntry = {
        skill_id: meta.skill_id,
        skill_name: meta.skill_name,
        description: meta.description,
        instruction: canonicalInstruction,
        status: 1,
        markdown_url: "",
        create_time: existing?.create_time || meta.create_time,
        update_time: meta.update_time,
        source: 3,
        tag: meta.tag,
        sort_weight: meta.sort_weight,
        is_private: false,
        like_count: existing?.like_count ?? 0,
        owner_uid: "beeftv-official",
        effective_user: {
            name: "BeefTV 官方",
            avatar_url: "",
            uid: "beeftv-official",
        },
        showcase_media: existing?.showcase_media ?? [],
        added_count: existing?.added_count ?? 0,
        extra_info: existing?.extra_info ?? "",
        default_added: expectedDefaultAdded,
    };
    if (existing) {
        Object.assign(existing, nextEntry);
    } else {
        seedSkills.push(nextEntry);
        byId.set(meta.skill_id, nextEntry);
    }
}

if (check) {
    if (drifted) process.exit(1);
    console.log(`全部 ${MANAGED_SKILLS.length} 份官方技能与内置种子副本一致。`);
    process.exit(0);
}

writeFileSync(seedPath, `${JSON.stringify(seedSkills, null, 2)}\n`, "utf8");
console.log(`已同步 ${MANAGED_SKILLS.length} 份官方技能到 agentguide 与 seed/skills.json。`);
