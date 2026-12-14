#!/usr/bin/env bun
// Copies the canonical official qisiTV skills from plugins/qisitv-skills/skills/
// into the backend's agentguide embed directory, keeps the builtin official
// skills inside backend/internal/skills/seed/skills.json synchronized (reading
// description exclusively from each SKILL.md frontmatter), and runs a static
// Skill <-> Operation Schema drift check.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MANAGED_SKILLS = [
    "qisitv-canvas",
    "qisitv-canvas-guide",
    "qisitv-director-styles",
    "qisitv-h3-prompt",
    "qisitv-seed-audio-prompt",
    "qisitv-seedream-prompt",
    "qisitv-wan3-prompt",
    "qisitv-kling3-prompt",
    "qisitv-climax-first",
    "qisitv-media-review",
    "qisitv-timeline-deliver",
    "qisitv-drama-precheck",
    "qisitv-feishu-review",
    "qisitv-dcc-handoff",
    "qisitv-computer-use",
    "qisitv-ecosystem",
    "14811816970252",
    "viral-video-clone",
    "product-multilingual-ugc",
    "talking-head-auto-edit",
];

// Builtin official creation skills synced from plugins/qisitv-skills/skills/<id>/SKILL.md
// into backend/internal/skills/seed/skills.json so the built-in assistant and external
// MCP clients share one single editable source of truth (including frontmatter description).
const BUILTIN_OFFICIAL_SKILLS = [
    {
        skill_id: "14811816970252",
        skill_name: "剧本资产视频一条龙创作",
        tag: "drama",
        sort_weight: 100,
        create_time: 1795879000000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "viral-video-clone",
        skill_name: "爆款视频复刻",
        tag: "social",
        sort_weight: 97,
        create_time: 1795880015000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "product-multilingual-ugc",
        skill_name: "产品图多语种 UGC 带货",
        tag: "ecommerce",
        sort_weight: 96,
        create_time: 1795880016000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "talking-head-auto-edit",
        skill_name: "口播视频自动精剪包装",
        tag: "social",
        sort_weight: 95,
        create_time: 1795880017000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "qisitv-canvas-guide",
        skill_name: "qisiTV 画布使用与功能指南",
        tag: "others",
        sort_weight: 96,
        create_time: 1795880005000,
        update_time: 1797000000000,
    },
    {
        skill_id: "qisitv-director-styles",
        skill_name: "导演风格模板库",
        tag: "creative",
        sort_weight: 95,
        create_time: 1795880006000,
        update_time: 1795880006000,
    },
    {
        skill_id: "qisitv-h3-prompt",
        skill_name: "H3 音视频提示词",
        tag: "drama",
        sort_weight: 95,
        create_time: 1795880000000,
        update_time: 1795880000000,
    },
    {
        skill_id: "qisitv-seed-audio-prompt",
        skill_name: "Seed Audio 1.5 音频配音",
        tag: "drama",
        sort_weight: 95,
        create_time: 1795880011000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "qisitv-seedream-prompt",
        skill_name: "Seedream 5 出图改图与图层",
        tag: "creative",
        sort_weight: 94,
        create_time: 1795880012000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "qisitv-wan3-prompt",
        skill_name: "万相 Wan 3.0 音视频分镜",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880013000,
        update_time: 1795880013000,
        default_added: true,
    },
    {
        skill_id: "qisitv-kling3-prompt",
        skill_name: "可灵 Kling 3.0 音视频",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880014000,
        update_time: 1797000000000,
        default_added: true,
    },
    {
        skill_id: "qisitv-climax-first",
        skill_name: "高潮优先与双向接镜",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880001000,
        update_time: 1795880001000,
    },
    {
        skill_id: "qisitv-media-review",
        skill_name: "媒体审片与局部修复",
        tag: "creative",
        sort_weight: 93,
        create_time: 1795880002000,
        update_time: 1795880002000,
    },
    {
        skill_id: "qisitv-timeline-deliver",
        skill_name: "时间线剪辑与一键交付",
        tag: "drama",
        sort_weight: 92,
        create_time: 1795880003000,
        update_time: 1797000000000,
    },
    {
        skill_id: "qisitv-drama-precheck",
        skill_name: "微短剧过审与精品预检",
        tag: "drama",
        sort_weight: 94,
        create_time: 1795880007000,
        update_time: 1795880007000,
        default_added: true,
    },
    {
        skill_id: "qisitv-feishu-review",
        skill_name: "飞书审片意见联动改稿",
        tag: "workflow",
        sort_weight: 91,
        create_time: 1795880008000,
        update_time: 1795880008000,
        default_added: true,
    },
    {
        skill_id: "qisitv-dcc-handoff",
        skill_name: "Blender 与达芬奇后期交接",
        tag: "workflow",
        sort_weight: 90,
        create_time: 1795880009000,
        update_time: 1795880009000,
        default_added: false,
    },
    {
        skill_id: "qisitv-computer-use",
        skill_name: "电脑软件后台协同",
        tag: "workflow",
        sort_weight: 89,
        create_time: 1795880010000,
        update_time: 1795880010000,
        default_added: false,
    },
    {
        skill_id: "qisitv-ecosystem",
        skill_name: "第三方 API 与插件技能配置",
        tag: "others",
        sort_weight: 91,
        create_time: 1795880004000,
        update_time: 1796976000000,
    },
];

