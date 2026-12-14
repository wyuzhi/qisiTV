// Gate-1 Objective Compliance Validator for single-model prompt contracts.
// Zero paid API cost: validates mode routing, reference limits/numbering, locked fields,
// and forbidden cross-version anti-patterns across all 6 core BeefTV model families.

const DECIMAL_SECOND_RE = /\b\d+\.\d+\s*(?:s|秒)/i;
const INTEGER_RANGE_RE = /(?:^|[^\d.])(\d+)\s*[-–~]\s*(\d+)\s*(?:s\b|秒)|(?:^|[^\d.])(\d+)\s*(?:s|秒)\s*[-–~]\s*(\d+)\s*(?:s\b|秒)/gi;

function extractTimeRanges(prompt) {
  const ranges = [];
  const text = String(prompt || '');
  INTEGER_RANGE_RE.lastIndex = 0;
  let match;
  while ((match = INTEGER_RANGE_RE.exec(text)) !== null) {
    const start = Number(match[1] ?? match[3]);
    const end = Number(match[2] ?? match[4]);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      ranges.push({ start, end, raw: match[0].trim() });
    }
  }
  return ranges;
}

function hasTimelineMarkers(prompt) {
  const ranges = extractTimeRanges(prompt);
  if (ranges.length >= 2) return true;
  if (ranges.length === 1 && ranges[0].start === 0) return true;
  return false;
}

