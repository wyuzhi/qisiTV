import { test, expect } from 'bun:test';
import crypto from 'node:crypto';
import {
  adaptMediaRequest,
  mediaCapabilityContext,
  mediaToolResult,
  MEDIA_PART_MARKER,
  MEDIA_REFERENCE_MARKER,
} from './media-content.mjs';
import { providerRegistration } from './canvas-turn.mjs';
import { defaultSupportsNativeMedia, normalizeInputModalities } from './extensions/pi-creative-media/media-payload.mjs';

function makeMediaPart(mimeType, textBytes = 'sample-media-bytes') {
  const bytes = Buffer.from(textBytes);
  return {
    type: 'media',
    mimeType,
    data: bytes.toString('base64'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    source: {
      canvasId: 'c1',
      nodeId: 'n1',
      resourceId: 'res-1',
      version: 'a'.repeat(64),
      startMs: 0,
      endMs: 2000,
    },
  };
}

test('normalizeInputModalities normalizes aliases and deduplicates', () => {
  expect(normalizeInputModalities('TEXT, vision, video/mp4, audio/wav, image/png, unknown')).toEqual([
    'text',
    'image',
    'video',
    'audio',
  ]);
  expect(normalizeInputModalities(['text', 'image', 'video'])).toEqual(['text', 'image', 'video']);
});

test('qwen3.8-omni-flash with declared modalities supports native video_url and input_audio', () => {
  const model = {
    api: 'openai-completions',
    modelId: 'qwen3.8-omni-flash',
    inputModalities: ['text', 'image', 'audio', 'video'],
  };
  expect(mediaCapabilityContext(model)).toContain('video 连续视频和 audio 音频');

  const videoPart = makeMediaPart('video/mp4', 'mp4-omni');
  const videoRes = mediaToolResult({ result: { content: [videoPart] } }, 'media.inspect', model);
  const videoMarkerLine = videoRes.content.find((item) => item.type === 'text' && item.text.startsWith(MEDIA_PART_MARKER)).text;

  const adaptedVideo = adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-v', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-v', content: videoMarkerLine },
    ],
  }, model);
  expect(adaptedVideo.messages.at(-1).content.at(-1)).toEqual({
    type: 'video_url',
    video_url: { url: `data:video/mp4;base64,${videoPart.data}` },
  });

  const audioPart = makeMediaPart('audio/wav', 'wav-omni');
  const audioRes = mediaToolResult({ result: { content: [audioPart] } }, 'media.inspect', model);
  const audioMarkerLine = audioRes.content.find((item) => item.type === 'text' && item.text.startsWith(MEDIA_PART_MARKER)).text;
  const adaptedAudio = adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-a', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-a', content: audioMarkerLine },
    ],
  }, model);
  expect(adaptedAudio.messages.at(-1).content.at(-1)).toEqual({
    type: 'input_audio',
    input_audio: { data: audioPart.data, format: 'wav' },
  });
});

test('minimax-m4 with text/image/video supports video_url natively but rejects audio', () => {
  const model = {
    api: 'openai-completions',
    modelId: 'minimax-m4',
    inputModalities: ['text', 'image', 'video'],
  };
  expect(defaultSupportsNativeMedia({ ...model, mimeType: 'video/mp4' })).toBe(true);
  expect(defaultSupportsNativeMedia({ ...model, mimeType: 'audio/wav' })).toBe(false);
  expect(mediaCapabilityContext(model)).toContain('不能直接接收 audio 音频');

  const videoPart = makeMediaPart('video/mp4', 'mp4-m4');
  const videoRes = mediaToolResult({ result: { content: [videoPart] } }, 'media.inspect', model);
  const videoMarkerLine = videoRes.content.find((item) => item.type === 'text' && item.text.startsWith(MEDIA_PART_MARKER)).text;
  const adaptedVideo = adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-v', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-v', content: videoMarkerLine },
    ],
  }, model);
  expect(adaptedVideo.messages.at(-1).content.at(-1)).toEqual({
    type: 'video_url',
    video_url: { url: `data:video/mp4;base64,${videoPart.data}` },
  });

  const audioPart = makeMediaPart('audio/wav', 'wav-m4');
  expect(() => mediaToolResult({ result: { content: [audioPart] } }, 'media.inspect', model)).toThrow('media_input_unsupported');
  expect(() => adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-a', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-a', content: `${MEDIA_PART_MARKER}${JSON.stringify(audioPart)}` },
    ],
  }, model)).toThrow('media_source_not_trusted');
});