function parseFrontmatter(markdown) {
    const match = markdown.match(/^---\n([\s\S]*?)\n---/);
    if (!match) return {};
    const fields = {};
    for (const line of match[1].split("\n")) {
        if (!line.includes(":") || line.startsWith(" ")) continue;
        const idx = line.indexOf(":");
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
        fields[key] = val;
    }
    return fields;
}

function stripFrontmatter(markdown) {
    const match = markdown.match(/^---\n[\s\S]*?\n---\n+/);
    return match ? markdown.slice(match[0].length) : markdown;
}

function collectSkillFiles(skillDir, relDir = "") {
    const result = {};
    const absDir = relDir ? join(skillDir, relDir) : skillDir;
    if (!existsSync(absDir)) return result;
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            Object.assign(result, collectSkillFiles(skillDir, relPath));
        } else if (entry.isFile()) {
            result[relPath] = readFileSync(join(skillDir, relPath), "utf8");
        }
    }
    return result;
}

function collectAuxiliaryFiles(skillDir) {
    const all = collectSkillFiles(skillDir);
    const aux = {};
    for (const key of Object.keys(all).sort()) {
        if (key === "SKILL.md") continue;
        aux[key] = all[key];
    }
    return aux;
}

// Static Skill <-> Operation Schema cross-check gate:
// Prevents skills or backend directorGuidance from instructing unexposed upstream
// parameters (e.g. multi_prompt, ratio=adaptive, duration=-1, seedreamMaxImages)
// and keeps qisitv-canvas-guide settingsSection enums aligned with canvas.ui.control.
function runStaticSchemaDriftCheck(seedSkills) {
    const fixturePath = join(root, "agent-host", "operation-descriptors.fixture.json");
    const ops = JSON.parse(readFileSync(fixturePath, "utf8"));
    const byOpId = new Map(ops.map((item) => [item.id, item]));
    const configurePatchProps = new Set(
        Object.keys(byOpId.get("canvas.node.configure")?.params?.properties?.patch?.properties || {}),
    );
    const uiSettingsSections = byOpId.get("canvas.ui.control")?.params?.properties?.settingsSection?.enum || [];

    const forbiddenUnexposedParams = [
        "multi_prompt",
        "multi_shot",
        "shot_type",
        "seedreamMaxImages",
        "ratio=adaptive",
        "duration=-1",
        "seconds: \"-1\"",
        "seconds=\"-1\"",
        "input.prompt",
    ].filter((param) => !configurePatchProps.has(param));

    const negationHint = /严禁|不要|不提供|不支持|未开放|勿传|勿填|禁止|无\s*multi_prompt/;
    const exclusionHint = /不适合|不用于|勿用于|仅限/;
    const errors = [];

    const scanText = (label, text) => {
        const lines = String(text || "").split("\n");
        for (const token of forbiddenUnexposedParams) {
            for (let i = 0; i < lines.length; i += 1) {
                const line = lines[i];
                if (!line.includes(token)) continue;
                if (negationHint.test(line)) continue;
                errors.push(`${label}:${i + 1} 引用了未开放参数 \`${token}\`（不在 canvas.node.configure PatchFields 中）`);
            }
        }
    };

    for (const name of MANAGED_SKILLS) {
        const skillDir = join(root, "plugins", "qisitv-skills", "skills", name);
        const source = join(skillDir, "SKILL.md");
        const raw = readFileSync(source, "utf8");
        const fm = parseFrontmatter(raw);
        if (!fm.name || !fm.description) {
            errors.push(`${name}/SKILL.md 缺少 YAML frontmatter name 或 description`);
        } else {
            if (fm.description.length > 300) {
                errors.push(`${name}/SKILL.md description 超过 300 字符（当前 ${fm.description.length}，超过 agent-host 截断上限）`);
            }
            if (!exclusionHint.test(fm.description)) {
                errors.push(`${name}/SKILL.md description 缺少明确的排除/适用边界说明（如「不适合…」或「仅限…」）`);
            }
        }
        scanText(`skills/${name}/SKILL.md`, raw);
        const auxFiles = collectAuxiliaryFiles(skillDir);
        for (const [relPath, auxText] of Object.entries(auxFiles)) {
            if (relPath.endsWith(".md")) {
                scanText(`skills/${name}/${relPath}`, auxText);
            }
        }
        if (name === "qisitv-canvas-guide") {
            for (const sec of uiSettingsSections) {
                if (!raw.includes(`\`${sec}\``)) {
                    errors.push(`skills/qisitv-canvas-guide/SKILL.md 遗漏了 canvas.ui.control.settingsSection 枚举值 \`${sec}\``);
                }
            }
        }
    }

    for (const item of seedSkills) {
        if (!MANAGED_SKILLS.includes(item.skill_id)) {
            const desc = String(item.description || "").trim();
            if (desc.length > 300) {
                errors.push(`seed/skills.json#${item.skill_id} description 超过 300 字符（当前 ${desc.length}）`);
            }
            if (item.default_added && !exclusionHint.test(desc)) {
                errors.push(`seed/skills.json#${item.skill_id} description 缺少明确的排除/适用边界说明`);
            }
            scanText(`seed/skills.json#${item.skill_id}`, item.instruction || "");
        }
    }

    const guidancePath = join(root, "backend", "internal", "modelcatalog", "director_guidance.go");
    const recommendedSkillIds = new Set();
    if (existsSync(guidancePath)) {
        const guidanceText = readFileSync(guidancePath, "utf8");
        // Only check user-facing string literals in deriveCautions (skip comments/code identifiers).
        const cautionsMatch = guidanceText.match(/func deriveCautions[\s\S]*?\n\}/);
        if (cautionsMatch) {
            scanText("backend/internal/modelcatalog/director_guidance.go(deriveCautions)", cautionsMatch[0]);
        }
        const recMatch = guidanceText.match(/func deriveRecommendedSkillID[\s\S]*?\n\}/);
        if (recMatch) {
            const seedDefaultIds = new Set(seedSkills.filter((s) => s.default_added).map((s) => s.skill_id));
            for (const m of recMatch[0].matchAll(/return\s+"([^"]+)"/g)) {
                const sid = m[1].trim();
                if (!sid) continue;
                recommendedSkillIds.add(sid);
                if (!seedDefaultIds.has(sid)) {
                    errors.push(`director_guidance.go 推荐的技能 \`${sid}\` 不在默认预置种子技能（seed/skills.json default_added:true）中`);
                }
            }
        }
    }

    const skillResourcePath = join(root, "agent-host", "skill-resource.mjs");
    if (existsSync(skillResourcePath) && recommendedSkillIds.size > 0) {
        const srText = readFileSync(skillResourcePath, "utf8");
        const hiddenMatch = srText.match(/ON_DEMAND_MODEL_SKILL_IDS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
        if (hiddenMatch) {
            const seedDefaultIds = new Set(seedSkills.filter((s) => s.default_added).map((s) => s.skill_id));
            for (const m of hiddenMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
                const sid = m[1].trim();
                if (!seedDefaultIds.has(sid)) {
                    errors.push(`ON_DEMAND_MODEL_SKILL_IDS 中的 \`${sid}\` 不在默认预置种子技能中`);
                }
                if (!recommendedSkillIds.has(sid)) {
                    errors.push(`ON_DEMAND_MODEL_SKILL_IDS 隐藏了 \`${sid}\`，但 director_guidance.go 从未推荐该技能（可能变成孤岛）`);
                }
            }
        }
    }

    return errors;
}

