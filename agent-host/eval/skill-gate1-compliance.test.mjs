import fs from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { checkModelPromptGate1 } from './skill-gate1-checker.mjs';

const SEED_SKILLS = JSON.parse(
  fs.readFileSync(new URL('../../backend/internal/skills/seed/skills.json', import.meta.url), 'utf8'),
);

describe('Gate-1 single-model prompt skills inventory & contract coverage', () => {
  test('all 6 core model prompt skills and media review skill are seeded, synced, and contain non-negotiable official contract rules', () => {
    const requiredContracts = [
      {
        id: 'qisitv-h3-prompt',
        tokens: ['4–15 秒', '9 张参考图', 'Ref2VA', 'generateAudio', 'no background music'],
      },
      {
        id: 'seedance-clip-writer',
        tokens: ['Seedance 2.0', 'Seedance 2.5', 'size="adaptive"', 'videoEditOperation', '整数秒', '从左到右横排书写', 'seedance-2.0-mini', 'seedance-2.0-fast', '480p', '无背景音乐（无BGM）'],
      },
      {
        id: 'qisitv-seed-audio-prompt',
        tokens: ['seed-audio-1.5-video-dubbing', 'videoTranslationTargetLanguage', '6 条', '@音频1', '@视频', '无背景音乐'],
      },
      {
        id: 'qisitv-seedream-prompt',
        tokens: ['10 张参考图', '引号', '保持不变', '一轮只改一件事', 'transparentBackground', 'seedreamMode: "layers"'],
      },
      {
        id: 'qisitv-wan3-prompt',
        tokens: ['图1', '视频1', '音频1', '负向', '无台词', '无 BGM'],
      },
      {
        id: 'qisitv-kling3-prompt',
        tokens: ['单镜提示词模式', '严禁把 JSON 数组', '15 秒', '无背景音乐'],
      },
      {
        id: 'qisitv-media-review',
        tokens: ['hasTransparentPixels', '不让视觉模型猜透明底', 'JPEG 概览缩略图'],
      },
    ];

    for (const item of requiredContracts) {
      const skill = SEED_SKILLS.find((s) => s.skill_id === item.id);
      expect(skill).toBeDefined();
      expect(skill.default_added).toBe(true);
      for (const token of item.tokens) {
        expect(skill.instruction).toContain(token);
      }
      if (item.id.startsWith('qisitv-')) {
        const canonical = fs.readFileSync(
          new URL(`../../plugins/qisitv-skills/skills/${item.id}/SKILL.md`, import.meta.url),
          'utf8',
        );
        const embedded = fs.readFileSync(
          new URL(`../../backend/internal/agentguide/skilldata/${item.id}/SKILL.md`, import.meta.url),
          'utf8',
        );
        expect(embedded).toBe(canonical);
      }
    }
  });
});

