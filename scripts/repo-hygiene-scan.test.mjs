import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
    analyzeReworkWindow,
    computeFixHotspots,
    formatTextReport,
    parseGitLogCommits,
    runScan,
    scanBlindSpotLargeFiles,
    scanDeadcodeBaselineSummary,
    scanFrontendOrphansAndDeps,
    scanWorkspaceGitHygiene,
} from "./repo-hygiene-scan.mjs";

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
}

test("scanBlindSpotLargeFiles catches >1000 line backend/cmd and top-level plugin-packages scripts", () => {
    const dir = mkdtempSync(join(tmpdir(), "hygiene-blindspot-"));
    try {
        writeFiles(dir, {
            "backend/cmd/beeftv/main.go": "package main\n".repeat(1005),
            "backend/cmd/beeftv/main_test.go": "package main\n".repeat(1200),
            "backend/cmd/small/main.go": "package main\n".repeat(50),
            "plugin-packages/generate-catalog.mjs": "// line\n".repeat(1010),
            "plugin-packages/pkg-a/index.js": "// line\n".repeat(1200),
        });
        const found = scanBlindSpotLargeFiles(dir, 1000);
        assert.deepEqual(
            found.map((x) => x.file),
            ["plugin-packages/generate-catalog.mjs", "backend/cmd/beeftv/main.go"],
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("parseGitLogCommits + computeFixHotspots + analyzeReworkWindow rank churn and rework accurately", () => {
    const dir = mkdtempSync(join(tmpdir(), "hygiene-hotspots-"));
    try {
        writeFiles(dir, {
            "agent-host/server.mjs": "export const x = 1;\n".repeat(920),
            "web/src/lib/err.ts": "export const e = 1;\n".repeat(100),
            "web/src/lib/err.test.ts": "test\n".repeat(500),
        });
        const log = [
            "@@COMMIT@@\taaaaaaa1\t2026-11-28\tfix(agent): retry timeout",
            "agent-host/server.mjs",
            "web/src/lib/err.test.ts",
            "@@COMMIT@@\taaaaaaa2\t2026-11-28\tfix(agent): handle stream abort",
            "agent-host/server.mjs",
            "web/src/lib/err.ts",
            "@@COMMIT@@\taaaaaaa3\t2026-11-28\tfix(agent): guard disconnect",
            "agent-host/server.mjs",
            "@@COMMIT@@\taaaaaaa4\t2026-11-27\tfeat(web): new panel",
            "web/src/lib/err.ts",
        ].join("\n");

        const commits = parseGitLogCommits(log);
        assert.equal(commits.length, 4);

        const hotspots = computeFixHotspots(dir, commits, 5);
        assert.equal(hotspots.length, 2);
        assert.equal(hotspots[0].file, "agent-host/server.mjs");
        assert.equal(hotspots[0].fixCount, 3);
        assert.equal(hotspots[0].score, 3 * 920);
        assert.equal(hotspots[0].nearLimit, true);
        assert.equal(hotspots[1].file, "web/src/lib/err.ts");
        assert.equal(hotspots[1].touchCount, 2);

        const rework = analyzeReworkWindow(commits, 2);
        assert.equal(rework.fixCommitCount, 3);
        assert.equal(rework.repeatedFixFiles.length, 1);
        assert.equal(rework.repeatedFixFiles[0].file, "agent-host/server.mjs");
        assert.equal(rework.sameDayClusters.length, 1);
        assert.equal(rework.sameDayClusters[0].scope, "agent");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("scanFrontendOrphansAndDeps distinguishes live files, test-only orphans, zero-ref orphans, and peer deps", () => {
    const dir = mkdtempSync(join(tmpdir(), "hygiene-web-"));
    try {
        writeFiles(dir, {
            "web/src/main.tsx": 'import "./used";\nimport "react";\n',
            "web/src/used.ts": "export const ok = true;\n",
            "web/src/test-only-orphan.ts": "export const legacy = 1;\n",
            "web/src/dead-orphan.ts": "export const dead = 1;\n",
            "web/test/legacy.test.ts": 'import { legacy } from "../src/test-only-orphan";\n',
            "web/package.json": JSON.stringify({
                dependencies: {
                    react: "^19.0.0",
                    "peer-needed": "^1.0.0",
                    "truly-unused": "^1.0.0",
                },
            }),
            "web/node_modules/react/package.json": JSON.stringify({
                peerDependencies: { "peer-needed": "^1.0.0" },
            }),
        });

        const res = scanFrontendOrphansAndDeps(dir);
        assert.equal(res.unreachableCount, 2);
        assert.deepEqual(res.zeroTestRefs.map((x) => x.file), ["web/src/dead-orphan.ts"]);
        assert.deepEqual(res.testOnlyRefs.map((x) => x.file), ["web/src/test-only-orphan.ts"]);
        assert.equal(res.peerResolution, "node_modules");
        assert.deepEqual(res.unusedDeps, ["truly-unused"]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("scanDeadcodeBaselineSummary aggregates entries by package", () => {
    const dir = mkdtempSync(join(tmpdir(), "hygiene-deadcode-"));
    try {
        writeFiles(dir, {
            "scripts/deadcode-baseline.txt": [
                "internal/app.foo",
                "internal/app.bar",
                "internal/generation.baz",
            ].join("\n") + "\n",
        });
        const summary = scanDeadcodeBaselineSummary(dir);
        assert.equal(summary.total, 3);
        assert.deepEqual(summary.topPackages, [
            { pkg: "internal/app", count: 2 },
            { pkg: "internal/generation", count: 1 },
        ]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("scanWorkspaceGitHygiene excludes active checked-out branches and formats custom hotspotDays + fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "hygiene-git-"));
    try {
        const gitRun = (...args) =>
            execFileSync("git", args, {
                cwd: dir,
                encoding: "utf8",
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: "Test",
                    GIT_AUTHOR_EMAIL: "test@example.com",
                    GIT_COMMITTER_NAME: "Test",
                    GIT_COMMITTER_EMAIL: "test@example.com",
                },
            });
        gitRun("init", "-b", "main");
        writeFiles(dir, { "README.md": "hello\n" });
        gitRun("add", "README.md");
        gitRun("commit", "-m", "chore: init");
        gitRun("branch", "chore/already-merged");
        gitRun("checkout", "-b", "feat/active-work");

        const gitHygiene = scanWorkspaceGitHygiene(dir);
        assert.deepEqual(gitHygiene.mergedLocalBranches, ["chore/already-merged"]);
        assert.equal(gitHygiene.staleMergedWorktrees.length, 0);

        const report = runScan({ root: dir, hotspotDays: 30, reworkDays: 5, sinceSha: "deadbeefbadsha" });
        assert.equal(report.hotspotDays, 30);
        assert.equal(report.reworkDays, 5);
        assert.equal(report.rework.sinceShaFallback, true);
        const text = formatTextReport(report);
        assert.match(text, /近 30 天高频返工热点/);
        assert.match(text, /游标不可达已回退/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