const check = process.argv.includes("--check");
const legacyTarget = join(root, "backend", "internal", "agentguide", "skilldata", "SKILL.md");

let drifted = false;
for (const name of MANAGED_SKILLS) {
    const sourceDir = join(root, "plugins", "qisitv-skills", "skills", name);
    const targetDir = join(root, "backend", "internal", "agentguide", "skilldata", name);
    const source = join(sourceDir, "SKILL.md");
    if (!existsSync(source)) {
        console.error(`缺少规范技能：${source}`);
        process.exit(1);
    }
    const sourceFiles = collectSkillFiles(sourceDir);
    const targetFiles = collectSkillFiles(targetDir);
    if (check) {
        const sourceKeys = Object.keys(sourceFiles).sort();
        const targetKeys = Object.keys(targetFiles).sort();
        const same =
            sourceKeys.length === targetKeys.length &&
            sourceKeys.every((k, i) => k === targetKeys[i] && sourceFiles[k] === targetFiles[k]);
        if (!same) {
            console.error(`后端嵌入技能与规范技能不一致：${name}；运行 bun scripts/sync-agent-skill.mjs`);
            drifted = true;
        }
    } else {
        rmSync(targetDir, { recursive: true, force: true });
        for (const [relPath, fileContent] of Object.entries(sourceFiles)) {
            const dest = join(targetDir, relPath);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, fileContent, "utf8");
        }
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

for (const meta of BUILTIN_OFFICIAL_SKILLS) {
    const skillDir = join(root, "plugins", "qisitv-skills", "skills", meta.skill_id);
    const source = join(skillDir, "SKILL.md");
    const rawMarkdown = readFileSync(source, "utf8");
    const fm = parseFrontmatter(rawMarkdown);
    const canonicalDescription = fm.description || "";
    if (!canonicalDescription) {
        console.error(`规范技能缺少 frontmatter description：${meta.skill_id}`);
        process.exit(1);
    }
    const canonicalInstruction = stripFrontmatter(rawMarkdown).trim();
    const auxFiles = collectAuxiliaryFiles(skillDir);
    const hasAuxFiles = Object.keys(auxFiles).length > 0;
    const expectedDefaultAdded = meta.default_added !== false;
    const existing = byId.get(meta.skill_id);
    if (check) {
        const existingFiles = existing?.files || {};
        const auxKeys = Object.keys(auxFiles).sort();
        const existingKeys = Object.keys(existingFiles).sort();
        const filesMatch =
            auxKeys.length === existingKeys.length &&
            auxKeys.every((k, i) => k === existingKeys[i] && auxFiles[k] === existingFiles[k]);
        if (
            !existing ||
            existing.instruction !== canonicalInstruction ||
            existing.description !== canonicalDescription ||
            Boolean(existing.default_added) !== expectedDefaultAdded ||
            !filesMatch
        ) {
            console.error(`内置种子技能与规范技能不一致：${meta.skill_id}；运行 bun scripts/sync-agent-skill.mjs`);
            drifted = true;
        }
        continue;
    }
    const nextEntry = {
        skill_id: meta.skill_id,
        skill_name: meta.skill_name,
        description: canonicalDescription,
        instruction: canonicalInstruction,
        ...(hasAuxFiles ? { files: auxFiles } : {}),
        status: 1,
        markdown_url: "",
        create_time: existing?.create_time || meta.create_time,
        update_time: meta.update_time,
        source: 3,
        tag: meta.tag,
        sort_weight: meta.sort_weight,
        is_private: false,
        like_count: existing?.like_count ?? 0,
        owner_uid: "qisitv-official",
        effective_user: {
            name: "qisiTV 官方",
            avatar_url: "",
            uid: "qisitv-official",
        },
        showcase_media: existing?.showcase_media ?? [],
        added_count: existing?.added_count ?? 0,
        extra_info: existing?.extra_info ?? "",
        default_added: expectedDefaultAdded,
    };
    if (existing) {
        if (!hasAuxFiles) {
            delete existing.files;
        }
        Object.assign(existing, nextEntry);
    } else {
        seedSkills.push(nextEntry);
        byId.set(meta.skill_id, nextEntry);
    }
}

const schemaErrors = runStaticSchemaDriftCheck(seedSkills);
if (schemaErrors.length > 0) {
    for (const err of schemaErrors) {
        console.error(`技能/Schema 漂移拦截：${err}`);
    }
    process.exit(1);
}

if (check) {
    if (drifted) process.exit(1);
    console.log(`全部 ${MANAGED_SKILLS.length} 份官方技能与内置种子副本一致，且通过 Schema 漂移门禁。`);
    process.exit(0);
}

writeFileSync(seedPath, `${JSON.stringify(seedSkills, null, 2)}\n`, "utf8");
console.log(`已同步 ${MANAGED_SKILLS.length} 份官方技能到 agentguide 与 seed/skills.json，且通过 Schema 漂移门禁。`);
