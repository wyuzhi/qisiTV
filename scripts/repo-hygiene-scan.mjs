#!/usr/bin/env node
// 只读仓库卫生巡检脚本：汇总门禁收紧余量、扫描盲区大文件、高频返工热点、
// 游标窗口内重复修复（Magpie 风格返工复盘）、前端孤立文件与未用依赖、核心文档新鲜度、
// Go 死代码基线分布与已合入废弃分支/worktree。脚本不修改任何文件。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LARGE_FILE_LINES, compare, measure } from "./structure-budget.mjs";

const DEFAULT_HOTSPOT_DAYS = 14;
const DEFAULT_REWORK_DAYS = 7;
const NEAR_LIMIT_LINES = 850;
const STALE_DOC_DAYS = 7;
const STALE_DOC_MIN_CODE_COMMITS = 10;
const STALE_WORKTREE_DAYS = 14;

const WEB_ENTRYPOINTS = [
    "web/src/main.tsx",
    "web/src/application.tsx",
    "web/src/router.tsx",
    "web/index.html",
    "web/vite.config.ts",
];

const CORE_DOC_TRACKS = [
    { doc: "docs/content/docs/backend/code-map.mdx", codePaths: ["backend/internal", "backend/cmd", "agent-host", "web/src"] },
    { doc: "docs/content/docs/backend/http-api.mdx", codePaths: ["backend/internal/handler"] },
    { doc: "docs/content/docs/backend/backend-database.mdx", codePaths: ["backend/internal/database", "backend/internal/model"] },
    { doc: "docs/content/docs/overview/features.mdx", codePaths: ["web/src/pages", "plugin-packages"] },
];

