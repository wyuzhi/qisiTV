import { test, expect } from 'bun:test';
import crypto from 'node:crypto';
import { mediaToolResult, adaptMediaRequest, mediaCapabilityContext, attachmentContent, trustedMediaSources } from './media-content.mjs';

const model = { api: 'openai-completions', modelId: 'gemini-3.8-flash' };
function part(mimeType = 'audio/wav') {
  const bytes = Buffer.from('test-media');
  return { type: mimeType.startsWith('image/') ? 'image' : 'media', mimeType,
    data: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    source: { resourceId: 'r1', version: 'source-hash', startMs: 2000, endMs: 4000 } };
}
function transcript(content) {
  return { messages: [
    { role: 'assistant', tool_calls: [{ id: 't1', function: { name: 'media_inspect' } }, { id: 't2', function: { name: 'media_check' } }] },
    { role: 'tool', tool_call_id: 't1', content },
    { role: 'tool', tool_call_id: 't2', content: 'measured facts' },
    { role: 'assistant', content: 'done' },
  ] };
}
test('official images and bounded native media keep source evidence', () => {
  const image = mediaToolResult({ result: { content: [part('image/jpeg')] } }, 'media.overview', model);
  expect(image.content.at(-1).type).toBe('image');
  const native = mediaToolResult({ result: { content: [part()] } }, 'media.inspect', model);
  const text = native.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  const request = adaptMediaRequest(transcript(text), model);
  expect(request.messages.map(m => m.role)).toEqual(['assistant', 'tool', 'tool', 'user', 'assistant']);
  expect(request.messages[3].content.at(-1)).toEqual({
    type: 'input_audio', input_audio: { data: part().data, format: 'wav' },
  });
  expect(request.messages[1].content).not.toContain('BEEFTV_MEDIA_PART_V1:');
  expect(adaptMediaRequest(request, model)).toEqual(request);
});
test('unsupported audio MIME fails closed before dispatch adaptation', () => {
  for (const mime of ['audio/mpeg', 'audio/ogg', 'audio/x-wav']) {
    const unsupported = part(mime);
    expect(() => mediaToolResult({ result: { content: [unsupported] } }, 'media.inspect', model)).toThrow('invalid_media_content');
    expect(() => adaptMediaRequest(transcript('BEEFTV_MEDIA_PART_V1:' + JSON.stringify(unsupported)), model)).toThrow('invalid_media_content');
  }
});
test('Google native inlineData is unchanged by the OpenAI compatibility adapter, while media markers adapt to inlineData', () => {
  const payload = { contents: [{ role: 'user', parts: [
    { text: 'Listen to the audio.' },
    { inlineData: { mimeType: 'audio/wav', data: part().data } },
  ] }] };
  const before = structuredClone(payload);
  expect(adaptMediaRequest(payload, { api: 'google-generative-ai', modelId: model.modelId })).toBe(payload);
  expect(payload).toEqual(before);

  const googleModel = { api: 'google-generative-ai', modelId: 'gemini-2.5-pro' };
  expect(mediaCapabilityContext(googleModel)).toContain('video 连续视频和 audio 音频');
  const videoPart = { ...part('video/mp4'), source: { ...part('video/mp4').source, canvasId: 'c1', nodeId: 'n1' } };
  const result = mediaToolResult({ result: { content: [videoPart] } }, 'media.inspect', googleModel);
  const markerText = result.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  const googlePayload = {
    contents: [
      { role: 'model', parts: [{ functionCall: { name: 'media_inspect', args: { nodeId: 'n1' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'media_inspect', id: 'call-g1', response: { output: markerText } } }] },
    ],
  };
  const adapted = adaptMediaRequest(googlePayload, googleModel);
  expect(adapted.contents).toHaveLength(3);
  // functionResponse 轮次必须与 functionCall 严格 1:1 对应，不混入非 functionResponse parts。
  expect(adapted.contents[1].parts).toHaveLength(1);
  expect(adapted.contents[1].parts[0].functionResponse.response.output).not.toContain('BEEFTV_MEDIA_PART_V1:');
  expect(adapted.contents[2].role).toBe('user');
  expect(adapted.contents[2].parts.at(-1)).toEqual({ inlineData: { mimeType: 'video/mp4', data: videoPart.data } });
});
test('unsupported routes, tampered media and untrusted tool markers fail closed', () => {
  expect(() => mediaToolResult({ result: { content: [part()] } }, 'media.inspect', { ...model, modelId: 'claude-opus-5-5' })).toThrow('media_input_unsupported');
  const changed = { ...part(), data: Buffer.from('changed').toString('base64') };
  expect(() => mediaToolResult({ result: { content: [changed] } }, 'media.inspect', model)).toThrow('media_content_changed');
  const text = mediaToolResult({ result: { content: [part()] } }, 'media.inspect', model).content.map(p => p.text).join('\n');
  const request = transcript(text);request.messages[0].tool_calls[0].function.name = 'canvas_get';
  expect(() => adaptMediaRequest(request, model)).toThrow('media_source_not_trusted');
});

test('turn guidance matches the actual native media transport gate', () => {
  for (const route of [model, { ...model, modelId: 'gpt-6-astra' }, { ...model, api: 'openai-responses' }]) {
    const context = mediaCapabilityContext(route);
    if (route.api !== model.api || route.modelId !== model.modelId) {
      expect(() => mediaToolResult({ result: { content: [part()] } }, 'media.inspect', route)).toThrow('media_input_unsupported');
      expect(context).toContain('不能直接接收 video/audio');
      expect(context).toContain('media_review');
    } else {
      expect(mediaToolResult({ result: { content: [part()] } }, 'media.inspect', route).content.length).toBeGreaterThan(1);
    }
  }
});

test('one overview tool preserves image, video and audio payload bytes in its next request', () => {
  const parts = ['image/jpeg', 'video/mp4', 'audio/wav'].map(mime => ({ ...part(mime),
    source: { ...part(mime).source, canvasId: 'canvas', nodeId: 'node' } }));
  const converted = mediaToolResult({ result: { evidence: ['frames', 'video', 'audio', 'check'], content: parts } }, 'media.overview', model);
  const text = converted.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  const request = adaptMediaRequest({ messages: [
    { role: 'assistant', tool_calls: [{ id: 'bundle', function: { name: 'media_overview' } }] },
    { role: 'tool', tool_call_id: 'bundle', content: text },
  ] }, model);
  const native = request.messages.at(-1).content.filter(p => ['image_url', 'input_audio'].includes(p.type));
  expect(native).toEqual([
    { type: 'image_url', image_url: { url: `data:video/mp4;base64,${parts[1].data}` } },
    { type: 'input_audio', input_audio: { data: parts[2].data, format: 'wav' } },
  ]);
  expect(converted.content.filter(p => p.type === 'image')).toHaveLength(1);
  expect(request.messages.filter(p => p.role === 'tool')).toHaveLength(1);
  const changed = parts.map(p => ({ ...p })); changed[2].sha256 = 'wrong';
  expect(() => mediaToolResult({ result: { content: changed } }, 'media.overview', model)).toThrow('media_content_changed');
});

test('combined evidence shares the existing total media size limit', () => {
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 1);
  const large = mimeType => ({ ...part(mimeType), data: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  expect(() => mediaToolResult({ result: { content: [large('audio/wav'), large('video/mp4')] } }, 'media.overview', model)).toThrow('media_content_too_large');
});

test('an unreadable attached image is reported to the model instead of ending the turn', async () => {
  const requests = [];
  const opsRequest = async (method, path) => {
    requests.push(path);
    const error = new Error('precondition_failed: 无法检查媒体');
    error.reason = 'media_probe_failed';
    throw error;
  };
  const content = await attachmentContent({ canvasId: 'c1', message: '看看这张图', attachments: [{ kind: 'image', nodeId: 'n1', resourceId: 'r1' }] }, 't1', opsRequest);
  expect(requests).toEqual(['/ops/media.overview']);
  expect(content.some(part => part.type === 'image')).toBe(false);
  expect(content.at(-1).text).toContain('这张图片没有读取成功（media_probe_failed）');
});

test('attachment authorization failures still end the turn', async () => {
  const opsRequest = async () => {
    const error = new Error('scope_denied: 不能读取其他画布');
    error.reason = 'scope_denied';
    throw error;
  };
  await expect(attachmentContent({ canvasId: 'c1', attachments: [{ kind: 'image', nodeId: 'n1', resourceId: 'r1' }] }, 't1', opsRequest)).rejects.toThrow('scope_denied');
});

test('a readable attached image reaches the model as image content', async () => {
  const opsRequest = async (method, path) => path === '/ops/media.overview'
    ? { result: { source: { version: 'v1' }, image: { view: 'original' }, content: [] } }
    : { result: { source: { version: 'v1' }, image: { view: 'original', width: 64, height: 48 }, content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] } };
  const content = await attachmentContent({ canvasId: 'c1', attachments: [{ kind: 'image', nodeId: 'n1', resourceId: 'r1' }] }, 't1', opsRequest);
  expect(content.filter(part => part.type === 'image')).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
});

test('attachmentContent uses media.inspect when preview is marked inspectable and falls back to overview when oversize', async () => {
  const callsInspectable = [];
  const inspectableOps = async (_method, path) => {
    callsInspectable.push(path);
    return path === '/ops/media.overview'
      ? { result: { source: { version: 'v1' }, image: { view: 'preview', inspectable: true, width: 900, height: 1600 }, content: [{ type: 'image', data: 'PREVIEW', mimeType: 'image/jpeg' }] } }
      : { result: { source: { version: 'v1' }, image: { view: 'original', width: 1584, height: 2816 }, content: [{ type: 'image', data: 'ORIGINAL', mimeType: 'image/jpeg' }] } };
  };
  const inspectableContent = await attachmentContent({ canvasId: 'c1', attachments: [{ kind: 'image', nodeId: 'n1', resourceId: 'r1' }] }, 't1', inspectableOps);
  expect(callsInspectable).toEqual(['/ops/media.overview', '/ops/media.inspect']);
  expect(inspectableContent.filter(part => part.type === 'image')).toEqual([{ type: 'image', data: 'ORIGINAL', mimeType: 'image/jpeg' }]);

  const callsOversize = [];
  const oversizeOps = async (_method, path) => {
    callsOversize.push(path);
    return { result: { source: { version: 'v1' }, image: { view: 'preview', width: 1600, height: 1200 }, note: 'use imageCrop', content: [{ type: 'image', data: 'PREVIEW_ONLY', mimeType: 'image/jpeg' }] } };
  };
  const oversizeContent = await attachmentContent({ canvasId: 'c1', attachments: [{ kind: 'image', nodeId: 'n1', resourceId: 'r1' }] }, 't1', oversizeOps);
  expect(callsOversize).toEqual(['/ops/media.overview']);
  expect(oversizeContent.filter(part => part.type === 'image')).toEqual([{ type: 'image', data: 'PREVIEW_ONLY', mimeType: 'image/jpeg' }]);
});

test('attached video and audio instruct media_overview before media_inspect without pre-reading bytes', async () => {
  const requests = [];
  const opsRequest = async (_method, path) => {
    requests.push(path);
    throw new Error('should not pre-read video/audio attachments');
  };
  const content = await attachmentContent({
    canvasId: 'c1',
    message: '分析这两段素材',
    attachments: [
      { kind: 'video', assetId: 'a-vid', resourceId: 'r-vid', name: 'clip.mp4' },
      { kind: 'audio', nodeId: 'n-aud', resourceId: 'r-aud', name: 'voice.wav' },
    ],
  }, 't1', opsRequest);
  expect(requests).toEqual([]);
  const notes = content.slice(1).map(part => part.text);
  expect(notes).toHaveLength(2);
  for (const note of notes) {
    expect(note).toContain('media_overview');
    expect(note).toContain('source.version');
    expect(note).toContain('expectedVersion');
    expect(note).toContain('media_inspect');
    expect(note).not.toContain('使用 media.inspect');
  }
});

test('explicit attachment tokens bind to the exact clip even when filenames match', async () => {
  const first = { kind: 'video', assetId: 'a1', resourceId: 'r1', name: 'clip.mp4', start: 0, end: 2 };
  const second = { kind: 'video', assetId: 'a2', resourceId: 'r2', name: 'clip.mp4', start: 3, end: 5 };
  const otherSegment = { ...second, mentionId: 'segment-2', start: 6, end: 9 };
  const token = '@[attachment:r2:a2]';
  const message = `用 ${token} 的画面改分镜`;
  const parts = await attachmentContent({ message, attachments: [first, second, otherSegment] }, 't1', async () => {
    throw new Error('should not pre-read video attachments');
  });
  expect(parts[0].text).toBe(message);
  expect(parts[1].text).toContain(JSON.stringify(first));
  expect(parts[1].text).not.toContain(token);
  expect(parts[2].text).toContain(`用户在正文中明确引用的素材 ${token}`);
  expect(parts[2].text).toContain(JSON.stringify(second));
  expect(parts[2].text).toContain('media_inspect');
  expect(parts[3].text).not.toContain(token);
  const range = await attachmentContent({
    message: '用 @[attachment:segment-2]',
    attachments: [second, otherSegment],
  }, 't1', async () => { throw new Error('unexpected media read'); });
  expect(range[1].text).not.toContain('明确引用');
  expect(range[2].text).toContain('明确引用');
  expect(range[2].text).toContain(JSON.stringify(otherSegment));
});

test('identical filenames keep distinct attachment tokens and metadata without regex role inference', async () => {
  const a = { kind: 'video', assetId: 'asset-a', resourceId: 'media-a', name: 'clip.mp4', start: 1.25, end: 3 };
  const b = { kind: 'video', nodeId: 'node-b', resourceId: 'media-b', name: 'clip.mp4', mentionId: 'clip-b', start: 4, end: 7.5 };
  const aToken = '@[attachment:media-a:asset-a]';
  const bToken = '@[attachment:clip-b]';
  const message = `参考 ${aToken} 的节奏，重构 ${bToken}`;
  const parts = await attachmentContent({ message, attachments: [b, a] }, 't1', async () => {
    throw new Error('prompt assembly must not read media');
  });
  expect(parts[0].text).toBe(message);
  expect(parts[1].text).toContain(`用户在正文中明确引用的素材 ${bToken}`);
  expect(parts[1].text).toContain(JSON.stringify(b));
  expect(parts[2].text).toContain(`用户在正文中明确引用的素材 ${aToken}`);
  expect(parts[2].text).toContain(JSON.stringify(a));
  expect(parts.flatMap(part => part.text || []).some(text => text.startsWith('正文指定的素材关系：'))).toBe(false);
});

test('Anthropic adapter preserves signed thinking blocks and ephemeral cache_control when pinned, and downgrades unpinned pre-upgrade signatures', () => {
  const payload = {
    model: 'claude-opus-5-5',
    metadata: { user_id: 'durable:00000000-0000-0000-0000-000000000001' },
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'canvas_get', cache_control: { type: 'ephemeral' } }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先读取画布。', signature: 'sig-bedrock-channel-a' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'tool_use', id: 'toolu_1', name: 'canvas_get', input: { canvasId: 'c1' }, cache_control: { type: 'ephemeral' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', cache_control: { type: 'ephemeral' } }] },
    ],
  };
  const adapted = adaptMediaRequest(payload, { api: 'anthropic-messages', modelId: 'claude-opus-5-5' });
  expect(adapted).toBe(payload);
  expect(adapted.metadata).toEqual({ user_id: 'durable:00000000-0000-0000-0000-000000000001' });
  expect(adapted.system).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
  expect(adapted.tools).toEqual([{ name: 'canvas_get', cache_control: { type: 'ephemeral' } }]);
  expect(adapted.messages[1].content[0]).toEqual({ type: 'thinking', thinking: '先读取画布。', signature: 'sig-bedrock-channel-a' });

  // Selective downgrade for pre-upgrade signatures in a now-pinned session:
  const mixed = adaptMediaRequest(payload, {
    api: 'anthropic-messages',
    modelId: 'claude-opus-5-5',
    unpinnedSignatures: new Set(['sig-bedrock-channel-a', 'opaque']),
  });
  expect(mixed.system).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
  expect(mixed.messages[1].content).toEqual([
    { type: 'text', text: '先读取画布。' },
    { type: 'tool_use', id: 'toolu_1', name: 'canvas_get', input: { canvasId: 'c1' }, cache_control: { type: 'ephemeral' } },
  ]);

  // Fallback when metadata.user_id is absent:
  const { metadata: _omitted, ...unpinnedPayload } = payload;
  const unpinned = adaptMediaRequest(unpinnedPayload, { api: 'anthropic-messages', modelId: 'claude-opus-5-5' });
  expect(unpinned.system).toEqual([{ type: 'text', text: 'sys' }]);
  expect(unpinned.tools).toEqual([{ name: 'canvas_get' }]);
  expect(JSON.stringify(unpinned)).not.toContain('sig-bedrock-channel-a');
  expect(JSON.stringify(unpinned)).not.toContain('cache_control');
});

