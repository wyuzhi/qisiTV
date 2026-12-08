import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const canvasSource = (file: string) => readFileSync(resolve(import.meta.dir, "../src/pages/canvas", file), "utf8");
const panel = canvasSource("canvas-assistant-sidebar.tsx");
const header = canvasSource("canvas-assistant-header.tsx");

describe("qisiTV native assistant panel contract", () => {
    test("new and historical conversations use the canvas controller and preserve its busy state", () => {
        expect(panel).toContain('aria-label="qisiTV 创作助手"');
        expect(header).toContain('label: "新对话", disabled: sessionsDisabled, onClick: onStartNewSession');
        expect(panel).toContain('const sessionsDisabled = assistant.streaming || assistant.sessionBusy || assistant.compacting || creatingCanvas;');
        expect(panel).toContain('onStartNewSession={() => void assistant.startNewSession()}');
        expect(panel).toContain('onActivateSession={(sessionId) => void assistant.activateSession(sessionId)}');
        expect(header).toContain('onClick: () => onActivateSession(item.sessionId)');
        expect(header).toContain('selectedKeys: sessionId ? [sessionId] : []');
        expect(panel).toContain('onCloseSidebar={() => assistant.setOpen(false)}');
        expect(panel).toContain('onClick={() => void assistant.reloadHistory()}');
        expect(panel).toContain('onStop={() => void assistant.stop()}');
        expect(panel).toContain('canSupplement={assistant.canSupplement}');
        expect(panel).toContain('assistant.streaming && !assistant.canSupplement');
    });

    test("skill picker uses installed versions and reports failures without advertising fake fallbacks", () => {
        expect(panel).toContain('await listAddedSkills()');
        expect(panel).toContain('data.skills.filter(skill => skill.status === 1 && skill.isAdded)');
        expect(panel).toContain('没有读到已安装技能，请重试。');
        expect(canvasSource("canvas-assistant-skill-picker.tsx")).toContain('还没有已安装的技能。');
        expect(canvasSource("use-assistant-draft-templates.ts")).toContain('return { skillId, versionId, contentHash, skillName, version };');
        expect(panel).toContain('!skill.versionId || !/^[a-f0-9]{64}$/i.test(skill.contentHash)');
        expect(panel).toContain('<SkillInstallModal');
        expect(panel).not.toContain('fallbackCards');
        expect(panel).not.toContain('cloud-agent');
    });
});