const MODULE_REF_RE = /(?:from\s+["'`]([^"'`]+)["'`]|import\s*\(\s*["'`]([^"'`]+)["'`]\s*\)|import\s+["'`]([^"'`]+)["'`]|@import\s+["'`]([^"'`]+)["'`]|new\s+URL\(\s*["'`]([^"'`]+)["'`]|(?:src|href)\s*=\s*["'](\/src\/[^"']+)["'])/g;

function lineCount(text) {
    if (!text) return 0;
    return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function walkIn(root, relDir, keep) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try {
            entries = readdirSync(join(root, dir), { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const rel = `${dir}/${entry.name}`;
            if (entry.isDirectory()) {
                if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
                walk(rel);
            } else if (keep(rel)) {
                out.push(rel);
            }
        }
    };
    walk(relDir);
    return out.sort();
}

function git(root, args, { allowFailure = false } = {}) {
    try {
        return execFileSync("git", args, {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 32 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
        });
    } catch (error) {
        if (allowFailure) return null;
        throw error;
    }
}

export function scanBlindSpotLargeFiles(root, limit = LARGE_FILE_LINES) {
    const candidates = [
        ...walkIn(root, "backend/cmd", (p) => p.endsWith(".go") && !p.endsWith("_test.go") && !p.includes("/testdata/")),
        ...walkIn(root, "plugin-packages", (p) => /^plugin-packages\/[^/]+\.mjs$/.test(p) && !/\.test\.mjs$/.test(p)),
    ];
    const items = [];
    for (const file of candidates) {
        const lines = lineCount(readFileSync(join(root, file), "utf8"));
        if (lines > limit) items.push({ file, lines });
    }
    return items.sort((a, b) => b.lines - a.lines);
}

export function parseGitLogCommits(rawLog) {
    const commits = [];
    let current = null;
    for (const line of rawLog.split(/\r?\n/)) {
        if (line.startsWith("@@COMMIT@@")) {
            const [, sha = "", date = "", subject = ""] = line.split("\t");
            current = { sha, date, subject, files: [] };
            commits.push(current);
        } else if (current && line.trim()) {
            current.files.push(line.trim());
        }
    }
    return commits;
}

function isHotspotSourceFile(path) {
    return (
        /^(backend|web\/src|agent-host|plugin-packages)\//.test(path) &&
        /\.(?:go|tsx?|m?js|css)$/.test(path) &&
        !/(_test\.go|\.test\.|\.spec\.|\/testdata\/)/.test(path)
    );
}

export function computeFixHotspots(root, commits, limit = 10) {
    const fixCounts = new Map();
    const touchCounts = new Map();
    for (const commit of commits) {
        const isFix = /^fix[(:]/.test(commit.subject);
        for (const file of new Set(commit.files)) {
            if (!isHotspotSourceFile(file)) continue;
            touchCounts.set(file, (touchCounts.get(file) || 0) + 1);
            if (isFix) fixCounts.set(file, (fixCounts.get(file) || 0) + 1);
        }
    }
    const items = [];
    for (const [file, fixCount] of fixCounts.entries()) {
        const abs = join(root, file);
        if (!existsSync(abs)) continue;
        const lines = lineCount(readFileSync(abs, "utf8"));
        items.push({
            file,
            fixCount,
            touchCount: touchCounts.get(file) || fixCount,
            lines,
            score: fixCount * lines,
            nearLimit: lines >= NEAR_LIMIT_LINES,
        });
    }
    return items.sort((a, b) => b.score - a.score || b.fixCount - a.fixCount).slice(0, limit);
}

export function analyzeReworkWindow(commits, minFixes = 2) {
    const fixesByFile = new Map();
    const sameDaySubjectClusters = new Map();
    for (const commit of commits) {
        const isFix = /^fix[(:]/.test(commit.subject);
        const day = commit.date.slice(0, 10);
        const scopeMatch = commit.subject.match(/^[a-z]+\(([^)]+)\):/);
        if (scopeMatch && day) {
            const key = `${day}|${scopeMatch[1]}`;
            const list = sameDaySubjectClusters.get(key) || [];
            list.push({ sha: commit.sha.slice(0, 8), subject: commit.subject });
            sameDaySubjectClusters.set(key, list);
        }
        if (!isFix) continue;
        for (const file of new Set(commit.files)) {
            if (!isHotspotSourceFile(file)) continue;
            const list = fixesByFile.get(file) || [];
            list.push({ sha: commit.sha.slice(0, 8), date: day, subject: commit.subject });
            fixesByFile.set(file, list);
        }
    }
    const repeatedFixFiles = [...fixesByFile.entries()]
        .filter(([, list]) => list.length >= minFixes)
        .map(([file, list]) => ({ file, fixCount: list.length, commits: list }))
        .sort((a, b) => b.fixCount - a.fixCount || a.file.localeCompare(b.file))
        .slice(0, 12);

    const sameDayClusters = [...sameDaySubjectClusters.entries()]
        .filter(([, list]) => list.length >= 3)
        .map(([key, list]) => {
            const [date, scope] = key.split("|");
            return { date, scope, count: list.length, commits: list };
        })
        .sort((a, b) => b.count - a.count || b.date.localeCompare(a.date))
        .slice(0, 8);

    return {
        commitCount: commits.length,
        fixCommitCount: commits.filter((c) => /^fix[(:]/.test(c.subject)).length,
        repeatedFixFiles,
        sameDayClusters,
    };
}

function resolveWebCandidates(fromFile, specifier) {
    let base = null;
    if (specifier.startsWith("@/")) {
        base = `web/src/${specifier.slice(2)}`;
    } else if (specifier.startsWith("/src/")) {
        base = `web${specifier}`;
    } else if (specifier.startsWith(".")) {
        base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
    } else {
        return [];
    }
    base = base.replace(/\?.*$/, "");
    return [base, `${base}.ts`, `${base}.tsx`, `${base}.css`, `${base}/index.ts`, `${base}/index.tsx`];
}

export function scanFrontendOrphansAndDeps(root) {
    const allSrc = walkIn(root, "web/src", (p) => /\.(?:tsx?|css)$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.endsWith(".d.ts"));
    const allSrcSet = new Set(allSrc);
    const entryRoots = WEB_ENTRYPOINTS.filter((p) => existsSync(join(root, p)));
    const visited = new Set(entryRoots);
    const queue = [...entryRoots];

    while (queue.length > 0) {
        const cur = queue.shift();
        const text = readFileSync(join(root, cur), "utf8");
        for (const m of text.matchAll(MODULE_REF_RE)) {
            const spec = m[1] || m[2] || m[3] || m[4] || m[5] || m[6];
            if (!spec) continue;
            for (const cand of resolveWebCandidates(cur, spec)) {
                if (allSrcSet.has(cand) && !visited.has(cand)) {
                    visited.add(cand);
                    queue.push(cand);
                }
            }
        }
    }

    const webTests = [
        ...walkIn(root, "web/test", (p) => /\.(?:test|spec)\.tsx?$/.test(p)),
        ...walkIn(root, "web/src", (p) => /\.(?:test|spec)\.tsx?$/.test(p)),
    ];
    const testContents = webTests.map((p) => readFileSync(join(root, p), "utf8"));
    const unreachable = allSrc.filter((f) => !visited.has(f)).sort();

    const zeroTestRefs = [];
    const testOnlyRefs = [];
    for (const file of unreachable) {
        const stem = basename(file).replace(/\.(?:tsx?|css)$/, "");
        const relImportTail = stem === "index"
            ? file.replace(/^web\/src\//, "").replace(/\/index\.(?:tsx?|css)$/, "")
            : `/${stem}`;
        const testRefCount = testContents.filter((txt) => txt.includes(relImportTail)).length;
        const entry = { file, lines: lineCount(readFileSync(join(root, file), "utf8")), testRefCount };
        if (testRefCount === 0) zeroTestRefs.push(entry);
        else testOnlyRefs.push(entry);
    }

    const pkgPath = join(root, "web/package.json");
    let unusedDeps = [];
    let peerResolution = "none";
    if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const deps = Object.keys(pkg.dependencies || {});
        const scanTargets = [
            ...allSrc,
            ...walkIn(root, "web/scripts", (p) => /\.(?:m?js|tsx?)$/.test(p)),
            ...["web/vite.config.ts", "web/index.html"].filter((p) => existsSync(join(root, p))),
        ];
        const corpus = scanTargets.map((p) => readFileSync(join(root, p), "utf8")).join("\n");

        const impliedDeps = new Set();
        const nodeModulesDir = join(root, "web/node_modules");
        if (existsSync(nodeModulesDir)) {
            peerResolution = "node_modules";
            for (const dep of [...deps, ...Object.keys(pkg.devDependencies || {})]) {
                const depPkg = join(nodeModulesDir, dep, "package.json");
                if (!existsSync(depPkg)) continue;
                try {
                    const parsed = JSON.parse(readFileSync(depPkg, "utf8"));
                    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
                        for (const sub of Object.keys(parsed[field] || {})) impliedDeps.add(sub);
                    }
                } catch {
                    // ignore malformed package metadata
                }
            }
        } else {
            peerResolution = "no_node_modules";
        }

        unusedDeps = deps.filter((dep) => !corpus.includes(dep) && !impliedDeps.has(dep)).sort();
    }

    return {
        unreachableCount: unreachable.length,
        zeroTestRefs,
        testOnlyRefs,
        unusedDeps,
        peerResolution,
    };
}

export function scanDocsFreshness(root, nowMs = Date.now()) {
    const items = [];
    for (const track of CORE_DOC_TRACKS) {
        if (!existsSync(join(root, track.doc))) continue;
        const docStampRaw = git(root, ["log", "-n", "1", "--format=%ct\t%h\t%ad", "--date=short", "--", track.doc], { allowFailure: true });
        if (!docStampRaw || !docStampRaw.trim()) continue;
        const [docEpochStr, docSha, docDate] = docStampRaw.trim().split("\t");
        const docEpoch = Number(docEpochStr);
        if (!Number.isFinite(docEpoch)) continue;

        const codePaths = track.codePaths.filter((p) => existsSync(join(root, p)));
        if (!codePaths.length) continue;
        const commitsAfterRaw = git(root, ["rev-list", "--count", `--since=@${docEpoch + 1}`, "HEAD", "--", ...codePaths], { allowFailure: true });
        const commitsSinceDoc = Number((commitsAfterRaw || "0").trim()) || 0;
        const ageDays = Math.floor((nowMs / 1000 - docEpoch) / 86400);
        items.push({
            doc: track.doc,
            lastUpdated: docDate,
            lastSha: docSha,
            ageDays,
            commitsSinceDoc,
            stale: ageDays >= STALE_DOC_DAYS && commitsSinceDoc >= STALE_DOC_MIN_CODE_COMMITS,
        });
    }
    return items;
}

export function scanDeadcodeBaselineSummary(root) {
    const baselinePath = join(root, "scripts/deadcode-baseline.txt");
    if (!existsSync(baselinePath)) return { total: 0, topPackages: [] };
    const entries = readFileSync(baselinePath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    const byPkg = new Map();
    for (const entry of entries) {
        const pkg = entry.split(".")[0];
        byPkg.set(pkg, (byPkg.get(pkg) || 0) + 1);
    }
    const topPackages = [...byPkg.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8)
        .map(([pkg, count]) => ({ pkg, count }));
    return { total: entries.length, topPackages };
}

export function scanWorkspaceGitHygiene(root, nowMs = Date.now()) {
    const wtRaw = git(root, ["worktree", "list", "--porcelain"], { allowFailure: true }) || "";
    const worktrees = [];
    let current = null;
    for (const line of wtRaw.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
            current = { path: line.slice("worktree ".length).trim(), head: "", branch: "" };
            worktrees.push(current);
        } else if (current && line.startsWith("HEAD ")) {
            current.head = line.slice("HEAD ".length).trim();
        } else if (current && line.startsWith("branch ")) {
            current.branch = line.slice("branch ".length).replace("refs/heads/", "").trim();
        }
    }

    const checkedOutBranches = new Set(worktrees.map((w) => w.branch).filter(Boolean));
    const mergedRaw = git(root, ["branch", "--merged", "main", "--format=%(refname:short)\t%(HEAD)"], { allowFailure: true }) || "";
    const mergedLocalBranches = mergedRaw
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .map((l) => {
            const [name = "", headMark = ""] = l.split("\t");
            return { name: name.trim(), headMark: headMark.trim() };
        })
        .filter(({ name, headMark }) => name && name !== "main" && headMark !== "*" && headMark !== "+" && !checkedOutBranches.has(name))
        .map(({ name }) => name);

    const rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
    const staleMergedWorktrees = [];
    for (const wt of worktrees) {
        const wtReal = existsSync(wt.path) ? realpathSync(wt.path) : wt.path;
        if (wtReal === rootReal || !wt.head) continue;
        const isMerged = git(root, ["merge-base", "--is-ancestor", wt.head, "main"], { allowFailure: true }) !== null;
        const headEpochRaw = (git(root, ["show", "-s", "--format=%ct", wt.head], { allowFailure: true }) || "").trim();
        const headEpoch = headEpochRaw ? Number(headEpochRaw) : NaN;
        if (!Number.isFinite(headEpoch) || headEpoch <= 0) continue;
        const ageDays = Math.floor((nowMs / 1000 - headEpoch) / 86400);
        if (isMerged && ageDays >= STALE_WORKTREE_DAYS) {
            staleMergedWorktrees.push({ path: wt.path, branch: wt.branch, ageDays });
        }
    }
    return {
        mergedLocalBranches,
        activeWorktreeCount: worktrees.length,
        staleMergedWorktrees,
    };
}

export function runScan({
    root,
    hotspotDays = DEFAULT_HOTSPOT_DAYS,
    reworkDays = DEFAULT_REWORK_DAYS,
    sinceSha = "",
    runDeadcode = false,
} = {}) {
    const headSha = (git(root, ["rev-parse", "HEAD"], { allowFailure: true }) || "").trim();
    const baselinePath = join(root, "scripts/structure-budget.json");
    const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
    const measured = measure(root);
    const budget = baseline ? compare(baseline, measured) : { failures: ["missing scripts/structure-budget.json"], improvements: [] };

    const hotspotLog = git(root, ["log", `--since=${hotspotDays}.days`, "--no-merges", "--format=@@COMMIT@@\t%H\t%ad\t%s", "--date=short", "--name-only"], { allowFailure: true }) || "";
    const hotspotCommits = parseGitLogCommits(hotspotLog);
    const hotspots = computeFixHotspots(root, hotspotCommits, 10);

    let reworkRange = `--since=${reworkDays}.days`;
    let reworkRangeArgs = [`--since=${reworkDays}.days`];
    let sinceShaFallback = false;
    if (sinceSha) {
        if (git(root, ["cat-file", "-e", `${sinceSha}^{commit}`], { allowFailure: true }) !== null) {
            reworkRange = `${sinceSha}..HEAD`;
            reworkRangeArgs = [`${sinceSha}..HEAD`];
        } else {
            sinceShaFallback = true;
        }
    }
    const reworkLog = git(root, ["log", ...reworkRangeArgs, "--no-merges", "--format=@@COMMIT@@\t%H\t%ad\t%s", "--date=short", "--name-only"], { allowFailure: true }) || "";
    const rework = {
        range: reworkRange,
        sinceShaFallback,
        ...analyzeReworkWindow(parseGitLogCommits(reworkLog)),
    };

    const blindSpotLargeFiles = scanBlindSpotLargeFiles(root);
    const frontend = scanFrontendOrphansAndDeps(root);
    const docs = scanDocsFreshness(root);
    const deadcode = {
        ...scanDeadcodeBaselineSummary(root),
        liveCheckOutput: null,
        liveCheckOk: null,
    };
    if (runDeadcode) {
        try {
            deadcode.liveCheckOutput = execFileSync(process.execPath, [join(root, "scripts/deadcode-budget.mjs")], {
                cwd: root,
                encoding: "utf8",
                timeout: 10 * 60 * 1000,
            }).trim();
            deadcode.liveCheckOk = true;
        } catch (error) {
            deadcode.liveCheckOutput = `${error.stdout || ""}\n${error.stderr || error.message}`.trim();
            deadcode.liveCheckOk = false;
        }
    }

    const gitHygiene = scanWorkspaceGitHygiene(root);

    return {
        scannedAt: new Date().toISOString(),
        headSha,
        hotspotDays,
        reworkDays,
        budget: {
            failures: budget.failures,
            improvements: budget.improvements,
            current: {
                appLines: measured.appLines,
                handlersUsingAppService: measured.handlersUsingAppService,
                sourceTextTests: measured.sourceTextTests,
                cssImportantCount: measured.cssImportantCount,
                tailwindImportantCount: measured.tailwindImportantCount,
                legacyLargeFilesCount: measured.legacyLargeFiles.length,
            },
        },
        blindSpotLargeFiles,
        hotspots,
        rework,
        frontend,
        docs,
        deadcode,
        gitHygiene,
    };
}

export function formatTextReport(report) {
    const lines = [];
    lines.push(`=== BeefTV 仓库卫生巡检 (${report.headSha.slice(0, 8) || "no-git"}) ===`);

    lines.push("\n[1] 结构门禁与盲区");
    if (report.budget.failures.length) {
        for (const f of report.budget.failures) lines.push(`  ! 违规: ${f}`);
    } else {
        lines.push("  OK 结构门禁通过");
    }
    for (const imp of report.budget.improvements) lines.push(`  + 可收紧: ${imp}`);
    if (report.blindSpotLargeFiles.length) {
        for (const item of report.blindSpotLargeFiles) lines.push(`  ~ 扫描盲区超千行: ${item.file} (${item.lines} 行)`);
    }

    lines.push(`\n[2] 近 ${report.hotspotDays} 天高频返工热点 (fix次数 × 行数 Top 8)`);
    for (const h of report.hotspots.slice(0, 8)) {
        const tag = h.nearLimit ? " [逼近千行]" : "";
        lines.push(`  ${String(h.score).padStart(5)} | fix=${h.fixCount} lines=${String(h.lines).padStart(4)} | ${h.file}${tag}`);
    }

    const fallbackNote = report.rework.sinceShaFallback ? "，游标不可达已回退" : "";
    lines.push(`\n[3] 返工复盘窗口 (${report.rework.range}${fallbackNote}，共 ${report.rework.commitCount} 提交 / ${report.rework.fixCommitCount} fix)`);
    if (report.rework.repeatedFixFiles.length) {
        for (const rf of report.rework.repeatedFixFiles.slice(0, 6)) {
            lines.push(`  - ${rf.file} (${rf.fixCount} 次 fix: ${rf.commits.map((c) => c.sha).join(", ")})`);
        }
    } else {
        lines.push("  无重复修复达到 2 次的文件");
    }

    lines.push(`\n[4] 前端孤立文件与未用依赖 (peer 解析: ${report.frontend.peerResolution})`);
    lines.push(`  未达文件: ${report.frontend.unreachableCount} 个（零测试引用 ${report.frontend.zeroTestRefs.length} / 仅测试引用 ${report.frontend.testOnlyRefs.length}）`);
    if (report.frontend.unusedDeps.length) {
        lines.push(`  疑似未用依赖: ${report.frontend.unusedDeps.join(", ")}`);
    }

    lines.push("\n[5] 核心文档新鲜度");
    for (const d of report.docs) {
        const mark = d.stale ? " [可能过期]" : "";
        lines.push(`  - ${d.doc}: 更新于 ${d.lastUpdated} (${d.ageDays} 天前，期间代码 ${d.commitsSinceDoc} 次提交)${mark}`);
    }

    lines.push(`\n[6] Go 死代码基线与工作区卫生`);
    lines.push(`  deadcode-baseline: ${report.deadcode.total} 项 (${report.deadcode.topPackages.slice(0, 4).map((p) => `${p.pkg}:${p.count}`).join(", ")})`);
    if (report.deadcode.liveCheckOutput) {
        lines.push(`  实时 deadcode 检查: ${report.deadcode.liveCheckOk ? "通过" : "失败"}`);
        for (const l of report.deadcode.liveCheckOutput.split("\n")) lines.push(`    ${l}`);
    }
    lines.push(`  活跃 worktree: ${report.gitHygiene.activeWorktreeCount}，已合入超 14 天可清 worktree: ${report.gitHygiene.staleMergedWorktrees.length}，已合入本地分支: ${report.gitHygiene.mergedLocalBranches.length}`);
    return lines.join("\n");
}

function parsePositiveInt(raw, fallback) {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseArgs(argv) {
    const opts = {
        root: join(dirname(fileURLToPath(import.meta.url)), ".."),
        hotspotDays: DEFAULT_HOTSPOT_DAYS,
        reworkDays: DEFAULT_REWORK_DAYS,
        sinceSha: "",
        json: false,
        runDeadcode: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--json") opts.json = true;
        else if (arg === "--deadcode") opts.runDeadcode = true;
        else if (arg === "--root" && argv[i + 1]) opts.root = resolve(argv[++i]);
        else if (arg === "--days" && argv[i + 1]) opts.hotspotDays = parsePositiveInt(argv[++i], DEFAULT_HOTSPOT_DAYS);
        else if (arg === "--rework-days" && argv[i + 1]) opts.reworkDays = parsePositiveInt(argv[++i], DEFAULT_REWORK_DAYS);
        else if (arg === "--since-sha" && argv[i + 1]) opts.sinceSha = argv[++i];
    }
    return opts;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    const report = runScan(opts);
    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(formatTextReport(report));
    }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
    main();
}