test('deepseek-v4.1-flash and deepseek-v4-pro respect declared image vs text-only modalities', () => {
  const flash = {
    api: 'openai-completions',
    modelId: 'deepseek-v4.1-flash',
    inputModalities: ['text', 'image'],
  };
  expect(defaultSupportsNativeMedia({ ...flash, mimeType: 'video/mp4' })).toBe(false);
  expect(mediaCapabilityContext(flash)).toContain('可查看 frames 静态画面');
  expect(providerRegistration({ api: flash.api, baseUrl: 'https://beeftv.cn/v1', modelId: flash.modelId, inputModalities: flash.inputModalities }).models[0].input).toEqual(['text', 'image']);

  const pro = {
    api: 'openai-completions',
    modelId: 'deepseek-v4-pro',
    inputModalities: ['text'],
  };
  expect(mediaCapabilityContext(pro)).toContain('纯文本模型');
  expect(providerRegistration({ api: pro.api, baseUrl: 'https://beeftv.cn/v1', modelId: pro.modelId, inputModalities: pro.inputModalities }).models[0].input).toEqual(['text']);
});

test('legacy unprofiled gemini model preserves fallback and image_url video compatibility', () => {
  const legacyGemini = {
    api: 'openai-completions',
    modelId: 'gemini-3.8-flash',
  };
  expect(defaultSupportsNativeMedia(legacyGemini)).toBe(true);
  const videoPart = makeMediaPart('video/mp4', 'mp4-gemini');
  const adapted = adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-g', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-g', content: `${MEDIA_PART_MARKER}${JSON.stringify(videoPart)}` },
    ],
  }, legacyGemini);
  expect(adapted.messages.at(-1).content.at(-1)).toEqual({
    type: 'image_url',
    image_url: { url: `data:video/mp4;base64,${videoPart.data}` },
  });
});

test('explicit unsupported/unmapped MIME or modality fails closed and rejects reference markers before reading partStore', () => {
  const m4 = {
    api: 'openai-completions',
    modelId: 'minimax-m4',
    inputModalities: ['text', 'image', 'video'],
  };
  expect(defaultSupportsNativeMedia({ ...m4, mimeType: 'audio/mpeg' })).toBe(false);
  expect(defaultSupportsNativeMedia({ ...m4, mimeType: 'audio/ogg' })).toBe(false);
  expect(defaultSupportsNativeMedia({ ...m4, mimeType: 'application/pdf' })).toBe(false);
  expect(defaultSupportsNativeMedia({ ...m4, modality: 'pdf' })).toBe(false);
  expect(defaultSupportsNativeMedia({ ...m4, mimeType: 'video/webm' })).toBe(true);

  let readCalls = 0;
  const partStore = {
    read() {
      readCalls += 1;
      throw new Error('should_not_read_unsupported_ref');
    },
  };
  const audioRef = { id: 'ref-audio', mimeType: 'audio/wav', source: { resourceId: 'r1', version: 'a'.repeat(64) } };
  expect(() => adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-r1', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-r1', content: `${MEDIA_REFERENCE_MARKER}${JSON.stringify(audioRef)}` },
    ],
  }, { ...m4, nativePartStore: partStore })).toThrow('media_source_not_trusted');
  expect(readCalls).toBe(0);

  // Missing mimeType on reference marker must fail closed without invoking partStore.read.
  const missingMimeRef = { id: 'ref-nomime', source: { resourceId: 'r1', version: 'a'.repeat(64) } };
  expect(() => adaptMediaRequest({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'tc-r2', function: { name: 'media_inspect' } }] },
      { role: 'tool', tool_call_id: 'tc-r2', content: `${MEDIA_REFERENCE_MARKER}${JSON.stringify(missingMimeRef)}` },
    ],
  }, { ...m4, nativePartStore: partStore })).toThrow('media_source_not_trusted');
  expect(readCalls).toBe(0);

  // Video-only without image omits frames guidance.
  const videoNoImage = { api: 'openai-completions', modelId: 'custom-video-only', inputModalities: ['text', 'video'] };
  expect(mediaCapabilityContext(videoNoImage)).toContain('不能直接接收单张静态图片');
});