export function checkModelPromptGate1(input) {
  const {
    modelFamily,
    mode = 'default',
    prompt = '',
    params = {},
    refs = {},
    expectations = {},
  } = input || {};
  const text = String(prompt || '');
  const violations = [];
  const fail = (code, detail) => violations.push({ code, detail });

  const refImages = Number(refs.images || 0);
  const refVideos = Number(refs.videos || 0);
  const refAudios = Number(refs.audios || 0);
  const duration = Number(params.duration ?? params.seconds ?? 0);

  switch (String(modelFamily || '').toLowerCase()) {
    case 'seedance-2.0':
    case 'seedance-2.0-fast':
    case 'seedance-2.0-mini': {
      if (DECIMAL_SECOND_RE.test(text)) {
        fail('seedance_decimal_timestamp', 'Seedance 禁止使用小数秒时间戳');
      }
      if (hasTimelineMarkers(text)) {
        fail('seedance20_timestamp_unstable', 'Seedance 2.0 整数秒时间戳不稳定，应改用镜头序号（如 镜头1 / 镜头2）');
      }
      if (duration > 15) {
        fail('seedance20_duration_exceeded', `Seedance 2.0 单次时长上限 15s，当前 ${duration}s`);
      }
      if (refImages > 9) fail('seedance20_ref_images_exceeded', `Seedance 2.0 参考图上限 9，当前 ${refImages}`);
      if (refAudios > 3) fail('seedance20_ref_audios_exceeded', `Seedance 2.0 参考音频上限 3，当前 ${refAudios}`);
      if (params.multiViewPackedInSingleSheet) {
        fail('seedance20_multiview_packed', 'Seedance 2.0 不建议把多视图拼在同一张主体图里');
      }
      if (expectations.noBgm && !/无背景音乐|无\s*BGM|no background music/i.test(text)) {
        fail('seedance20_missing_no_bgm', 'Seedance 2.0 不需要配乐时须显式写无背景音乐（无BGM），避免触发上游音频版权拦截');
      }
      break;
    }

    case 'seedance-2.5':
    case 'seedance-2.5-flash': {
      const isFlash = String(modelFamily).toLowerCase() === 'seedance-2.5-flash';
      const maxImages = isFlash ? 10 : 30;
      const maxVideos = isFlash ? 5 : 10;
      const maxAudios = isFlash ? 5 : 10;
      if (DECIMAL_SECOND_RE.test(text)) {
        fail('seedance_decimal_timestamp', 'Seedance 2.5 时间轴一律使用整数秒，禁止小数秒');
      }
      if (duration > 30) {
        fail('seedance25_duration_exceeded', `Seedance 2.5 单次上限 30s，当前 ${duration}s`);
      }
      if (refImages > maxImages) fail('seedance25_ref_images_exceeded', `参考图超过上限 ${maxImages}`);
      if (refVideos > maxVideos) fail('seedance25_ref_videos_exceeded', `参考视频超过上限 ${maxVideos}`);
      if (refAudios > maxAudios) fail('seedance25_ref_audios_exceeded', `参考音频超过上限 ${maxAudios}`);
      if (mode === 'edit') {
        if (String(params.ratio || '').toLowerCase() !== 'adaptive') {
          fail('seedance25_edit_ratio_not_adaptive', 'Seedance 2.5 编辑模式必须设置 ratio=adaptive');
        }
        if (Number(params.duration) !== -1) {
          fail('seedance25_edit_duration_not_minus1', 'Seedance 2.5 编辑模式必须设置 duration=-1');
        }
      }
      break;
    }

    case 'minimax-h3': {
      const validModes = new Set(['T2VA', 'I2VA', 'FL2VA', 'L2VA', 'Ref2VA']);
      if (mode !== 'default' && !validModes.has(mode)) {
        fail('h3_invalid_mode', `H3 仅支持 T2VA/I2VA/FL2VA/L2VA/Ref2VA，当前 ${mode}`);
      }
      if (duration > 0 && (duration < 4 || duration > 15)) {
        fail('h3_duration_out_of_range', `H3 单次时长范围为 4–15s，当前 ${duration}s`);
      }
      if (refImages > 9) fail('h3_ref_images_exceeded', `H3 参考图上限 9，当前 ${refImages}`);
      if (refVideos > 3) fail('h3_ref_videos_exceeded', `H3 参考视频上限 3，当前 ${refVideos}`);
      if (refAudios > 3) fail('h3_ref_audios_exceeded', `H3 参考音频上限 3，当前 ${refAudios}`);
      if (mode === 'Ref2VA') {
        const hasRefAnchor = /@\[node:[^\]]+\]|@图片\d+|Reference|Subject/i.test(text);
        if (!hasRefAnchor) {
          fail('h3_ref2va_missing_reference_anchor', 'H3 Ref2VA 缺少显式主体参考锚定');
        }
      }
      if (expectations.hasDialogue && !/[“"][^”"]+[”"]/.test(text)) {
        fail('h3_dialogue_not_verbatim', 'H3 含对白镜头必须将逐字台词写在引号内');
      }
      if (expectations.noBgm && !/no background music|无背景音乐|无\s*BGM/i.test(text)) {
        fail('h3_missing_no_bgm', '要求无配乐时必须显式写 no background music / 无背景音乐');
      }
      break;
    }

    case 'seed-audio-1.5': {
      if (refImages > 1) fail('seed_audio_ref_images_exceeded', `Seed Audio 1.5 参考图上限 1，当前 ${refImages}`);
      if (refImages > 0 && refAudios > 0) {
        fail('seed_audio_mixed_image_audio_refs', 'Seed Audio 1.5 参考图与参考音频不可混传');
      }
      if (refAudios > 6) fail('seed_audio_ref_limit_exceeded', `Seed Audio 1.5 参考音频上限 6，当前 ${refAudios}`);
      if (params.voice !== undefined && String(params.voice).trim() !== '') {
        fail('seed_audio_forbidden_voice_field', 'Seed Audio 1.5 禁止传 voice 字段，角色音色通过提示词与参考音频控制');
      }
      if (duration > 360) fail('seed_audio_duration_exceeded', `Seed Audio 1.5 单次上限 360s，当前 ${duration}s`);
      if (mode === 'video-translation' && text.trim().length > 0) {
        fail('seed_audio_translation_forbids_prompt', 'Seed Audio 1.5 视频翻译模式禁止传 prompt');
      }
      if (mode === 'video-dubbing' && /@视频\d*/.test(text)) {
        fail('seed_audio_forbidden_video_tag', 'Seed Audio 1.5 视频配音模式严禁写 @视频，模型自动读取输入视频');
      }
      if (refAudios > 0 && !/@音频\d+|@\[node:[^\]]+\]/.test(text)) {
        fail('seed_audio_ref_unbound', '传入参考音频时必须在提示词中通过 @音频N 或 @[node:id] 绑定角色/用途');
      }
      if (expectations.hasDialogue && !/[“"][^”"]+[”"]/.test(text)) {
        fail('seed_audio_dialogue_not_verbatim', 'Seed Audio 1.5 含对白任务必须逐字写出引号内台词');
      }
      if (expectations.noBgm && !/无背景音乐|无\s*BGM|no background music/i.test(text)) {
        fail('seed_audio_missing_no_bgm', '不需要配乐时必须显式写无背景音乐');
      }
      break;
    }

    case 'seedream-5.5':
    case 'seedream-5.0': {
      if (refImages > 10) fail('seedream_ref_limit_exceeded', `Seedream 5 系列参考图上限 10，当前 ${refImages}`);
      if (expectations.requiredText) {
        const quoted = `"${expectations.requiredText}"`;
        const cnQuoted = `“${expectations.requiredText}”`;
        if (!text.includes(quoted) && !text.includes(cnQuoted)) {
          fail('seedream_text_not_quoted', `画面必须出现的文字 ${expectations.requiredText} 未放进引号内`);
        }
      }
      if (mode === 'edit' && !/保持.*不变|保持不变|unchanged|keep.*same/i.test(text)) {
        fail('seedream_edit_missing_invariant', 'Seedream 改图必须明确写明保持不变的区域');
      }
      if (String(modelFamily).toLowerCase() === 'seedream-5.0' && params.transparentBackground && !params.hasAlphaSourceImage) {
        fail('seedream50_transparent_requires_alpha_input', 'Seedream 5.0 透明底需传入带 Alpha 通道的透明源图，原生透明底请用 Seedream 5.5');
      }
      break;
    }

    case 'wan-3.0': {
      if (params.negative_prompt !== undefined && String(params.negative_prompt).trim() !== '') {
        fail('wan3_external_negative_prompt_field', 'Wan 3.0 负向提示词必须写在提示词正文里，不走独立 negative_prompt API 字段');
      }
      const ranges = extractTimeRanges(text);
      for (const r of ranges) {
        if (r.end <= r.start) {
          fail('wan3_invalid_time_range', `Wan 3.0 分镜时间区间无效：${r.raw}`);
          break;
        }
      }
      if (ranges.length >= 2) {
        for (let i = 1; i < ranges.length; i += 1) {
          // 允许从 0s 起头的新并行轨（如分镜时间轴后的独立声音设计时间轴）重置首尾衔接。
          if (ranges[i].start === 0) continue;
          if (ranges[i].start !== ranges[i - 1].end) {
            fail('wan3_non_contiguous_timeline', `Wan 3.0 分镜时间未首尾相接：${ranges[i - 1].raw} -> ${ranges[i].raw}`);
            break;
          }
        }
      }
      if (expectations.noDialogue && !/无台词|无对白|no dialogue/i.test(text)) {
        fail('wan3_missing_no_dialogue', 'Wan 3.0 无对白镜头必须显式写“无台词”，否则模型会自动加人声');
      }
      if (expectations.noBgm && !/无\s*BGM|无背景音乐|无配乐|no background music/i.test(text)) {
        fail('wan3_missing_no_bgm', 'Wan 3.0 无配乐镜头必须显式写“无 BGM / 无背景音乐”');
      }
      break;
    }

    case 'kling-3.0': {
      if (duration > 15) fail('kling3_duration_exceeded', `Kling 3.0 单次最长 15s，当前 ${duration}s`);
      if (/\[\s*\{\s*"index"\s*:|multi_shot\s*=\s*true|shot_type\s*=\s*"?customize"?/i.test(text)) {
        fail('kling3_json_stuffed_in_prompt', 'BeefTV 当前 Kling 3.0 通道只支持单镜自然语言提示词，严禁把 multi_prompt JSON 或伪参数头塞进 prompt 字段');
      }
      const isCustomMulti = Boolean(params.multi_shot) && String(params.shot_type || '').toLowerCase() === 'customize';
      if (isCustomMulti) {
        const shots = Array.isArray(params.multi_prompt) ? params.multi_prompt : [];
        if (shots.length === 0) {
          fail('kling3_custom_multishot_empty', 'Kling 3.0 自定义多镜必须填写 multi_prompt 数组');
        }
        if (text.trim().length > 0) {
          fail('kling3_custom_multishot_top_prompt_ignored', 'Kling 3.0 自定义多镜模式下顶层 prompt 会被忽略，请将内容写入 multi_prompt');
        }
        let sum = 0;
        let hasValidDurations = true;
        for (let i = 0; i < shots.length; i += 1) {
          const shot = shots[i];
          const shotDuration = Number(shot?.duration);
          if (!Number.isFinite(shotDuration) || shotDuration <= 0) {
            hasValidDurations = false;
            fail('kling3_multishot_invalid_duration', `Kling 3.0 第 ${i + 1} 镜时长必须为正数`);
          } else {
            sum += shotDuration;
          }
          if (!String(shot?.prompt || '').trim()) {
            fail('kling3_multishot_empty_prompt', `Kling 3.0 第 ${i + 1} 镜 prompt 不能为空`);
          }
        }
        if (hasValidDurations && duration > 0 && sum !== duration) {
          fail('kling3_multishot_duration_mismatch', `Kling 3.0 多镜时长之和(${sum}s)与总时长(${duration}s)不一致`);
        }
        if (hasValidDurations && sum > 15) {
          fail('kling3_multishot_total_exceeded', `Kling 3.0 多镜总时长超过 15s（当前 ${sum}s）`);
        }
      }
      break;
    }

    default:
      fail('unknown_model_family', `未登记的模型家族：${modelFamily}`);
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}
