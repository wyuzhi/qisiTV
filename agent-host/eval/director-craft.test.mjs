import fs from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { SYSTEM_PROMPT } from '../system-prompt.mjs';
import { createSimGo } from './sim-go.mjs';

const SEED_SKILLS = JSON.parse(
  fs.readFileSync(new URL('../../backend/internal/skills/seed/skills.json', import.meta.url), 'utf8'),
);

describe('master-director-infra craft contract', () => {
  test('resident system prompt keeps director routing reflex concise without bloating under 2500 chars', () => {
    expect(SYSTEM_PROMPT.length).toBeLessThanOrEqual(2500);
    expect(SYSTEM_PROMPT).toContain('directorGuidance');
    expect(SYSTEM_PROMPT).toContain('skill_load');
    expect(SYSTEM_PROMPT).toContain('低清试样');
  });

  test('producer orchestrator skill (14811816970252) composes director styles, model prompt skills, and low-res sampling', () => {
    const producer = SEED_SKILLS.find((item) => item.skill_id === '14811816970252');
    expect(producer).toBeDefined();
    expect(producer.default_added).toBe(true);
    for (const token of [
      '## 0. 导演调度器',
      'directorGuidance',
      'productionPolicy',
      'promptWarnings',
      'beeftv-director-styles',
      'ai-drama-reference-art',
      'beeftv-h3-prompt',
      'seedance-clip-writer',
      'beeftv-climax-first',
      'beeftv-media-review',
      'beeftv-timeline-deliver',
      'directorGuidance.sampleResolution',
      '480p',
    ]) {
      expect(producer.instruction).toContain(token);
    }
  });

  test('official beeftv-director-styles skill ships 5 flagship packs + anti-slop checklist and stays synced', () => {
    const stylesSkill = SEED_SKILLS.find((item) => item.skill_id === 'beeftv-director-styles');
    expect(stylesSkill).toBeDefined();
    expect(stylesSkill.default_added).toBe(true);
    expect(stylesSkill.owner_uid).toBe('beeftv-official');

    const canonical = fs.readFileSync(
      new URL('../../plugins/beeftv-skills/skills/beeftv-director-styles/SKILL.md', import.meta.url),
      'utf8',
    );
    const embedded = fs.readFileSync(
      new URL('../../backend/internal/agentguide/skilldata/beeftv-director-styles/SKILL.md', import.meta.url),
      'utf8',
    );
    expect(embedded).toBe(canonical);

    for (const pack of [
      '电影级实拍动作',
      '暗黑奇幻史诗',
      '自然 / 科技硬核纪录',
      '皮克斯风 3D 反转动画',
      '电影感人物微纪录',
      '通用去 AI 味守则',
      '480p',
    ]) {
      expect(stylesSkill.instruction).toContain(pack);
    }
  });

  test('sim-go model.catalog exposes structured directorGuidance matching backend contract', () => {
    const sim = createSimGo();
    const { result } = sim.executeOp('model.catalog', {});
    expect(Array.isArray(result.models)).toBe(true);

    const img = result.models.find((item) => item.kind === 'image');
    const vid = result.models.find((item) => item.kind === 'video');
    const aud = result.models.find((item) => item.kind === 'audio');

    expect(img?.directorGuidance?.recommendedSkillId).toBe('ai-drama-reference-art');
    expect(img?.directorGuidance?.bestFor?.length).toBeGreaterThanOrEqual(2);

    expect(vid?.directorGuidance?.sampleResolution).toBe('480p');
    expect(vid?.directorGuidance?.recommendedSkillId).toBe('seedance-clip-writer');
    expect(vid?.directorGuidance?.role).toBe('primary');
    expect(vid?.directorGuidance?.cautions?.length).toBeGreaterThanOrEqual(1);
    expect(['budget', 'low', 'medium', 'high']).toContain(vid?.directorGuidance?.costTier);

    expect(aud?.directorGuidance?.costTier).toBe('low');
    expect(aud?.directorGuidance?.bestFor?.length).toBeGreaterThanOrEqual(1);
  });

  test('all recommendedSkillId references emitted by directorGuidance resolve to real default-added seed skills', () => {
    const seedIds = new Set(SEED_SKILLS.filter((item) => item.default_added).map((item) => item.skill_id));
    for (const requiredId of [
      'ai-drama-reference-art',
      'beeftv-h3-prompt',
      'beeftv-seed-audio-prompt',
      'beeftv-seedream-prompt',
      'beeftv-wan3-prompt',
      'beeftv-kling3-prompt',
      'seedance-clip-writer',
      'beeftv-director-styles',
      'beeftv-climax-first',
    ]) {
      expect(seedIds.has(requiredId)).toBe(true);
    }
  });
});