test('trustedMediaSources accepts resourceId-only attached media while rejecting empty or ambiguous targets', () => {
  const resOnlyPart = {
    ...part('audio/wav'),
    source: { canvasId: 'c1', resourceId: 'r-attached', version: 'v1', startMs: 0, endMs: 4000 },
  };
  const converted = mediaToolResult({ result: { content: [resOnlyPart] } }, 'media.inspect', model);
  const text = converted.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  const sources = trustedMediaSources(transcript(text), model);
  expect(sources).toHaveLength(1);
  expect(sources[0].canvasId).toBe('c1');
  expect(sources[0].resourceId).toBe('r-attached');
  expect(sources[0].nodeId).toBeUndefined();
  expect(sources[0].assetId).toBeUndefined();

  const bothPart = {
    ...part('audio/wav'),
    source: { canvasId: 'c1', nodeId: 'n1', assetId: 'a1', resourceId: 'r1', version: 'v1', startMs: 0, endMs: 4000 },
  };
  const bothText = mediaToolResult({ result: { content: [bothPart] } }, 'media.inspect', model).content.filter(p => p.type === 'text').map(p => p.text).join('\n');
  expect(() => trustedMediaSources(transcript(bothText), model)).toThrow('missing_media_authorization_source');

  const videoOnlyContext = mediaCapabilityContext({ api: 'openai-completions', modelId: 'video-only-model', inputModalities: ['text', 'image', 'video'] });
  expect(videoOnlyContext).toContain('可对同区间补调 mode=audio');
  expect(videoOnlyContext).not.toContain('勿对同一视频重复调 mode=audio');
});