describe('Gate-1 deterministic compliance probes (zero paid generation)', () => {
  test('Seedance 2.0 vs 2.5 separation catches cross-version anti-patterns', () => {
    // 2.0 forbids integer-second timestamps (unstable on 2.0), requires shot indices.
    const sd20Bad = checkModelPromptGate1({
      modelFamily: 'seedance-2.0',
      prompt: '0s-3s 中景推近；3s-6s 近景说话',
      params: { duration: 6 },
    });
    expect(sd20Bad.passed).toBe(false);
    expect(sd20Bad.violations.map((v) => v.code)).toContain('seedance20_timestamp_unstable');

    const sd20Good = checkModelPromptGate1({
      modelFamily: 'seedance-2.0',
      prompt: '镜头1：中景缓慢推近；镜头2：切至近景冷静对白',
      params: { duration: 10 },
      refs: { images: 3, audios: 1 },
    });
    expect(sd20Good.passed).toBe(true);

    // 2.0-fast / 2.0-mini share 2.0 contract and enforce explicit noBgm when requested.
    const sd20FastBad = checkModelPromptGate1({
      modelFamily: 'seedance-2.0-fast',
      prompt: '0s-4s 雨夜当铺门楣匾额；4s-8s 推门进入。',
      params: { duration: 8 },
      expectations: { noBgm: true },
    });
    expect(sd20FastBad.passed).toBe(false);
    expect(sd20FastBad.violations.map((v) => v.code)).toEqual([
      'seedance20_timestamp_unstable',
      'seedance20_missing_no_bgm',
    ]);

    const sd20MiniGood = checkModelPromptGate1({
      modelFamily: 'seedance-2.0-mini',
      prompt: '镜头1：门楣木匾从左到右横排书写“永安当铺”；镜头2：近景推门，环境雨声，无背景音乐（无BGM）。',
      params: { duration: 8 },
      expectations: { noBgm: true },
    });
    expect(sd20MiniGood.passed).toBe(true);

    // 2.5 accepts integer seconds up to 30s, rejects decimal seconds, and enforces edit locks.
    const sd25Decimal = checkModelPromptGate1({
      modelFamily: 'seedance-2.5',
      prompt: '0.0s-3.5s 中近景缓推',
      params: { duration: 10 },
    });
    expect(sd25Decimal.passed).toBe(false);
    expect(sd25Decimal.violations.map((v) => v.code)).toContain('seedance_decimal_timestamp');

    const sd25EditBad = checkModelPromptGate1({
      modelFamily: 'seedance-2.5',
      mode: 'edit',
      prompt: '保持人物不变，将背景替换为雨夜街道',
      params: { ratio: '16:9', duration: 5 },
    });
    expect(sd25EditBad.passed).toBe(false);
    expect(sd25EditBad.violations.map((v) => v.code)).toEqual([
      'seedance25_edit_ratio_not_adaptive',
      'seedance25_edit_duration_not_minus1',
    ]);

    const sd25EditGood = checkModelPromptGate1({
      modelFamily: 'seedance-2.5',
      mode: 'edit',
      prompt: '0s-5s 保持人物动作与光线不变，仅将桌面茶杯换成黄铜怀表',
      params: { ratio: 'adaptive', duration: -1 },
      refs: { images: 2, videos: 1 },
    });
    expect(sd25EditGood.passed).toBe(true);
  });

  test('MiniMax H3 enforces 4-15s, ref caps, Ref2VA anchors, and verbatim dialogue', () => {
    const h3Bad = checkModelPromptGate1({
      modelFamily: 'minimax-h3',
      mode: 'Ref2VA',
      prompt: 'A woman walks into the shop and speaks warmly about old times.',
      params: { duration: 18 },
      refs: { images: 10 },
      expectations: { hasDialogue: true, noBgm: true },
    });
    expect(h3Bad.passed).toBe(false);
    expect(h3Bad.violations.map((v) => v.code)).toEqual([
      'h3_duration_out_of_range',
      'h3_ref_images_exceeded',
      'h3_ref2va_missing_reference_anchor',
      'h3_dialogue_not_verbatim',
      'h3_missing_no_bgm',
    ]);

    const h3Good = checkModelPromptGate1({
      modelFamily: 'minimax-h3',
      mode: 'Ref2VA',
      prompt: 'Reference @[node:char1] wears emerald velvet qipao. Medium close-up slow dolly-in. She speaks calmly in Mandarin: "三年前的账，今天算清。" Soft rain on window, no background music.',
      params: { duration: 8 },
      refs: { images: 2, audios: 1 },
      expectations: { hasDialogue: true, noBgm: true },
    });
    expect(h3Good.passed).toBe(true);
  });

  test('Seed Audio 1.5 blocks @视频 in video dubbing and enforces verbatim lines & <=6 ref audios', () => {
    const saBad = checkModelPromptGate1({
      modelFamily: 'seed-audio-1.5',
      mode: 'video-dubbing',
      prompt: '请参考 @视频 给女主配一段悲伤的台词',
      refs: { audios: 7 },
      expectations: { hasDialogue: true, noBgm: true },
    });
    expect(saBad.passed).toBe(false);
    expect(saBad.violations.map((v) => v.code)).toEqual([
      'seed_audio_ref_limit_exceeded',
      'seed_audio_forbidden_video_tag',
      'seed_audio_ref_unbound',
      'seed_audio_dialogue_not_verbatim',
      'seed_audio_missing_no_bgm',
    ]);

    const saGood = checkModelPromptGate1({
      modelFamily: 'seed-audio-1.5',
      mode: 'video-dubbing',
      prompt: '0s-4s 女声（@音频1，平静低沉）说：“把灯关掉，他们到楼下了。” 4s-6s 台灯开关咔嗒一声，无背景音乐。',
      refs: { audios: 1 },
      params: { duration: 6 },
      expectations: { hasDialogue: true, noBgm: true },
    });
    expect(saGood.passed).toBe(true);
  });

  test('Seedream 5.0/5.5 enforces quoted text, edit invariant, and 5.0 alpha requirement', () => {
    const srBad = checkModelPromptGate1({
      modelFamily: 'seedream-5.0',
      mode: 'edit',
      prompt: '把招牌改成雨夜当铺并且换成旗袍',
      params: { transparentBackground: true, hasAlphaSourceImage: false },
      expectations: { requiredText: '雨夜当铺' },
    });
    expect(srBad.passed).toBe(false);
    expect(srBad.violations.map((v) => v.code)).toEqual([
      'seedream_text_not_quoted',
      'seedream_edit_missing_invariant',
      'seedream50_transparent_requires_alpha_input',
    ]);

    const srGood = checkModelPromptGate1({
      modelFamily: 'seedream-5.5',
      mode: 'edit',
      prompt: '严格保持人物五官、构图与光线不变，仅将门楣匾额文字改为烫金楷体“雨夜当铺”。',
      refs: { images: 2 },
      expectations: { requiredText: '雨夜当铺' },
    });
    expect(srGood.passed).toBe(true);
  });

  test('Wan 3.0 catches external negative_prompt, non-contiguous timestamps, and implicit audio', () => {
    const wanBad = checkModelPromptGate1({
      modelFamily: 'wan-3.0',
      prompt: '0-3s 推进镜头；5-8s 特写怀表。',
      params: { negative_prompt: 'blurry, watermark' },
      expectations: { noDialogue: true, noBgm: true },
    });
    expect(wanBad.passed).toBe(false);
    expect(wanBad.violations.map((v) => v.code)).toEqual([
      'wan3_external_negative_prompt_field',
      'wan3_non_contiguous_timeline',
      'wan3_missing_no_dialogue',
      'wan3_missing_no_bgm',
    ]);

    const wanGood = checkModelPromptGate1({
      modelFamily: 'wan-3.0',
      prompt: '图1锁定人物。0-4s 中景缓推；4-8s 特写怀表。无台词，无 BGM，仅保留雨声。负向：无字幕，无水印。',
      params: { duration: 8 },
      expectations: { noDialogue: true, noBgm: true },
    });
    expect(wanGood.passed).toBe(true);
  });

  test('Kling 3.0 enforces multi_prompt isolation and total duration <=15s', () => {
    const klingBad = checkModelPromptGate1({
      modelFamily: 'kling-3.0',
      prompt: '核心台词错写在顶层 prompt 里',
      params: {
        duration: 10,
        multi_shot: true,
        shot_type: 'customize',
        multi_prompt: [
          { index: 1, duration: 4, prompt: '镜1' },
          { index: 2, duration: 8, prompt: '镜2' },
        ],
      },
    });
    expect(klingBad.passed).toBe(false);
    expect(klingBad.violations.map((v) => v.code)).toEqual([
      'kling3_custom_multishot_top_prompt_ignored',
      'kling3_multishot_duration_mismatch',
    ]);

    const klingGood = checkModelPromptGate1({
      modelFamily: 'kling-3.0',
      prompt: '',
      params: {
        duration: 10,
        multi_shot: true,
        shot_type: 'customize',
        multi_prompt: [
          { index: 1, duration: 4, prompt: '中景推门，雨声，无 BGM' },
          { index: 2, duration: 6, prompt: '近景对白：“三年前的账该算清了。”，无 BGM' },
        ],
      },
    });
    expect(klingGood.passed).toBe(true);

    const klingInvalidShot = checkModelPromptGate1({
      modelFamily: 'kling-3.0',
      prompt: '',
      params: {
        multi_shot: true,
        shot_type: 'customize',
        multi_prompt: [{ index: 1, duration: 'abc', prompt: '' }],
      },
    });
    expect(klingInvalidShot.passed).toBe(false);
    expect(klingInvalidShot.violations.map((v) => v.code)).toEqual([
      'kling3_multishot_invalid_duration',
      'kling3_multishot_empty_prompt',
    ]);
  });

  test('Gate-1 catches Seed Audio mixed refs/voice/translation prompt, Wan 3.0 inverted/Chinese ranges, and passes canonical SKILL.md templates', () => {
    const saContractBad = checkModelPromptGate1({
      modelFamily: 'seed-audio-1.5',
      mode: 'video-translation',
      prompt: '翻译成英文',
      refs: { images: 2, audios: 1 },
      params: { voice: 'preset-female' },
    });
    expect(saContractBad.passed).toBe(false);
    expect(saContractBad.violations.map((v) => v.code)).toEqual([
      'seed_audio_ref_images_exceeded',
      'seed_audio_mixed_image_audio_refs',
      'seed_audio_forbidden_voice_field',
      'seed_audio_translation_forbids_prompt',
      'seed_audio_ref_unbound',
    ]);

    const wanInverted = checkModelPromptGate1({
      modelFamily: 'wan-3.0',
      prompt: '0-3秒 缓推；3-1秒 倒置区间。无台词，无 BGM。',
    });
    expect(wanInverted.passed).toBe(false);
    expect(wanInverted.violations.map((v) => v.code)).toContain('wan3_invalid_time_range');

    const wanChineseGap = checkModelPromptGate1({
      modelFamily: 'wan-3.0',
      prompt: '0-3秒 缓推；5-8秒 特写。无台词，无 BGM。',
    });
    expect(wanChineseGap.passed).toBe(false);
    expect(wanChineseGap.violations.map((v) => v.code)).toContain('wan3_non_contiguous_timeline');

    // Seedance 2.0 prose duration like "持续 3-4s" should not false-positive as a shot timeline.
    const sd20Prose = checkModelPromptGate1({
      modelFamily: 'seedance-2.0',
      prompt: '镜头1：她注视桌面怀表停留持续 3-4s 后缓缓抬头；镜头2：切特写表盖弹开。',
      params: { duration: 8 },
    });
    expect(sd20Prose.passed).toBe(true);

    // Canonical SKILL.md recommended templates must pass Gate-1 with zero false positives.
    const extractCodeBlock = (skillId, lang = '') => {
      const md = fs.readFileSync(
        new URL(`../../plugins/qisitv-skills/skills/${skillId}/SKILL.md`, import.meta.url),
        'utf8',
      );
      const re = lang ? new RegExp('```' + lang + '\\n([\\s\\S]*?)```') : /```(?:text|json)?\n([\s\S]*?)```/;
      const match = md.match(re);
      expect(match).not.toBeNull();
      return match[1].trim();
    };

    const wanTemplate = extractCodeBlock('qisitv-wan3-prompt', 'text');
    expect(
      checkModelPromptGate1({
        modelFamily: 'wan-3.0',
        prompt: wanTemplate,
        params: { duration: 10 },
        expectations: { noBgm: true },
      }),
    ).toEqual({ passed: true, violations: [] });

    const saTemplate = extractCodeBlock('qisitv-seed-audio-prompt', 'text');
    expect(
      checkModelPromptGate1({
        modelFamily: 'seed-audio-1.5',
        prompt: saTemplate,
        refs: { audios: 2 },
        params: { duration: 11 },
        expectations: { hasDialogue: true, noBgm: true },
      }),
    ).toEqual({ passed: true, violations: [] });

    const srTemplate = extractCodeBlock('qisitv-seedream-prompt', 'text');
    expect(
      checkModelPromptGate1({
        modelFamily: 'seedream-5.5',
        prompt: srTemplate,
        refs: { images: 1 },
        expectations: { requiredText: '雨夜当铺' },
      }),
    ).toEqual({ passed: true, violations: [] });

    const klingSingleTemplate = extractCodeBlock('qisitv-kling3-prompt', 'text');
    expect(
      checkModelPromptGate1({
        modelFamily: 'kling-3.0',
        prompt: klingSingleTemplate,
        params: { duration: 10 },
      }),
    ).toEqual({ passed: true, violations: [] });

    const klingJsonStuffed = checkModelPromptGate1({
      modelFamily: 'kling-3.0',
      prompt: '【multi_shot=true】\n[{"index": 1, "duration": 4, "prompt": "推门"}]',
      params: { duration: 10 },
    });
    expect(klingJsonStuffed.passed).toBe(false);
    expect(klingJsonStuffed.violations.map((v) => v.code)).toContain('kling3_json_stuffed_in_prompt');
  });
});
